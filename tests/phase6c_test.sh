#!/usr/bin/env bash
# ZenConnect Phase 6c: erasing one customer's personal data (build plan P6-06, ADR 0034) on a running stack.
#   dryrun    a synthetic customer spread over every store (tests/tools/privacy_seed.sql) in acme and globex;
#             a dry run counts it in acme and changes nothing (leftover scan identical before and after)
#   erase     the erasure removes the customer: the scan of every text and JSON column of acme finds the number,
#             email and name only in the do-not-call list; the recording file is deleted by the recordings
#             service, the one on legal hold is kept and reported; call records keep a masked number
#   isolation globex's copy of the same customer is untouched
#   records   the request log and audit entries carry a hash, never the number, email or name; a supervisor
#             cannot erase
#   tests/phase6c_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
# Everything the test adds is removed at the end (the audit entries stay: the audit log is append-only).
# Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6c.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1
REC_DIR=/var/lib/freeswitch/recordings   # inside the freeswitch container

ALL=(dryrun erase isolation records)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

TA=$(q "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(q "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
[ -n "$TA" ] && [ -n "$TG" ] || { echo "acme.local and globex.local are needed"; exit 1; }
TAG="p6c$(date +%s)$RANDOM"
# A fictional number (555-01xx range) and address, unique to this run.
PHONE="+1555019$(printf '%04d' $((RANDOM % 10000)))"
EMAIL="pat.$(LC_ALL=C tr -dc a-z </dev/urandom | head -c 8)@example.test"   # no long digit runs: transcripts refuse card-like numbers
NAME="Pat Erase"
SUPID=""

http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -X "$2" -b "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
signin() {  # name email password
  local c; c=$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}' |
    curl -s -c "$WORK/$1.jar" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
      --data-binary @- "$WA/auth/login")
  [ "$c" = 200 ]
}
seed() {  # tenant tag
  sql -v tid="$1" -v tag="$2" -v phone="$PHONE" -v email="$EMAIL" -f - < "$ROOT/tests/tools/privacy_seed.sql" | tail -1
}
scan() {  # tenant -> hits, one per line, counts dropped
  sql -v tid="$1" -v phone="$PHONE" -v email="$EMAIL" -v name="$NAME" -f - < "$ROOT/tests/tools/privacy_scan.sql" |
    sed -E 's/ [0-9]+( kept)?$/\1/'
}
rec_file() { "${DC[@]}" exec -T freeswitch test -e "$REC_DIR/privacy-test/$1.wav" </dev/null && echo present || echo gone; }

cleanup() {
  local t g
  for t in "$TA:$TAG" "$TG:${TAG}g"; do
    g=${t#*:}; t=${t%%:*}
    sql >/dev/null 2>&1 <<SQL
CREATE TEMP TABLE c AS SELECT call_uuid FROM cdrs WHERE tenant_id = '$t' AND route_tag = 'privacy-$g';
DELETE FROM rpt_conversations WHERE tenant_id = '$t' AND call_id IN (SELECT call_uuid::text FROM c);
DELETE FROM rpt_calls WHERE tenant_id = '$t' AND call_id IN (SELECT call_uuid::text FROM c);
DELETE FROM csat_responses WHERE tenant_id = '$t' AND call_id IN (SELECT call_uuid FROM c);
DELETE FROM rec_recordings WHERE tenant_id = '$t' AND call_id IN (SELECT call_uuid::text FROM c);
DELETE FROM insight_conversations WHERE tenant_id = '$t' AND call_id IN (SELECT call_uuid::text FROM c);
DELETE FROM call_charges WHERE tenant_id = '$t' AND call_uuid IN (SELECT call_uuid FROM c);
DELETE FROM cdrs WHERE tenant_id = '$t' AND route_tag = 'privacy-$g';
DELETE FROM acd_contacts WHERE tenant_id = '$t' AND intent = 'privacy-$g';
DELETE FROM chn_surveys WHERE tenant_id = '$t' AND conversation_id IN
  (SELECT v.id::text FROM chn_conversations v JOIN chn_customers k ON k.tenant_id = v.tenant_id AND k.id = v.customer_id
   WHERE k.tenant_id = '$t' AND k.display_name LIKE '% $g');
DELETE FROM chn_customers WHERE tenant_id = '$t' AND display_name LIKE '% $g';
DELETE FROM chn_accounts WHERE tenant_id = '$t' AND name = 'Privacy test $g';
DELETE FROM dialer_campaigns WHERE tenant_id = '$t' AND name = 'privacy_$g';
DELETE FROM dialer_dnc WHERE tenant_id = '$t' AND list = 'privacy_$g';
DELETE FROM dialer_contact_hours WHERE tenant_id = '$t' AND phone_e164 = '$PHONE';
DELETE FROM api_callback_requests WHERE tenant_id = '$t' AND note = 'privacy-$g';
DELETE FROM contacts WHERE tenant_id = '$t' AND display_name = 'Pat Erase $g';
DELETE FROM integration_action_runs WHERE tenant_id = '$t' AND idempotency_key = 'privacy-$g';
DELETE FROM integration_webhook_subscriptions WHERE tenant_id = '$t' AND name = 'privacy-$g';
DELETE FROM privacy_requests WHERE tenant_id = '$t' AND reference = 'phase6c $TAG';
SQL
  done
  "${DC[@]}" exec -T freeswitch rm -f "$REC_DIR/privacy-test/$TAG.wav" "$REC_DIR/privacy-test/$TAG-held.wav" </dev/null 2>/dev/null
  [ -n "$SUPID" ] && { c=$(http admin DELETE "/tenants/$TA/users/$SUPID"); [ "$c" = 204 ] || echo "removing test supervisor: $c"; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
signin admin admin@zenconnect.local "$pw" || { unset pw; echo "platform admin sign-in failed"; exit 1; }
unset pw

# The customer in both companies; in acme its call has a real recording file and a second one on legal hold.
info "acme $(seed "$TA" "$TAG")"
info "globex $(seed "$TG" "${TAG}g")"
"${DC[@]}" exec -T freeswitch sh -c "mkdir -p $REC_DIR/privacy-test && head -c 32000 /dev/zero > $REC_DIR/privacy-test/$TAG.wav &&
  head -c 32000 /dev/zero > $REC_DIR/privacy-test/$TAG-held.wav && chown -R freeswitch $REC_DIR/privacy-test 2>/dev/null; true" </dev/null
q "UPDATE rec_recordings SET size_bytes = 32000, ready_at = now() WHERE tenant_id = '$TA' AND path = 'privacy-test/$TAG.wav';
   INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, legal_hold, legal_hold_reason)
   SELECT tenant_id, call_id, 'privacy-test/$TAG-held.wav', 'ready', 'inbound', true, 'phase6c' FROM rec_recordings
   WHERE tenant_id = '$TA' AND path = 'privacy-test/$TAG.wav'" >/dev/null
BEFORE_A=$(scan "$TA"); BEFORE_G=$(scan "$TG")
info "acme before: $(echo "$BEFORE_A" | wc -l) columns hold the customer"
BODY_DRY=$(jq -nc --arg p "$PHONE" --arg r "phase6c $TAG" '{phones: [$p], reference: $r}')
BODY=$(jq -nc --arg p "$(sed -E 's/^\+1([0-9]{3})([0-9]{3})([0-9]{4})$/(\1) \2-\3/' <<<"$PHONE")" --arg r "phase6c $TAG" \
  '{phones: [$p], dry_run: false, reference: $r}')

check_dryrun() {
  local c; c=$(http admin POST "/tenants/$TA/privacy/erase" "$BODY_DRY")
  info "dry run $c: $(jq -c '{counts, kept}' "$WORK/out")"
  local after; after=$(scan "$TA")
  if [ "$c" = 200 ] && jq -e '.dry_run and .counts.customers == 2 and .counts.transcripts == 1 and .counts.call_records == 2
        and .counts.recordings == 1 and ([.recordings[] | select(.legal_hold)] | length == 1)' "$WORK/out" >/dev/null &&
     [ "$after" = "$BEFORE_A" ] && [ "$(rec_file "$TAG")" = present ]; then
    pass dryrun "dry run counts 2 customer records, 2 calls, 1 transcript, 1 recording to delete and 1 on legal hold and changes nothing"
  else fail dryrun "status $c, scan changed: $([ "$after" = "$BEFORE_A" ] && echo no || echo yes)"; fi
}

check_erase() {
  local c t0 ms after
  t0=$(date +%s%3N); c=$(http admin POST "/tenants/$TA/privacy/erase" "$BODY"); ms=$(( $(date +%s%3N) - t0 ))
  info "erase $c in $ms ms: $(jq -c '{status, counts, kept, recordings}' "$WORK/out")"
  after=$(scan "$TA")
  info "acme after: $(echo "$after" | tr '\n' ';')"
  local masked; masked=$(q "SELECT string_agg(coalesce(caller_id_number, '-') || '>' || coalesce(destination_number, '-'), ', ' ORDER BY id)
                            FROM cdrs WHERE tenant_id = '$TA' AND route_tag = 'privacy-$TAG'")
  local recst; recst=$(q "SELECT string_agg(status || CASE WHEN legal_hold THEN '(held)' ELSE '' END, ',' ORDER BY legal_hold)
                          FROM rec_recordings WHERE tenant_id = '$TA' AND path LIKE 'privacy-test/$TAG%'")
  info "call records now: $masked; recordings: $recst; files: $(rec_file "$TAG") / held $(rec_file "$TAG-held")"
  if [ "$c" = 200 ] && [ "$after" = "dialer_dnc.phone_e164 kept" ] &&
     jq -e '.status == "partial" and .recordings.deleted == 1 and (.recordings.on_legal_hold | length == 1)' "$WORK/out" >/dev/null &&
     [ "$(rec_file "$TAG")" = gone ] && [ "$(rec_file "$TAG-held")" = present ] && [ "$recst" = "deleted,ready(held)" ] &&
     [[ "$masked" != *"${PHONE: -6}"* ]]; then
    pass erase "erased in $ms ms: only the do-not-call entry still holds the number; recording file deleted, held one kept; calls keep a masked number"
  else fail erase "status $c; leftovers: $(echo "$after" | tr '\n' ' ')"; fi
}

check_isolation() {
  local after; after=$(scan "$TG")
  [ -n "$after" ] && [ "$after" = "$BEFORE_G" ] &&
    pass isolation "globex's copy is untouched ($(echo "$after" | wc -l) columns, same as before)" ||
    fail isolation "globex changed: $(diff <(echo "$BEFORE_G") <(echo "$after") | tr '\n' ' ')"
}

check_records() {
  local c leak n
  c=$(http admin GET "/tenants/$TA/privacy/requests")
  n=$(jq --arg r "phase6c $TAG" '[.items[] | select(.reference == $r)] | length' "$WORK/out")
  leak=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$TA' AND action LIKE 'privacy.%' AND at > now() - interval '1 hour'
            AND (detail::text ~ '${PHONE: -9}' OR detail::text ILIKE '%$EMAIL%' OR detail::text ILIKE '%$NAME%')")
  leak=$((leak + $(q "SELECT count(*) FROM privacy_requests WHERE tenant_id = '$TA'
            AND (to_jsonb(privacy_requests)::text ~ '${PHONE: -9}' OR to_jsonb(privacy_requests)::text ILIKE '%$EMAIL%')")))
  local spw spc
  spw=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  spc=$(http admin POST "/tenants/$TA/users" "$(jq -nc --arg e "sup.$TAG@acme.local" --arg p "$spw" '{email: $e, display_name: "Privacy test supervisor", roles: ["supervisor"], password: $p}')")
  [ "$spc" = 201 ] && SUPID=$(jq -r .id "$WORK/out") && signin sup "sup.$TAG@acme.local" "$spw" && spc=$(http sup POST "/tenants/$TA/privacy/erase" "$BODY")
  unset spw
  info "requests listed $n, records naming the customer $leak, supervisor erase $spc"
  [ "$c" = 200 ] && [ "$n" = 2 ] && [ "$leak" = 0 ] && [ "$spc" = 403 ] &&
    pass records "dry run and erasure logged with a hash only (no number, email or name); a supervisor gets 403" ||
    fail records "list $c ($n), leaks $leak, supervisor $spc"
}

for c in "${CHECKS[@]}"; do
  case $c in
    dryrun) check_dryrun ;; erase) check_erase ;; isolation) check_isolation ;; records) check_records ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6c SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
