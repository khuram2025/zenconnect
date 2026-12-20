#!/usr/bin/env bash
# ZenConnect Phase 2e: test calls from the AI agents page (build plan P2-04, ADR 0026 "Test calls").
# The real voice agent, AI gateway (mock model, the shipped policy) and integrations; the console's request is
# made with a supervisor token, like web-admin's proxy. A draft definition with a mock lookup and the
# integration action create_ticket is sent inline, as web-admin sends a saved draft.
#   start     the test call answers with the draft's greeting, names the version, says what is simulated
#   lookup    a typed line runs a mock tool; the trace shows proposed + final check + ran, and stage timings
#   dryrun    create_ticket needs the caller's yes; after "yes" it runs as a dry run: integrations audit it as
#             checked, nothing executed, no ticket
#   quiet     nothing reached the bus: no voice event and no AI session row for the test call
#   isolation another company's token cannot see the test call
#   end       hanging up ends it with a result; typing afterwards is refused (409)
# Tenant acme. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WORK=$(mktemp -d /tmp/zen_p2e.XXXXXX)
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"' EXIT
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(start lookup dryrun quiet isolation end)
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
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$2" -roles supervisor -aud voice-agent; }
SUP=$(tok "$TA" zc-test-sup)
VA="http://127.0.0.1:8101/api/v1/tenants/$TA/voice/test-calls"
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -m 90 -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
st() { cut -d' ' -f1 <<<"$1"; }
bd() { cut -d' ' -f2- <<<"$1"; }
DEF='{"name":"P2E test agent","profile":"appliance","instructions":"Help callers with orders and tickets.","languages":["en"],
 "default_language":"en","greeting":{"en":"Hello, this is the test agent."},"handoff":{"queue":"support"},
 "tools":[{"name":"lookup_order","description":"Look up an order","parameters":{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"]},
           "executor":{"type":"mock","result":{"status":"shipped"}}},
          {"name":"create_ticket","description":"Open a helpdesk ticket","parameters":{"type":"object","properties":{"subject":{"type":"string"}},"required":["subject"]},
           "executor":{"type":"integration"},"confirm_prompt":{"en":"I will open a ticket about {subject}."}}]}'
S_VOICE=$(zc last-seq ZC_VOICE 2>/dev/null || echo 0)
START=$(api POST "$VA" "$SUP" "{\"agent_id\":\"p2e-agent\",\"version\":\"version 1 (draft)\",\"definition\":$DEF}")
CID=$(bd "$START" | jq -r '.test_call_id // empty')
info "tenant acme=$TA test call=$CID start=$(st "$START")"

check_start() {
  local b; b=$(bd "$START")
  info "greeting: $(jq -c '[.transcript[] | {role, text}]' <<<"$b" 2>/dev/null)"
  if [ "$(st "$START")" = 200 ] && jq -e '.agent.version == "version 1 (draft)" and (.transcript[0].text | test("test agent")) and .simulated == ["phone line","speech recognition","speech"]' <<<"$b" >/dev/null; then
    pass start "the draft answers with its greeting; version and simulated parts named"
  else fail start "$START"; fi
}

check_lookup() {
  local r b; r=$(api POST "$VA/$CID/say" "$SUP" '{"text":"lookup_order A-17 please"}'); b=$(bd "$r")
  info "turn: $(jq -c '{heard: [.transcript[] | select(.role=="caller") | .text], replies: [.transcript[] | select(.role=="agent") | .text], trace: [.trace[] | {kind, tool, decision, dry_run, ms}], latency, turn_ms}' <<<"$b")"
  if [ "$(st "$r")" = 200 ] && jq -e '([.trace[] | .kind] == ["proposed","checked","ran"]) and (.trace[2].tool == "lookup_order") and (.trace[2].result.status == "shipped")
       and (.latency[0].model_first_text_ms | type == "number") and (.transcript | any(.role == "agent"))' <<<"$b" >/dev/null; then
    pass lookup "heard, reply, proposed + final check + ran with the result, stage timings ($(jq -r '"model first words \(.latency[0].model_first_text_ms) ms, turn \(.turn_ms) ms"' <<<"$b"))"
  else fail lookup "$r"; fi
}

check_dryrun() {
  local r1 r2 b ran audit exec bad=()
  r1=$(api POST "$VA/$CID/say" "$SUP" '{"text":"create_ticket printer broken"}')
  info "asks: $(bd "$r1" | jq -c '[.transcript[] | select(.role=="agent") | .text]')"
  bd "$r1" | jq -e '.transcript | any(.role == "agent" and (.text | test("open a ticket about printer")))' >/dev/null || bad+=("the confirmation question is not in the transcript")
  r2=$(api POST "$VA/$CID/say" "$SUP" '{"text":"yes"}'); b=$(bd "$r2")
  ran=$( (bd "$r1"; echo "$b") | jq -sc '[.[].trace[] | select(.tool == "create_ticket")]')
  info "create_ticket steps: $(jq -c '[.[] | {kind, decision, dry_run, result}]' <<<"$ran")"
  jq -e 'any(.kind == "ran" and .dry_run == true and .result.dry_run == true and .result.would.create == "ticket")' <<<"$ran" >/dev/null || bad+=("no dry run: $ran")
  audit=$(admin_sql "SELECT action FROM audit_log WHERE tenant_id = '$TA' AND detail->>'conversation_id' = 'test:$CID' ORDER BY id")
  info "integrations audit for the test call: $(tr '\n' ' ' <<<"$audit")"
  grep -q '^ai.action.checked$' <<<"$audit" || bad+=("not audited as checked")
  grep -q 'ai.action.executed' <<<"$audit" && bad+=("an action executed")
  if [ ${#bad[@]} -eq 0 ]; then pass dryrun "create_ticket after the caller's yes ran as a dry run: audited as checked, nothing executed"
  else fail dryrun "${bad[*]}"; fi
}

check_quiet() {
  local n rows
  zc collect ZC_VOICE "$S_VOICE" > "$WORK/voice.jsonl" 2>/dev/null
  n=$(grep -c "test:$CID\|test-${CID:0:8}" "$WORK/voice.jsonl" || true)
  rows=$(admin_sql "SELECT count(*) FROM rpt_ai_sessions WHERE call_id = 'test:$CID'" 2>/dev/null || echo "?")
  info "voice events about the test call: $n; AI session rows: $rows"
  if [ "$n" = 0 ] && [ "$rows" = 0 ]; then pass quiet "no voice event on the bus and no report row for the test call"
  else fail quiet "events $n rows $rows"; fi
}

check_isolation() {
  local r; r=$(api GET "http://127.0.0.1:8101/api/v1/tenants/$TG/voice/test-calls/$CID" "$(tok "$TG" zc-test-globex)")
  info "globex reads it: $(st "$r")"
  if [ "$(st "$r")" = 404 ]; then pass isolation "another company cannot see the test call (404)"; else fail isolation "$r"; fi
}

check_end() {
  local r b again; r=$(api POST "$VA/$CID/end" "$SUP" '{}'); b=$(bd "$r")
  again=$(api POST "$VA/$CID/say" "$SUP" '{"text":"hello?"}')
  info "end: $(st "$r") $(jq -c '{state, result: (.result | {outcome}), call_control}' <<<"$b"); say after: $(st "$again")"
  if [ "$(st "$r")" = 200 ] && jq -e '.state == "ended" and (.result.outcome | type == "string")' <<<"$b" >/dev/null && [ "$(st "$again")" = 409 ]; then
    pass end "hung up with a result; typing afterwards refused (409)"
  else fail end "$r / $again"; fi
}

[ -n "$CID" ] || { fail start "no test call: $START"; CHECKS=(); }
for c in "${CHECKS[@]}"; do "check_$c"; done
echo
echo "Phase 2e summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
