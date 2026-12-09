#!/usr/bin/env bash
# Migrations 054 (post-call CSAT) and 055 (3CX Active Socket CDR outbox) on Postgres, synthetic data only.
#   bash tests/csat_cdr_db_test.sh                       # the compose Postgres (deploy/compose/.env)
#   ZC_PSQL="psql -h 127.0.0.1 -p 55432 -U zen_admin -d zenconnect" bash tests/csat_cdr_db_test.sh
# Needs migrations applied. Creates two throwaway tenants (zz-csat-*.test) and deletes them at the end.
# Prints PASS/FAIL per check; exit 1 if any fail. No network use beyond the database connection.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "${ZC_PSQL:-}" ]; then
  read -r -a PSQL <<<"$ZC_PSQL"
else
  COMPOSE_DIR="$ROOT/deploy/compose"
  set -a; . "$COMPOSE_DIR/.env"; set +a
  PSQL=(docker compose -f "$COMPOSE_DIR/docker-compose.yml" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB")
fi

FAILED=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILED=1; }
admin_psql() { "${PSQL[@]}" -v ON_ERROR_STOP=1 -qtAX "$@"; }
# as_role ROLE TENANT: runs stdin as ROLE (app.tenant_id = TENANT, may be empty), prints stdout+stderr
as_role() {
  local role=$1 tid=$2
  { echo "SET ROLE $role; SELECT set_config('app.tenant_id', '$tid', false) \\g /dev/null"; cat; } \
    | "${PSQL[@]}" -v ON_ERROR_STOP=1 -qtAX 2>&1
}
expect_eq()   { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: expected '$3', got '$2'"; fi; }
expect_fail() { local out; out=$(as_role "$2" "$3" <<<"$5"); if [ $? -ne 0 ] && grep -q -- "$4" <<<"$out"; then pass "$1"; else fail "$1: expected '$4', got: $out"; fi; }
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }

A=$(uuid); B=$(uuid); FA=$(uuid); FB=$(uuid); C1=$(uuid); C2=$(uuid); C3=$(uuid); C4=$(uuid); C5=$(uuid)
cleanup() { admin_psql -c "DELETE FROM tenants WHERE id IN ('$A', '$B')" >/dev/null 2>&1; }
trap cleanup EXIT

FLOW=$(cat "$ROOT/services/pbx-control/fixtures/csat-8252-flow.json")

admin_psql >/dev/null <<SQL || { echo "FAIL fixture setup"; exit 1; }
BEGIN;
INSERT INTO tenants (id, slug, name, sip_domain) VALUES
  ('$A', 'zz-csat-a-$$', 'CSAT test A', 'zz-csat-a-$$.test'),
  ('$B', 'zz-csat-b-$$', 'CSAT test B', 'zz-csat-b-$$.test');
INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES
  ('$A', '1001', 'zz-csat-a-$$.test', repeat('0', 32), repeat('0', 32), 'Agent One'),
  ('$A', '1002', 'zz-csat-a-$$.test', repeat('0', 32), repeat('0', 32), 'Agent Two');
INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by)
  VALUES ('$FA', '$A', 'post-call csat', 1, 'test'), ('$FB', '$B', 'other', 1, 'test');
INSERT INTO ivr_flow_versions (tenant_id, flow_id, version, definition, validation_ok, created_by)
  VALUES ('$A', '$FA', 1, \$j\$$FLOW\$j\$::jsonb, true, 'test'), ('$B', '$FB', 1, \$j\$$FLOW\$j\$::jsonb, true, 'test');
UPDATE ivr_flows SET published_version = 1, published_at = now() WHERE id IN ('$FA', '$FB');
INSERT INTO ivr_numbers (tenant_id, number, flow_id, name, created_by, updated_by) VALUES ('$A', '8252', '$FA', 'Post-call survey', 'test', 'test');
COMMIT;
SQL

rec() { # rec TENANT FLOW CALL JSON -> csat_record result, as the phone system
  as_role zen_pbx_provisioner "" <<<"SELECT csat_record('$1', '$2', '$3', '$4'::jsonb)"
}
T0='2026-12-09T10:00:00Z'

# ---------------------------------------------------------------- 054: opt-in
expect_eq "no survey row: nothing stored" "$(rec "$A" "$FA" "$C1" '{"status":"in_progress","answers":[],"started_at":"'$T0'"}')" "disabled"
as_role zen_app "$A" <<<"INSERT INTO csat_surveys (tenant_id, flow_id) VALUES ('$A', '$FA')" >/dev/null
expect_eq "survey row defaults: off, slug post-call-csat, webhook off" \
  "$(as_role zen_app "$A" <<<"SELECT enabled, campaign_slug, webhook_enabled, store_abandoned FROM csat_surveys WHERE flow_id = '$FA'")" "f|post-call-csat|f|t"
expect_eq "survey off: still nothing stored" "$(rec "$A" "$FA" "$C1" '{"status":"completed","end_reason":"finished","answers":[],"started_at":"'$T0'"}')" "disabled"
expect_eq "csat_survey_for is NULL while off" "$(as_role zen_pbx_provisioner "" <<<"SELECT csat_survey_for('$A', '$FA') IS NULL")" "t"

as_role zen_app "$A" <<<"UPDATE csat_surveys SET enabled = true, transfer_alias = 'calleva',
  questions = '[{\"node\":\"rating\",\"tag\":\"rating\"},{\"node\":\"solved\",\"tag\":\"solved\"}]' WHERE flow_id = '$FA'" >/dev/null
expect_eq "csat_survey_for returns the settings" \
  "$(as_role zen_pbx_provisioner "" <<<"SELECT d->>'campaign_slug', d->>'transfer_alias', jsonb_array_length(d->'questions') FROM csat_survey_for('$A', '$FA') d")" \
  "post-call-csat|calleva|2"
expect_fail "numeric transfer alias refused" zen_app "$A" "csat_surveys_transfer_alias_check" \
  "UPDATE csat_surveys SET transfer_alias = '8252' WHERE flow_id = '$FA'"
expect_fail "zc_ alias refused (dial plan's own names)" zen_app "$A" "csat_surveys_transfer_alias_check" \
  "UPDATE csat_surveys SET transfer_alias = 'zc_ivr' WHERE flow_id = '$FA'"
expect_fail "bad question shape refused" zen_app "$A" "csat_surveys_questions_check" \
  "UPDATE csat_surveys SET questions = '[{\"node\":\"rating\",\"tag\":\"Rating!\"}]' WHERE flow_id = '$FA'"
expect_fail "webhook on without a URL refused" zen_app "$A" "csat_webhook_needs_url" \
  "UPDATE csat_surveys SET webhook_enabled = true WHERE flow_id = '$FA'"
expect_fail "webhook URL with credentials refused" zen_app "$A" "csat_surveys_webhook_url_check" \
  "UPDATE csat_surveys SET webhook_url = 'http://user:pw@127.0.0.1/x' WHERE flow_id = '$FA'"
expect_fail "survey for another company's flow refused" zen_app "$A" "csat_surveys_tenant_id_flow_id_fkey" \
  "INSERT INTO csat_surveys (tenant_id, flow_id) VALUES ('$A', '$FB')"
as_role zen_app "$B" <<<"INSERT INTO csat_surveys (tenant_id, flow_id, enabled, transfer_alias) VALUES ('$B', '$FB', true, 'calleva')" >/dev/null
expect_eq "the same alias in another company is fine" "$(admin_psql -c "SELECT count(*) FROM csat_surveys WHERE transfer_alias = 'calleva' AND tenant_id IN ('$A','$B')")" "2"

# ---------------------------------------------------------------- 054: recording
P1='{"status":"in_progress","flow_version":1,"ivr_number":"8252","transfer_alias":"calleva","caller_number":"+971500000001","transferring_extension":"1001","answers":[{"tag":"rating","value":"4"}],"started_at":"'$T0'"}'
expect_eq "partial answer stored while in progress" "$(rec "$A" "$FA" "$C1" "$P1")" "stored"
D1='{"status":"completed","end_reason":"finished","flow_version":1,"ivr_number":"8252","transfer_alias":"calleva","caller_number":"+971500000001","transferring_extension":"1001","answers":[{"tag":"rating","value":"4"},{"tag":"solved","value":"1"}],"started_at":"'$T0'","ended_at":"2026-12-09T10:00:21Z"}'
expect_eq "completed survey stored" "$(rec "$A" "$FA" "$C1" "$D1")" "stored"
expect_eq "replayed final write keeps the stored one" "$(rec "$A" "$FA" "$C1" "$D1")" "final_kept"
expect_eq "late in-progress write after the end changes nothing" "$(rec "$A" "$FA" "$C1" "$P1")" "final_kept"
expect_eq "one row per call and flow, answers kept in order" \
  "$(as_role zen_app "$A" <<<"SELECT count(*), max(status), max(answers::text) FROM csat_responses WHERE call_id = '$C1'")" \
  '1|completed|[{"tag": "rating", "value": "4"}, {"tag": "solved", "value": "1"}]'
expect_eq "export document (zenconnect.csat/v1)" \
  "$(as_role zen_app "$A" <<<"SELECT doc->>'schema', doc->>'campaign_slug', doc->>'ivr_number', doc->>'transfer_alias', doc->>'caller_number', doc->>'transferring_extension', doc->>'completed_at', doc->>'flow_id' = '$FA' FROM csat_responses_export WHERE (doc->>'call_id')::uuid = '$C1'")" \
  "zenconnect.csat/v1|post-call-csat|8252|calleva|+971500000001|1001|2026-12-09T10:00:21.000Z|t"
AB='{"status":"abandoned","end_reason":"caller_hangup","flow_version":1,"caller_number":"+971500000002","answers":[{"tag":"rating","value":"2"}],"started_at":"'$T0'","ended_at":"2026-12-09T10:00:09Z"}'
expect_eq "abandoned survey with a partial answer stored" "$(rec "$A" "$FA" "$C2" "$AB")" "stored"
expect_eq "abandoned: no completed_at, ended_at set, transferring extension unknown" \
  "$(as_role zen_app "$A" <<<"SELECT doc->>'status', doc->>'end_reason', doc->'completed_at', doc->>'ended_at', doc->'transferring_extension' FROM csat_responses_export WHERE (doc->>'call_id')::uuid = '$C2'")" \
  "abandoned|caller_hangup|null|2026-12-09T10:00:09.000Z|null"
expect_fail "non-digit answer refused" zen_pbx_provisioner "" "csat_responses_answers_check" \
  "SELECT csat_record('$A', '$FA', '$C3', '{\"status\":\"in_progress\",\"answers\":[{\"tag\":\"rating\",\"value\":\"five\"}],\"started_at\":\"$T0\"}')"
expect_fail "duplicate answer tag refused" zen_pbx_provisioner "" "csat_responses_answers_check" \
  "SELECT csat_record('$A', '$FA', '$C3', '{\"status\":\"in_progress\",\"answers\":[{\"tag\":\"rating\",\"value\":\"1\"},{\"tag\":\"rating\",\"value\":\"2\"}],\"started_at\":\"$T0\"}')"
expect_fail "completed needs end_reason finished" zen_pbx_provisioner "" "csat_responses_check" \
  "SELECT csat_record('$A', '$FA', '$C3', '{\"status\":\"completed\",\"end_reason\":\"no_input\",\"answers\":[],\"started_at\":\"$T0\"}')"

as_role zen_app "$A" <<<"UPDATE csat_surveys SET store_abandoned = false WHERE flow_id = '$FA'" >/dev/null
rec "$A" "$FA" "$C3" '{"status":"in_progress","answers":[{"tag":"rating","value":"5"}],"started_at":"'$T0'"}' >/dev/null
expect_eq "store_abandoned=false: abandoned run dropped" \
  "$(rec "$A" "$FA" "$C3" '{"status":"abandoned","end_reason":"no_input","answers":[{"tag":"rating","value":"5"}],"started_at":"'$T0'"}')" "dropped"
expect_eq "... and its in-progress row is gone" "$(as_role zen_app "$A" <<<"SELECT count(*) FROM csat_responses WHERE call_id = '$C3'")" "0"
as_role zen_app "$A" <<<"UPDATE csat_surveys SET store_abandoned = true WHERE flow_id = '$FA'" >/dev/null

# ---------------------------------------------------------------- 054: isolation
expect_eq "another company sees none of these answers" "$(as_role zen_app "$B" <<<"SELECT count(*) FROM csat_responses WHERE tenant_id = '$A'")" "0"
expect_fail "the console cannot write answers" zen_app "$A" "permission denied" \
  "INSERT INTO csat_responses (tenant_id, flow_id, campaign_slug, call_id, status, started_at) VALUES ('$A', '$FA', 'x', '$C4', 'in_progress', now())"
expect_fail "the phone system cannot read answers directly" zen_pbx_provisioner "" "permission denied" \
  "SELECT count(*) FROM csat_responses"
expect_eq "tenant B flow under tenant A: disabled" "$(rec "$A" "$FB" "$C4" '{"status":"in_progress","answers":[],"started_at":"'$T0'"}')" "disabled"

# ---------------------------------------------------------------- 054: stale runs
rec "$A" "$FA" "$C4" '{"status":"in_progress","answers":[{"tag":"rating","value":"3"}],"started_at":"2026-12-01T00:00:00Z"}' >/dev/null
expect_eq "close_stale closes a run left in progress" "$(as_role zen_pbx_provisioner "" <<<"SELECT csat_close_stale() >= 1")" "t"
expect_eq "... as abandoned / lost with its partial answer" \
  "$(as_role zen_app "$A" <<<"SELECT status, end_reason, answers->0->>'value' FROM csat_responses WHERE call_id = '$C4'")" "abandoned|lost|3"

# ---------------------------------------------------------------- 054: webhook outbox (off by default)
expect_eq "webhook off: nothing queued" "$(admin_psql -c "SELECT count(*) FROM csat_webhook_outbox WHERE tenant_id = '$A'")" "0"
as_role zen_app "$A" <<<"UPDATE csat_surveys SET webhook_enabled = true, webhook_url = 'http://127.0.0.1:18080/csat' WHERE flow_id = '$FA'" >/dev/null
rec "$A" "$FA" "$C5" "${D1//+971500000001/+971500000005}" >/dev/null
expect_eq "webhook on: a finished survey is queued once" "$(admin_psql -c "SELECT count(*) FROM csat_webhook_outbox WHERE tenant_id = '$A'")" "1"
CLAIM=$(as_role zen_call_export "" <<<"SELECT outbox_id, url, attempts, doc->>'schema', doc->>'caller_number' FROM csat_webhook_claim(10) WHERE tenant_id = '$A'")
expect_eq "worker claims it with the URL and the document" "$(cut -d'|' -f2- <<<"$CLAIM")" "http://127.0.0.1:18080/csat|1|zenconnect.csat/v1|+971500000005"
OID=$(cut -d'|' -f1 <<<"$CLAIM")
expect_eq "a leased row is not claimed twice" "$(as_role zen_call_export "" <<<"SELECT count(*) FROM csat_webhook_claim(10) WHERE tenant_id = '$A'")" "0"
as_role zen_call_export "" <<<"SELECT csat_webhook_done($OID, true, 204, NULL)" >/dev/null
expect_eq "delivered after a 2xx" "$(admin_psql -c "SELECT delivered_at IS NOT NULL, last_status FROM csat_webhook_outbox WHERE id = $OID")" "t|204"
expect_fail "the export worker cannot read answers directly" zen_call_export "" "permission denied" "SELECT count(*) FROM csat_responses"
C6=$(uuid)
rec "$A" "$FA" "$C6" "${D1//+971500000001/+971500000006}" >/dev/null
as_role zen_app "$A" <<<"UPDATE csat_surveys SET webhook_enabled = false WHERE flow_id = '$FA'" >/dev/null
expect_eq "switching the webhook off drops what is queued" "$(as_role zen_call_export "" <<<"SELECT count(*) FROM csat_webhook_claim(10) WHERE tenant_id = '$A'")" "0"
expect_eq "... marked given up, not delivered" "$(admin_psql -c "SELECT delivered_at IS NULL, last_error FROM csat_webhook_outbox o JOIN csat_responses r ON r.id = o.response_id WHERE r.call_id = '$C6'")" "t|webhook switched off"

# ---------------------------------------------------------------- 055: CDR outbox (off by default)
cdr() { # cdr TENANT CALL_UUID CALLER DEST DIRECTION ANSWERED(0/1)
  local ans="NULL" bs=0
  [ "$6" = 1 ] && ans="'2026-12-09 10:00:05+00'" && bs=60
  as_role zen_cdr "" <<<"INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
       duration, billsec, hangup_cause, direction) VALUES ('$1', '$2', '$3', '$4', '2026-12-09 10:00:00+00', $ans,
       '2026-12-09 10:01:05+00', 65, $bs, 'NORMAL_CLEARING', '$5')" >/dev/null
}
K1=$(uuid); K2=$(uuid); K3=$(uuid); K4=$(uuid)
cdr "$A" "$K1" 1001 1002 internal 1
expect_eq "no export settings: call not queued" "$(admin_psql -c "SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$A'")" "0"
expect_fail "export on without a target refused" zen_app "$A" "cdr_export_needs_target" \
  "INSERT INTO cdr_export_settings (tenant_id, enabled) VALUES ('$A', true)"
expect_fail "unknown time zone refused" zen_app "$A" "unknown time zone" \
  "INSERT INTO cdr_export_settings (tenant_id, host, port, time_zone) VALUES ('$A', '127.0.0.1', 19000, 'Mars/Base')"
as_role zen_app "$A" <<<"INSERT INTO cdr_export_settings (tenant_id, host, port) VALUES ('$A', '127.0.0.1', 19000)" >/dev/null
cdr "$A" "$K2" 1001 1002 internal 1
expect_eq "settings row present but off: not queued" "$(admin_psql -c "SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$A'")" "0"
as_role zen_app "$A" <<<"UPDATE cdr_export_settings SET enabled = true, time_zone = 'Asia/Dubai' WHERE tenant_id = '$A'" >/dev/null
cdr "$A" "$K3" +971500000009 8252 inbound 1
cdr "$B" "$K4" 1001 1002 internal 1
expect_eq "export on: the new call is queued, other company's is not" \
  "$(admin_psql -c "SELECT string_agg(tenant_id::text, ',') FROM cdr_export_outbox WHERE tenant_id IN ('$A', '$B')")" "$A"
admin_psql >/dev/null <<SQL
INSERT INTO rpt_offers (tenant_id, contact_id, attempt, call_id, extension, offered_at, result, cause) VALUES
  ('$A', gen_random_uuid(), 1, '$K3', '1002', now(), 'failed', 'no_answer'),
  ('$A', gen_random_uuid(), 2, '$K3', '1001', now(), 'failed', 'answered_elsewhere');
SQL
F=$(as_role zen_call_export "" <<<"SELECT settings->>'host', settings->>'port', settings->>'time_zone', facts->>'from_no', facts->>'from_kind', facts->>'to_no', facts->>'to_kind', facts->>'to_name', facts->>'missed_queue_extensions' FROM cdr_export_claim(10) WHERE tenant_id = '$A'")
expect_eq "worker claims facts: IVR number named, missed offers without answered_elsewhere" "$F" \
  '127.0.0.1|19000|Asia/Dubai|+971500000009|external|8252|ivr|Post-call survey|["1002"]'
OB=$(admin_psql -c "SELECT id FROM cdr_export_outbox WHERE tenant_id = '$A'")
as_role zen_call_export "" <<<"SELECT cdr_export_done($OB, false, 'connection refused')" >/dev/null
expect_eq "failed send backs off (not due now)" "$(as_role zen_call_export "" <<<"SELECT count(*) FROM cdr_export_claim(10) WHERE tenant_id = '$A'")" "0"
admin_psql -c "UPDATE cdr_export_outbox SET next_attempt_at = now() WHERE id = $OB" >/dev/null
as_role zen_app "$A" <<<"UPDATE cdr_export_settings SET enabled = false WHERE tenant_id = '$A'" >/dev/null
expect_eq "switched off: queued calls are held back" "$(as_role zen_call_export "" <<<"SELECT count(*) FROM cdr_export_claim(10) WHERE tenant_id = '$A'")" "0"
as_role zen_app "$A" <<<"UPDATE cdr_export_settings SET enabled = true WHERE tenant_id = '$A'" >/dev/null
OB2=$(as_role zen_call_export "" <<<"SELECT outbox_id FROM cdr_export_claim(10) WHERE tenant_id = '$A'")
as_role zen_call_export "" <<<"SELECT cdr_export_done($OB2, true, NULL)" >/dev/null
expect_eq "sent after a retry" "$(admin_psql -c "SELECT sent_at IS NOT NULL, attempts, last_error IS NULL FROM cdr_export_outbox WHERE id = $OB")" "t|2|t"
expect_fail "the export worker cannot read cdrs directly" zen_call_export "" "permission denied" "SELECT count(*) FROM cdrs"
expect_eq "another company cannot see A's export queue" "$(as_role zen_app "$B" <<<"SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$A'")" "0"

if [ "$FAILED" = 0 ]; then echo "ALL PASS"; else echo "SOME FAILED"; fi
exit "$FAILED"
