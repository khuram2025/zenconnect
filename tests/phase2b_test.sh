#!/usr/bin/env bash
# ZenConnect Phase 2b: the AI action framework on mock records (build plan P3-02, ADR 0023 section 7).
# Every write goes the production path: the AI gateway's policy decides (caller confirmed), signs a grant for
# the exact arguments, integrations checks it, runs the action on the built-in sandbox connector and records
# the run. Offline: the sandbox holds synthetic bookings and cases; nothing leaves the stack.
#   retry     a booking sent three times (same grant again after a "lost reply", then a fresh grant for the
#             same tool call) makes one booking; the second and third answers are replays
#   dryrun    a dry run of a case update shows the change and changes nothing (no grant needed)
#   undo_ai   the AI agent undoes the booking with undo_action (its own grant): the booking is cancelled
#   undo_person  a case update is undone by a supervisor (no grant, their id in audit_log): fields restored
#   conflict  an undo after a later change to the same case is refused (409 undo_conflict), nothing overwritten
#   audit     audit_log has the executed, replayed and refused rows with grant ids, and no arguments
#   tests/phase2b_test.sh        all checks (in order; each builds on the one before)
# Tenant acme (as phase1m); the sandbox connection is removed at the end. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p2b.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(retry dryrun undo_ai undo_person conflict audit)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }

TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
int_api() {  # method path token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$INT$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
CONV="p2b-$$-$RANDOM"
authorize() {  # tool tool_call_id args_json -> the gateway's reply (caller confirmed)
  curl -s -X POST -H "Authorization: Bearer $(tok agent ai-gateway service:voice-agent)" -H 'Content-Type: application/json' \
    --data-binary "{\"conversation_id\":\"$CONV\",\"tool_call\":{\"id\":\"$2\",\"name\":\"$1\",\"arguments\":$3},\"context\":{\"caller_confirmed\":true}}" \
    "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/tool_authorizations"
}
invoke() {  # tool tool_call_id grant args_json -> "status body"
  int_api POST "/tools/$1/invoke" "$RT" "{\"arguments\":$4,\"grant\":\"$3\",\"conversation_id\":\"$CONV\",\"tool_call_id\":\"$2\"}"
}
read_tool() { int_api POST "/tools/$1/invoke" "$RT" "{\"arguments\":$2}" | cut -d' ' -f2-; }
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
case_field() { read_tool get_record "{\"object\":\"case\",\"id\":\"$1\"}" | jq -r ".result.record.fields.$2 // \"-\""; }

RT=$(tok agent integrations service:voice-agent)
ADMIN=$(tok tenant_admin integrations zc-test-admin)
SUP_ID=$(python3 -c 'import uuid; print(uuid.uuid4())')
SUP=$(tok supervisor integrations "$SUP_ID")
r=$(int_api POST /connections "$ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p2b sandbox $$\",\"config\":{}}")
CONN=$(body "$r" | jq -r '.id // empty')
cleanup() { [ -n "$CONN" ] && int_api DELETE "/connections/$CONN" "$ADMIN" >/dev/null; [ -n "${KEEP_WORK:-}" ] || rm -rf "$WORK"; }
trap cleanup EXIT
[ -n "$CONN" ] || { echo "sandbox connection not created: $r"; exit 1; }
info "tenant acme=$TA, sandbox connection $CONN, conversation $CONV"
AUDIT0=$(admin_sql "SELECT coalesce(max(id), 0) FROM audit_log")

check_retry() {
  local args='{"customer_phone":"+15550123","service":"router installation","start":"2026-12-22T10:00:00Z"}' a g r1 r2 r3 g2 n
  a=$(authorize create_booking p2b-book "$args"); g=$(jq -r '.grant // empty' <<<"$a")
  r1=$(invoke create_booking p2b-book "$g" "$args")
  r2=$(invoke create_booking p2b-book "$g" "$args")
  g2=$(authorize create_booking p2b-book "$args" | jq -r '.grant // empty')
  r3=$(invoke create_booking p2b-book "$g2" "$args")
  BOOKING=$(body "$r1" | jq -r '.result.booking_id // empty'); BOOK_RUN=$(body "$r1" | jq -r '.run_id // empty')
  n=$(read_tool search_records '{"object":"booking","customer_phone":"+15550123"}' | jq -r '.result.count')
  info "decision $(jq -r .policy.decision <<<"$a"); 1st ${r1:0:110}"; info "same grant again ${r2:0:110}"; info "fresh grant, same call ${r3:0:110}"
  if [ -n "$g" ] && [ -n "$g2" ] && [ "$(code "$r1")" = 200 ] && [ -n "$BOOKING" ] \
     && [ "$(body "$r2" | jq -r '.result.booking_id + "/" + (.replayed|tostring)')" = "$BOOKING/true" ] \
     && [ "$(body "$r3" | jq -r '.result.booking_id + "/" + (.replayed|tostring)')" = "$BOOKING/true" ] && [ "$n" = 1 ]; then
    pass retry "booking sent 3 times through the gateway made one booking ($BOOKING); retries replayed the first result"
  else fail retry "booking=$BOOKING count=$n"; fi
}

check_dryrun() {
  local r before after
  before=$(case_field CS-7001 status)
  r=$(int_api POST /tools/update_case/invoke "$RT" '{"dry_run":true,"arguments":{"case_id":"CS-7001","status":"resolved"}}')
  after=$(case_field CS-7001 status)
  info "dry run ${r:0:160}"
  if [ "$(code "$r")" = 200 ] && [ "$(body "$r" | jq -r '.result.would.changes.status | "\(.from)->\(.to)"')" = "open->resolved" ] \
     && [ "$before" = open ] && [ "$after" = open ]; then
    pass dryrun "dry run showed open -> resolved without a grant and changed nothing"
  else fail dryrun "before=$before after=$after"; fi
}

check_undo_ai() {
  local args g r st
  args="{\"run_id\":\"$BOOK_RUN\"}"
  g=$(authorize undo_action p2b-undo "$args" | jq -r '.grant // empty')
  r=$(invoke undo_action p2b-undo "$g" "$args")
  st=$(read_tool get_record "{\"object\":\"booking\",\"id\":\"$BOOKING\"}" | jq -r '.result.record.fields.status')
  info "undo ${r:0:160}"
  if [ "$(code "$r")" = 200 ] && [ "$(body "$r" | jq -r .result.undone)" = true ] && [ "$st" = cancelled ]; then
    pass undo_ai "the AI agent undid booking $BOOKING through the gateway: cancelled"
  else fail undo_ai "undo=${r:0:80} status=$st"; fi
}

check_undo_person() {
  local args='{"case_id":"CS-7001","status":"resolved","priority":"high","note":"Router replaced."}' g r run u s1 s2 p n
  g=$(authorize update_case p2b-case1 "$args" | jq -r '.grant // empty')
  r=$(invoke update_case p2b-case1 "$g" "$args"); run=$(body "$r" | jq -r '.run_id // empty')
  s1=$(case_field CS-7001 status)
  u=$(int_api POST "/tools/runs/$run/undo" "$SUP")
  s2=$(case_field CS-7001 status); p=$(case_field CS-7001 priority); n=$(case_field CS-7001 notes)
  info "update ${r:0:100}; after update $s1; undo ${u:0:100}; after undo $s2/$p/notes=$n"
  if [ "$(code "$r")" = 200 ] && [ "$s1" = resolved ] && [ "$(code "$u")" = 200 ] && [ "$s2/$p/$n" = "open/normal/-" ]; then
    pass undo_person "a supervisor undid the case update: status, priority and notes back as before"
  else fail undo_person "update=$(code "$r") undo=${u:0:80}"; fi
}

check_conflict() {
  local a1='{"case_id":"CS-7002","status":"pending"}' a2='{"case_id":"CS-7002","priority":"urgent"}' g r run u
  g=$(authorize update_case p2b-case2 "$a1" | jq -r '.grant // empty'); r=$(invoke update_case p2b-case2 "$g" "$a1"); run=$(body "$r" | jq -r '.run_id // empty')
  g=$(authorize update_case p2b-case3 "$a2" | jq -r '.grant // empty'); invoke update_case p2b-case3 "$g" "$a2" >/dev/null
  u=$(int_api POST "/tools/runs/$run/undo" "$SUP")
  info "undo after a later change: ${u:0:120}"
  if [[ "$u" == "409 "*undo_conflict* ]] && [ "$(case_field CS-7002 status)/$(case_field CS-7002 priority)" = "pending/urgent" ]; then
    pass conflict "undo refused after a later change (409 undo_conflict); the later change kept"
  else fail conflict "undo=${u:0:80}"; fi
}

check_audit() {
  local rows leak person
  rows=$(admin_sql "SELECT action || ' ' || target FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND target LIKE 'action/%'" | sort | uniq -c | tr -s ' ')
  leak=$(admin_sql "SELECT count(*) FROM audit_log WHERE id > $AUDIT0 AND (detail ? 'arguments' OR detail::text LIKE '%Router replaced%' OR detail::text LIKE '%15550123%')")
  person=$(admin_sql "SELECT count(*) FROM audit_log WHERE id > $AUDIT0 AND actor_user_id = '$SUP_ID' AND action = 'ai.action.executed'")
  info "$(tr '\n' ';' <<<"$rows")"
  if grep -q "1 ai.action.executed action/create_booking" <<<"$rows" && grep -q "2 ai.action.replayed action/create_booking" <<<"$rows" \
     && grep -q "ai.action.checked action/update_case" <<<"$rows" && grep -q "ai.action.refused action/undo_action" <<<"$rows" \
     && [ "$leak" = 0 ] && [ "$person" = 1 ]; then
    pass audit "executed, replayed, checked and refused rows written; the supervisor's undo carries their id; no arguments stored"
  else fail audit "leak=$leak person=$person"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2b summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
