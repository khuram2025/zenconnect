#!/usr/bin/env bash
# ZenConnect Phase 6e: data retention per store (build plan P6-06, ADR 0034 section 6, migration 108) on a
# running stack, in two throwaway companies (zz-p6e-*) that the test creates and deletes. Never touches acme,
# globex or the demo companies.
#   defaults  a new company has no period for any store; supervisors cannot see or change retention
#   report    with 365 days in report mode, a run counts the synthetic customer's year-old rows
#             (tests/tools/privacy_seed.sql + retention_age.sql) and changes nothing
#   apply     in remove mode the old closed chat, sent reminder, finished campaign number and completed callback
#             are deleted and old call, billing, queue and survey numbers masked; the scheduled reminder, the
#             pending campaign number, today's call and the do-not-call entry stay
#   isolation the second company's copy is unchanged
#   schedule  the daily job's company list (privacy_retention_tenants) has exactly the companies with a period
#   records   runs and changes are listed and audited with counts only, never the number
#   tests/phase6e_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
# Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6e.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(defaults report apply isolation schedule records)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

TA=$(python3 -c 'import uuid; print(uuid.uuid4())')
TB=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6e$(date +%s)"
PHONE="+1555019$(printf '%04d' $((RANDOM % 10000)))"
EMAIL="pat.$(LC_ALL=C tr -dc a-z </dev/urandom | head -c 8)@example.test"
STORES=(messages call_records campaign_records callback_requests)

http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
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
  sql -v tid="$1" -v tag="$2" -f - < "$ROOT/tests/tools/retention_age.sql" >/dev/null
}
snapshot() {  # tenant -> one line describing the rows retention may touch
  q "SELECT concat_ws(' | ',
       (SELECT count(*) FROM chn_conversations WHERE tenant_id = '$1'), (SELECT count(*) FROM chn_messages WHERE tenant_id = '$1'),
       (SELECT string_agg(status, ',' ORDER BY channel) FROM chn_reminders WHERE tenant_id = '$1'),
       (SELECT string_agg(coalesce(caller_id_number, '-') || '>' || coalesce(destination_number, '-') || '>' || coalesce(dialed_e164, '-'), ',' ORDER BY start_stamp) FROM cdrs WHERE tenant_id = '$1'),
       (SELECT string_agg(dialed_e164, ',') FROM call_charges WHERE tenant_id = '$1'),
       (SELECT string_agg(coalesce(caller_number, '-') || '/' || coalesce(caller_name, '-'), ',' ORDER BY channel) FROM acd_contacts WHERE tenant_id = '$1'),
       (SELECT string_agg(caller_number, ',') FROM csat_responses WHERE tenant_id = '$1'),
       (SELECT string_agg(status, ',' ORDER BY status) FROM dialer_records WHERE tenant_id = '$1'),
       (SELECT count(*) FROM dialer_attempts WHERE tenant_id = '$1'),
       (SELECT count(*) FROM api_callback_requests WHERE tenant_id = '$1'),
       (SELECT count(*) FROM dialer_dnc WHERE tenant_id = '$1'))"
}

cleanup() {
  local t left
  for t in "$TA" "$TB"; do
    # Messages refer to their chat account without a cascade, so conversations go first.
    sql -c "DELETE FROM chn_conversations WHERE tenant_id = '$t'" -c "DELETE FROM tenants WHERE id = '$t'" >/dev/null </dev/null ||
      echo "could not delete test company $t"
  done
  left=$(q "SELECT count(*) FROM tenants WHERE id IN ('$TA', '$TB')")
  [ "$left" = 0 ] && echo "     test companies removed" || echo "     WARNING: $left test company(ies) left"
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
signin admin admin@zenconnect.local "$pw" || { unset pw; echo "platform admin sign-in failed"; exit 1; }
unset pw

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES
     ('$TA', 'zz-p6e-a-${TA:0:8}', 'Retention test A', 'zz-p6e-a-${TA:0:8}.test'),
     ('$TB', 'zz-p6e-b-${TB:0:8}', 'Retention test B', 'zz-p6e-b-${TB:0:8}.test')" >/dev/null
info "A $(seed "$TA" "${TAG}a")"
info "B $(seed "$TB" "${TAG}b")"
BEFORE_A=$(snapshot "$TA"); BEFORE_B=$(snapshot "$TB")
info "A before: $BEFORE_A"

check_defaults() {
  local c spw spc sput
  c=$(http admin GET "/tenants/$TA/privacy/retention")
  local ok; ok=$(jq -c '[.stores[] | [.store, .days, .mode]]' "$WORK/out")
  info "settings $c: $ok; elsewhere: $(jq -c '[.other[] | [.store, .days]]' "$WORK/out")"
  spw=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  spc=$(http admin POST "/tenants/$TA/users" "$(jq -nc --arg e "sup.$TAG@zz-p6e.test" --arg p "$spw" '{email: $e, display_name: "Retention test supervisor", roles: ["supervisor"], password: $p}')")
  if [ "$spc" = 201 ] && signin sup "sup.$TAG@zz-p6e.test" "$spw"; then
    spc=$(http sup GET "/tenants/$TA/privacy/retention"); sput=$(http sup PUT "/tenants/$TA/privacy/retention/messages" '{"days": 365}')
  else sput=none; fi
  unset spw
  info "supervisor: read $spc, change $sput"
  [ "$c" = 200 ] && [ "$ok" = '[["messages",null,"report"],["call_records",null,"report"],["campaign_records",null,"report"],["callback_requests",null,"report"]]' ] &&
    [ "$spc" = 403 ] && [ "$sput" = 403 ] &&
    pass defaults "a new company keeps everything (no period, report only); supervisors get 403" ||
    fail defaults "status $c, settings $ok, supervisor $spc/$sput"
}

check_report() {
  local s c bad=0
  for s in "${STORES[@]}"; do
    c=$(http admin PUT "/tenants/$TA/privacy/retention/$s" '{"days": 365}'); [ "$c" = 200 ] || { bad=1; info "PUT $s: $c $(cat "$WORK/out")"; }
  done
  local ap; ap=$(http admin POST "/tenants/$TA/privacy/retention/run" '{"store": "messages", "apply": true}')
  c=$(http admin POST "/tenants/$TA/privacy/retention/run" '{}')
  local counts; counts=$(jq -cS '[.items[] | .counts]' "$WORK/out")
  info "report run $c: $counts; apply while report-only: $ap"
  local after; after=$(snapshot "$TA")
  [ $bad = 0 ] && [ "$c" = 200 ] && [ "$ap" = 409 ] && [ "$after" = "$BEFORE_A" ] &&
    [ "$counts" = '[{"conversations":1,"reminders":1},{"billing_rows":1,"call_records":2,"call_surveys":1,"queue_contacts":2},{"campaign_records":1},{"callback_requests":1}]' ] &&
    pass report "365 days, report only: counts 1 chat, 1 reminder, 2 calls, 1 billing row, 2 queue contacts, 1 survey, 1 campaign number, 1 callback; nothing changed; removal refused (409)" ||
    fail report "status $c, counts $counts, apply $ap, changed: $([ "$after" = "$BEFORE_A" ] && echo no || echo yes)"
}

check_apply() {
  local s c bad=0 t0 ms
  for s in "${STORES[@]}"; do
    c=$(http admin PUT "/tenants/$TA/privacy/retention/$s" '{"days": 365, "mode": "apply"}'); [ "$c" = 200 ] || bad=1
  done
  t0=$(date +%s%3N); c=$(http admin POST "/tenants/$TA/privacy/retention/run" '{"apply": true}'); ms=$(( $(date +%s%3N) - t0 ))
  info "apply run $c in $ms ms: $(jq -c '[.items[] | [.store, .mode, .counts]]' "$WORK/out")"
  local after; after=$(snapshot "$TA")
  info "A after: $after"
  local tail6=${PHONE: -6}
  local expect="0 | 0 | scheduled | ${PHONE:2:4}******>8001>-,1001>00${PHONE:1:5}******>${PHONE:0:6}******,${PHONE}>8001>- | ${PHONE:0:6}****** | ${PHONE:0:6}******/-,${PHONE:0:6}******/- | ${PHONE:0:6}****** | pending | 0 | 0 | 1"
  http admin POST "/tenants/$TA/privacy/retention/run" '{"apply": true}' >/dev/null
  local again; again=$(jq -c '[.items[] | .counts | add]' "$WORK/out")
  info "second run: $again"
  [ $bad = 0 ] && [ "$c" = 200 ] && [ "$after" = "$expect" ] && [ "$again" = "[0,0,0,0]" ] && [[ "$after" == *"$PHONE"* ]] &&
    pass apply "removed old chat, sent reminder, finished campaign number, completed callback; masked old call, billing, queue and survey numbers in $ms ms; scheduled reminder, pending number, today's call and do-not-call kept; second run finds nothing" ||
    fail apply "status $c; got '$after'; expected '$expect'; second run $again (last digits ${tail6})"
}

check_isolation() {
  local after; after=$(snapshot "$TB")
  [ "$after" = "$BEFORE_B" ] && pass isolation "company B unchanged ($after)" || fail isolation "B changed: $BEFORE_B -> $after"
}

check_schedule() {
  local list; list=$(sql -c "SET ROLE zen_app" -c "SELECT string_agg(t::text, ',' ORDER BY t) FROM privacy_retention_tenants() t WHERE t IN ('$TA', '$TB')" </dev/null | tail -1)
  local hour; hour=$(http admin GET "/tenants/$TA/privacy/retention" >/dev/null; jq .schedule_hour "$WORK/out")
  info "daily job companies among the two: $list; hour $hour"
  [ "$list" = "$TA" ] && [ -n "$hour" ] && [ "$hour" != null ] &&
    pass schedule "the daily job (hour $hour) lists A (period set) and not B (none)" || fail schedule "list '$list', hour $hour"
}

check_records() {
  local c n leak audits
  c=$(http admin GET "/tenants/$TA/privacy/retention")
  n=$(jq '.runs | length' "$WORK/out")
  leak=$(q "SELECT (SELECT count(*) FROM privacy_retention_runs WHERE tenant_id = '$TA' AND to_jsonb(privacy_retention_runs)::text ~ '${PHONE: -9}')
             + (SELECT count(*) FROM audit_log WHERE tenant_id = '$TA' AND action LIKE 'privacy.retention%' AND detail::text ~ '${PHONE: -9}')")
  audits=$(q "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log
              WHERE tenant_id = '$TA' AND action LIKE 'privacy.retention%' GROUP BY 1) x")
  info "runs listed $n; audit $audits; records naming the number $leak"
  [ "$c" = 200 ] && [ "$n" = 12 ] && [ "$leak" = 0 ] &&
    [ "$audits" = "privacy.retention_applied=8,privacy.retention_changed=8,privacy.retention_report=4" ] &&
    pass records "12 runs listed; 8 changes, 4 reports and 8 removals audited with counts only, never the number" ||
    fail records "status $c, runs $n, audit $audits, leaks $leak"
}

for c in "${CHECKS[@]}"; do
  case $c in
    defaults) check_defaults ;; report) check_report ;; apply) check_apply ;; isolation) check_isolation ;;
    schedule) check_schedule ;; records) check_records ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6e SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
