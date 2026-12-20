#!/usr/bin/env bash
# ZenConnect Phase 3c: business facts on the customer card (build plan P3-12) on a running stack.
# A sandbox connection (synthetic orders, bookings and cases) stands in for the ERP/CRM; Salesforce maps the
# same facts with one query (unit-tested against a fake org, not yet against a real one).
#   ringing   a call from a sandbox customer starts (zc.<tid>.call.started on the bus): within 1 s the call's
#             screen-pop has the customer with segment, lifetime value, open case and recent orders
#   card      the card's look-up by number (what the agent desktop asks while it rings) answers within 1 s
#             with the same facts
#   count     the Integrations overview counts one screen-pop for that call; a call from an unknown number
#             and an internal call count none
#   off       with the connection's "Show its customers on the customer card" switch off, no match comes back
#   access    another company cannot read the screen-pop; agents can (they are the ones on the call)
#   tests/phase3c_test.sh         all checks (in order)
# Tenant acme; the sandbox connection is removed at the end; the test calls are ended on the bus. Run as the
# stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(ringing card count off access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${4:-$TA}" -sub "$3" -roles "$1" -aud "$2"; }
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
ADMIN=$(tok tenant_admin integrations zc-test-admin)
SUP=$(tok supervisor integrations "$(python3 -c 'import uuid; print(uuid.uuid4())')")
AGENT=$(tok agent integrations "$(python3 -c 'import uuid; print(uuid.uuid4())')")
KNOWN=+15550100     # sandbox sample customer: 2 shipped orders (USD 148.52, Silver), 1 open case
UNKNOWN=+15557770123
CALLS=()
now() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
call_started() {  # call_id from to direction
  zc publish "zc.$TA.call.started" "$(jq -nc --arg c "$1" --arg f "$2" --arg t "$3" --arg d "$4" --arg at "$(now)" \
    '{call_id: $c, direction: $d, caller_id_number: $f, from_number: $f, destination_number: $t, to_number: $t, extensions: [], started_at: $at}')" >/dev/null
  CALLS+=("$1|$2|$3|$4")
}
SB=""
cleanup() {
  local c id f t d
  for c in "${CALLS[@]}"; do
    IFS='|' read -r id f t d <<<"$c"
    zc publish "zc.$TA.call.ended" "$(jq -nc --arg c "$id" --arg f "$f" --arg t "$t" --arg d "$d" --arg at "$(now)" \
      '{call_id: $c, direction: $d, caller_id_number: $f, destination_number: $t, ended_at: $at, duration_sec: 1, hangup_cause: "NORMAL_CLEARING"}')" >/dev/null
  done
  [ -n "$SB" ] && api DELETE "$INT/connections/$SB" "$ADMIN" >/dev/null
}
trap cleanup EXIT

r=$(api POST "$INT/connections" "$ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p3c sandbox $$\",\"config\":{\"seed\":true,\"screen_pop\":true}}")
SB=$(body "$r" | jq -r '.id // empty')
[ -n "$SB" ] || { echo "sandbox connection not created: ${r:0:200}"; exit 1; }
info "tenant acme=$TA, sandbox connection $SB"
facts_ok() {  # json of a lookup or screen-pop -> 0 when the sandbox match carries the expected facts
  jq -e --arg id "$SB" '[.matches[] | select(.connection_id == $id)][0] as $m | $m.display_name == "Layla Haddad"
    and $m.profile.segment == "Silver" and $m.profile.lifetime_value.amount == 148.52 and $m.profile.lifetime_value.currency == "USD"
    and ($m.profile.open_cases | length) == 1 and $m.profile.open_cases[0].title == "Router keeps dropping"
    and ($m.profile.recent_orders | length) == 2' <<<"$1" >/dev/null 2>&1
}
pops() { body "$(api GET "$INT/overview" "$SUP")" | jq -r '.today.screen_pops'; }
# Counters are written every 10 s: a screen-pop from the previous script (e.g. phase2u's calls) can land after
# the first read. Start from a count that held still for one write interval.
P0=$(pops)
for _ in 1 2 3; do sleep 11; p=$(pops); [ "$p" = "$P0" ] && break; P0=$p; done
CALL_KNOWN="p3c-$(python3 -c 'import uuid; print(uuid.uuid4())')"

check_ringing() {
  local t0 ms r sp=""
  t0=$(date +%s%N)
  call_started "$CALL_KNOWN" "$KNOWN" 8000 inbound
  while [ $(( ($(date +%s%N) - t0) / 1000000 )) -lt 5000 ]; do
    r=$(api GET "$INT/calls/$CALL_KNOWN/screen_pop" "$AGENT")
    if [ "$(code "$r")" = 200 ] && facts_ok "$(body "$r")"; then sp=$(body "$r"); break; fi
    sleep 0.05
  done
  ms=$(( ($(date +%s%N) - t0) / 1000000 ))
  info "screen-pop after ${ms} ms: $(jq -c --arg id "$SB" '[.matches[] | select(.connection_id == $id)][0] | {display_name, profile}' <<<"${sp:-{\}}" 2>/dev/null | cut -c1-400)"
  if [ -n "$sp" ] && [ "$ms" -le 1000 ]; then
    pass ringing "the ringing call's screen-pop has the customer's segment, value, open case and orders after ${ms} ms (limit 1000)"
  else fail ringing "screen-pop after ${ms} ms, facts: ${sp:+yes}"; fi
}

check_card() {
  local t0 ms r
  t0=$(date +%s%N)
  r=$(api GET "$INT/lookup?phone=$(jq -rn --arg v "$KNOWN" '$v|@uri')" "$AGENT")
  ms=$(( ($(date +%s%N) - t0) / 1000000 ))
  info "card look-up ($(code "$r")) in ${ms} ms, sources $(body "$r" | jq -c '[.sources[] | {connector, status, latency_ms}]' 2>/dev/null)"
  if [ "$(code "$r")" = 200 ] && facts_ok "$(body "$r")" && [ "$ms" -le 1000 ]; then
    pass card "the card's look-up by number answers in ${ms} ms with the same facts"
  else fail card "look-up $(code "$r") in ${ms} ms: $(body "$r" | cut -c1-200)"; fi
}

check_count() {
  local p1 c2 c3
  c2="p3c-$(python3 -c 'import uuid; print(uuid.uuid4())')"; c3="p3c-$(python3 -c 'import uuid; print(uuid.uuid4())')"
  call_started "$c2" "$UNKNOWN" 8000 inbound
  call_started "$c3" 1001 1002 internal
  sleep 13  # activity counters are written every 10 s
  p1=$(pops)
  info "screen-pops today: $P0 before, $p1 after one known caller, one unknown caller and one internal call"
  if [ $((p1 - P0)) = 1 ]; then pass count "one screen-pop counted for the known caller, none for the unknown number or the internal call"
  else fail count "screen-pops $P0 -> $p1 (want +1)"; fi
}

check_off() {
  local r n
  r=$(api PATCH "$INT/connections/$SB" "$ADMIN" '{"config":{"seed":true,"screen_pop":false}}')
  [ "$(code "$r")" = 200 ] || { fail off "turning the switch off: ${r:0:200}"; return; }
  sleep 1
  # A number not looked up yet, so no cached answer: +15550101 is another sample customer.
  r=$(api GET "$INT/lookup?phone=%2B15550101" "$AGENT")
  n=$(body "$r" | jq --arg id "$SB" '[.matches[] | select(.connection_id == $id)] | length' 2>/dev/null)
  info "switch off: look-up ($(code "$r")) gives $n sandbox matches"
  if [ "$(code "$r")" = 200 ] && [ "$n" = 0 ]; then pass off "with the switch off the sandbox gives no customer to the card"
  else fail off "switch off: $(code "$r") $n matches"; fi
}

check_access() {
  local g a
  g=$(code "$(api GET "http://127.0.0.1:8095/api/v1/tenants/$TA/integrations/calls/$CALL_KNOWN/screen_pop" "$(tok supervisor integrations zc-test-sup "$TG")")")
  a=$(code "$(api GET "$INT/calls/$CALL_KNOWN/screen_pop" "$AGENT")")
  if [[ "$g" =~ ^(403|404)$ ]] && [ "$a" = 200 ]; then pass access "globex cannot read acme's screen-pop ($g); acme's agent can ($a)"
  else fail access "globex $g, agent $a"; fi
}

for c in "${CHECKS[@]}"; do
  case $c in
    ringing) check_ringing ;; card) check_card ;; count) check_count ;; off) check_off ;; access) check_access ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 3c SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
