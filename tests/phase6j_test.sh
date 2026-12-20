#!/usr/bin/env bash
# ZenConnect Phase 6j: quality reviewer, integration administrator and auditor roles (build plan P6-05, ADR 0035 s9,
# migration 116) on a running stack, through web-admin and its service proxy, in a throwaway company (zz-p6j-*) that
# the test creates and deletes. Never touches acme, globex or the demo companies.
#   quality      team call history, coaching, quality reviews and scorecards (conv-intel) and recordings (recordings
#                service); no wallboard, audit log, reports, integrations or settings
#   integrations API keys and every integrations-service screen; no audit log, people, call history or reviews
#   auditor      reads the audit log, sign-in and access settings, the access report, people, customer-data settings
#                and the settings history (ops); every change refused
#   sso          single sign-on group rules can name the new roles; unknown role names are refused
#   report       the access report names each role and what it can do
#   tests/phase6j_test.sh            all checks
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6j.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(quality integrations auditor sso report)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6j$(date +%s)"
DOM="zz-p6j.test"
PW="Rl$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-8m"

# Sign-ins are limited to 10 a minute per address: pace them (count kept in a file; logins run inside $(...)).
PACE="$WORK/pace"; echo "0 $(date +%s)" > "$PACE"
pace() {
  local n t0; read -r n t0 < "$PACE"
  if [ "$n" -ge 8 ]; then
    local wait=$(( 62 - ($(date +%s) - t0) )); [ $wait -gt 0 ] && { info "(waiting ${wait}s for the sign-in limit)" >&2; sleep $wait; }
    n=0; t0=$(date +%s)
  fi
  [ "$n" -eq 0 ] && t0=$(date +%s)
  echo "$((n + 1)) $t0" > "$PACE"
}
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
# Statuses of several GETs as one string: who path...
gets() { local who=$1 p out=""; shift; for p in "$@"; do out+="$(http "$who" GET "${p//:t/$T}") "; done; echo "${out% }"; }

cleanup() {
  q "DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6j-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6j-${T:0:8}', 'Roles test', 'zz-p6j-${T:0:8}.test')" >/dev/null
for r in tenant_admin quality integration_admin auditor; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "$r.$TAG@$DOM" --arg r "$r" --arg p "$PW" '{email: $e, display_name: ("Roles " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create $r ($c: $(jq -c '.errors // .detail' "$WORK/out"))"; exit 1; }
  [ "$(login "$r" "$r.$TAG@$DOM" "$PW")" = 200 ] || { echo "$r sign-in failed"; exit 1; }
done
REC=$(q "INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause, recording_path)
     VALUES ('$T', gen_random_uuid(), '+15550100', '1001', 'default', now() - interval '1 hour', now() - interval '59 minutes', now() - interval '58 minutes', 120, 60,
             'NORMAL_CLEARING', '/var/lib/freeswitch/recordings/zz-p6j.test/none.wav') RETURNING id")

check_quality() {
  local yes no rec admrec
  yes=$(gets quality /tenants/:t/analytics/calls /tenants/:t/coaching/moments /svc/conv-intel/tenants/:t/scorecards /svc/conv-intel/tenants/:t/evaluations \
    /svc/conv-intel/tenants/:t/quality/coverage /svc/recordings/tenants/:t/recordings)
  no=$(gets quality /tenants/:t/live/snapshot /tenants/:t/audit /tenants/:t/security /svc/reporting/tenants/:t/reporting/catalog \
    /svc/integrations/tenants/:t/integrations/connections /svc/conv-intel/tenants/:t/copilot/approvals /tenants/:t/api-keys)
  rec=$(http quality GET "/tenants/$T/cdrs/$REC/recording"); admrec=$(http tenant_admin GET "/tenants/$T/cdrs/$REC/recording")
  info "quality reviewer: call history, coaching, scorecards, evaluations, coverage, recordings list: $yes"
  info "  wallboard, audit log, sign-in settings, reports, integrations, copilot approvals, API keys: $no; a recording $rec (administrator $admrec, no file)"
  [ "$yes" = "200 200 200 200 200 200" ] && [ "$no" = "403 403 403 403 403 403 403" ] && [ "$rec" = "$admrec" ] && [ "$rec" != 403 ] &&
    pass quality "a quality reviewer reviews calls (history, coaching, scorecards, evaluations, recordings) and reaches nothing live or administrative" ||
    fail quality "yes $yes no $no rec $rec/$admrec"
}

check_integrations() {
  local yes no key
  yes=$(gets integration_admin /tenants/:t/api-keys /svc/integrations/tenants/:t/integrations/connections /svc/integrations/tenants/:t/integrations/webhooks /svc/integrations/tenants/:t/integrations/custom_actions)
  key=$(http integration_admin POST "/tenants/$T/api-keys" '{"name": "phase6j", "scopes": ["callbacks:read"]}')
  no=$(gets integration_admin /tenants/:t/audit /tenants/:t/users /tenants/:t/analytics/calls /svc/conv-intel/tenants/:t/scorecards /tenants/:t/security)
  info "integration admin: API keys, connections, webhooks, custom actions $yes, new key $key; audit, people, call history, scorecards, sign-in settings $no"
  [ "$yes" = "200 200 200 200" ] && [ "$key" = 201 ] && [ "$no" = "403 403 403 403 403" ] &&
    pass integrations "an integration administrator runs integrations and API keys, nothing else" || fail integrations "yes $yes key $key no $no"
}

check_auditor() {
  local yes no ops
  yes=$(gets auditor /tenants/:t/audit /tenants/:t/security /tenants/:t/sso/providers /tenants/:t/sign-in-policy /tenants/:t/access-policy \
    /tenants/:t/access-report /tenants/:t/users /tenants/:t/privacy/requests /tenants/:t/privacy/retention)
  ops=$(gets auditor /svc/ops/tenants/:t/config/changes /svc/ops/tenants/:t/config/export)
  local w=""
  w+="$(http auditor PUT "/tenants/$T/security" '{"mfa_required_for_admins": true}') "
  w+="$(http auditor PUT "/tenants/$T/sign-in-policy" '{"min_length": 12}') "
  w+="$(http auditor PUT "/tenants/$T/access-policy" '{"supervisors_see": "own_queues"}') "
  w+="$(http auditor POST "/tenants/$T/users" '{"email": "x@zz-p6j.test", "display_name": "X", "roles": ["agent"]}') "
  w+="$(http auditor POST "/tenants/$T/privacy/erase" '{"phones": ["+15550100"]}') "
  w+="$(http auditor POST "/svc/ops/tenants/$T/config/import" '{}') "
  w+="$(http auditor GET "/tenants/$T/api-keys")"
  info "auditor reads audit, two-step, SSO, password rules, supervisor rule, access report, people, erasure requests, retention: $yes; settings history and export $ops"
  info "  changes (two-step, password rules, supervisor rule, add person, erase, import settings) and API keys: $w"
  [ "$yes" = "200 200 200 200 200 200 200 200 200" ] && [ "$ops" = "200 200" ] && [ "$w" = "403 403 403 403 403 403 403" ] &&
    pass auditor "an auditor reads audit, sign-in, access and data-protection settings and the settings history, and every change is refused" ||
    fail auditor "yes $yes ops $ops writes $w"
}

check_sso() {
  local ok bad
  ok=$(http tenant_admin POST "/tenants/$T/sso/providers" '{"name": "Test IdP", "issuer": "https://idp.zz-p6j.test", "client_id": "zz", "enabled": false,
        "role_map": [{"group": "QA", "roles": ["quality"]}, {"group": "Audit", "roles": ["auditor"]}], "default_roles": ["integration_admin"]}')
  local m; m=$(jq -c '[.role_map[].roles[]] + .default_roles' "$WORK/out")
  bad=$(http tenant_admin POST "/tenants/$T/sso/providers" '{"name": "Bad", "issuer": "https://idp2.zz-p6j.test", "client_id": "zz", "role_map": [{"group": "x", "roles": ["reviewer"]}]}')
  info "provider with group rules for the new roles $ok $m; unknown role $bad"
  [ "$ok" = 201 ] && [ "$m" = '["quality","auditor","integration_admin"]' ] && [ "$bad" = 422 ] &&
    pass sso "single sign-on group rules name the new roles; unknown names refused" || fail sso "ok $ok $m bad $bad"
}

check_report() {
  local c got
  c=$(http auditor GET "/tenants/$T/access-report")
  got=$(jq -c '[.people[] | {(.roles[0]): .can}] | add' "$WORK/out")
  info "access report $c: $got"
  [ "$c" = 200 ] && [[ $got == *'"quality":["analytics","coaching","quality_reviews"]'* && $got == *'"integration_admin":["api_keys","integrations"]'* &&
     $got == *'"auditor":["security_review","audit_log"]'* ]] &&
    pass report "the access report says what each new role can do" || fail report "$c $got"
}

for c in "${CHECKS[@]}"; do
  case $c in
    quality) check_quality ;; integrations) check_integrations ;; auditor) check_auditor ;; sso) check_sso ;; report) check_report ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6j SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
