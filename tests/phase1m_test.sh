#!/usr/bin/env bash
# ZenConnect Phase 1m: AI actions through the whole path (build plan task P0-07, ADR 0023).
# An AI agent conversation runs a read action (crm_lookup_contact) and a write action (create_ticket):
# the AI gateway's policy decides, the caller confirms the write, the gateway signs a single-use grant for
# the exact arguments, integrations checks it, runs the action on a webhook helpdesk and writes audit_log.
# Then integrations is tried directly with no grant and a grant for other arguments (refused), and the same
# grant twice (the second answer is the first run's result, nothing runs again: P3-02 run log).
#   tests/phase1m_test.sh                 all checks
#   tests/phase1m_test.sh read write      selected checks (setup, the conversation and cleanup always run)
# Offline mocks, like phase1l: the gateway's mock model calls a tool whose name is in the caller's words, and
# the phone line is simulated inside the voice-agent container (tests/tools/va_action_call.py), because
# phase1l already covers the phone path. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 in deploy/compose/.env.
# Setup (tenant acme, removed at the end): a throwaway helpdesk receiver container on the compose network and
# a webhook connection "p1m helpdesk" whose ticket_url points at it.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WORK=$(mktemp -d /tmp/zen_p1m.XXXXXX)
DESK=zc-p1m-desk
trap 'docker rm -f "$DESK" >/dev/null 2>&1; [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
A=acme.local
PHONE=+97145551234

ALL=(service read write decisions refusals audit)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")

DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
int_api() {  # method path token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$INT$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
authorize() {  # tool args_json -> the AI gateway's tool_authorizations reply (caller confirmed)
  curl -s -X POST -H "Authorization: Bearer $(tok agent ai-gateway service:zc-test)" -H 'Content-Type: application/json' \
    --data-binary "{\"conversation_id\":\"p1m-direct-$$\",\"tool_call\":{\"id\":\"d$RANDOM\",\"name\":\"$1\",\"arguments\":$2},\"context\":{\"caller_confirmed\":true}}" \
    "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/tool_authorizations"
}
desk_got() { docker exec "$DESK" python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8080/got').read().decode())"; }

# ---------------------------------------------------------------------------------------------- setup
# The helpdesk: answers each signed ticket.create with {id, url} and keeps what it got (GET /got).
# Ticket numbers count /tickets posts only, so the 30 s health-check ping cannot shift them.
SINK='
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
got = []
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        b = "\n".join(json.dumps(g) for g in got).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        got.append({"path": self.path, "id": self.headers.get("Webhook-Id"),
                    "signed": (self.headers.get("Webhook-Signature") or "").startswith("v1,"), "event": body})
        # Number tickets only: the integrations health check also posts signed pings to /events.
        n = 1000 + sum(1 for g in got if g["path"] == "/tickets")
        out = json.dumps({"id": "T-%d" % n, "url": "https://helpdesk.example/t/%d" % n})
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(out.encode())
HTTPServer(("0.0.0.0", 8080), H).serve_forever()
'
setup() {
  local net; net=$(docker inspect zenconnect-integrations-1 -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')
  docker rm -f "$DESK" >/dev/null 2>&1
  docker run -d --rm --name "$DESK" --network "$net" --entrypoint python zenconnect/voice-agent:dev -c "$SINK" >/dev/null
  ADMIN=$(tok tenant_admin integrations zc-test-admin)
  local old
  for old in $(int_api GET "/connections?limit=200" "$ADMIN" | cut -d' ' -f2- | jq -r '.items[]? | select(.name == "p1m helpdesk") | .id'); do
    int_api DELETE "/connections/$old" "$ADMIN" >/dev/null
  done
  local secret="whsec_$(head -c 32 /dev/urandom | base64 | tr -d '\n')" r
  r=$(int_api POST /connections "$ADMIN" "{\"connector\":\"webhook\",\"name\":\"p1m helpdesk\",\"config\":{\"url\":\"http://$DESK:8080/events\",\"live_events\":false,\"log_calls\":false,\"ticket_url\":\"http://$DESK:8080/tickets\"},\"secrets\":{\"signing_secret\":\"$secret\"}}")
  CONN=$(cut -d' ' -f2- <<<"$r" | jq -r '.id // empty')
  for _ in $(seq 20); do desk_got >/dev/null 2>&1 && break; sleep 0.5; done
  info "tenant acme=$TA, helpdesk $DESK on $net, connection ${CONN:-FAILED: $r}"
}
cleanup() {
  [ -n "${CONN:-}" ] && int_api DELETE "/connections/$CONN" "$ADMIN" >/dev/null
  docker rm -f "$DESK" >/dev/null 2>&1
}

# ---------------------------------------------------------------------------------- the conversation
conversation() {
  S_AI=$(zc last-seq ZC_AI); S_INT=$(zc last-seq ZC_INTEGRATION)
  AUDIT0=$(admin_sql "SELECT coalesce(max(id), 0) FROM audit_log")
  "${DC[@]}" exec -T voice-agent python - "$TA" "$PHONE" < "$TOOLS/va_action_call.py" > "$WORK/conv.json" 2> "$WORK/conv.err"
  CONV_RC=$?
  CALL=$(jq -r '.call_id // empty' "$WORK/conv.json" 2>/dev/null)
  info "conversation rc=$CONV_RC call_id=${CALL:-none}"
  jq -r '.steps[]? | "     step: " + .' "$WORK/conv.json" 2>/dev/null
  jq -r '.transcript[]? | "     said: " + .' "$WORK/conv.json" 2>/dev/null
  [ $CONV_RC -eq 0 ] || sed 's/^/     err: /' "$WORK/conv.err" | tail -15
}
result_of() { jq -c --arg n "$1" '[.tool_results[]? | select(.name == $n) | .content] | last' "$WORK/conv.json"; }
audit_rows() {  # since the conversation started, as JSON lines
  admin_sql "SELECT json_build_object('id', id, 'action', action, 'target', target, 'detail', detail) FROM audit_log
             WHERE id > $AUDIT0 AND tenant_id = '$TA' AND target LIKE 'action/%' ORDER BY id"
}

# ------------------------------------------------------------------------------------------- checks
check_service() {
  local bad=() cat gw it
  gw=$("${DC[@]}" logs ai-gateway 2>&1 | grep -c '"action grants on"')
  it=$("${DC[@]}" logs integrations 2>&1 | grep -c '"action grants checked"')
  cat=$(int_api GET /tools "$(tok agent integrations zc-test-agent)" | cut -d' ' -f2- |
        jq -c '[.items[] | {name, kind, risk, default_effect}]')
  info "catalogue: $cat"
  [ "$gw" -ge 1 ] || bad+=("ai-gateway did not load its grant key")
  [ "$it" -ge 1 ] || bad+=("integrations did not load the grant key")
  jq -e 'any(.name == "create_ticket" and .kind == "write" and .risk == "medium") and
         any(.name == "crm_lookup_contact" and .kind == "read")' <<<"$cat" >/dev/null || bad+=("catalogue: $cat")
  [ -n "${CONN:-}" ] || bad+=("webhook helpdesk connection not created")
  if [ ${#bad[@]} -eq 0 ]; then pass service "AI gateway signs grants, integrations checks them; catalogue declares create_ticket write/medium and crm_lookup_contact read"
  else fail service "${bad[*]}"; fi
}

check_read() {
  local r ev; r=$(result_of crm_lookup_contact)
  ev=$(jq -c '[.events[] | select(.data.tool == "crm_lookup_contact")]' "$WORK/conv.json" 2>/dev/null)
  info "crm_lookup_contact result: $r; events: $ev"
  if jq -e --arg p "$PHONE" '.phone == $p and (.matches | type == "array")' <<<"$r" >/dev/null &&
     jq -e 'any(.type == "zc.voice.tool_called")' <<<"$ev" >/dev/null; then
    pass read "the agent ran crm_lookup_contact through the gateway's policy and integrations ($(jq -r '.[] | select(.type == "zc.voice.tool_called") | .data.ms' <<<"$ev") ms)"
  else fail read "no crm_lookup_contact result (rc=$CONV_RC)"; fi
}

check_write() {
  local r got n
  r=$(result_of create_ticket)
  got=$(desk_got | jq -sc '[.[] | select(.path == "/tickets")]')
  n=$(jq 'length' <<<"$got")
  info "create_ticket result: $r; helpdesk got $n ticket event(s): $(jq -c '[.[] | {id, signed, type: .event.type, data: .event.data}]' <<<"$got")"
  local bad=()
  jq -e '.confirm_asked == true' "$WORK/conv.json" >/dev/null || bad+=("the agent did not ask the caller to confirm")
  jq -e '.ticket_id == "T-1001" and .created == true' <<<"$r" >/dev/null || bad+=("result $r")
  [ "$n" = 1 ] || bad+=("helpdesk got $n ticket events, want 1")
  jq -e --arg c "$CALL" '.[0].signed and .[0].event.type == "zc.integration.ticket.create" and .[0].event.data.subject == "printer"
         and .[0].event.data.conversation_id == $c and (.[0].id | startswith("ticket-"))' <<<"$got" >/dev/null || bad+=("ticket event not as expected")
  if [ ${#bad[@]} -eq 0 ]; then pass write "caller asked to confirm, pressed 1; one signed ticket.create reached the helpdesk; the agent got ticket T-1001"
  else fail write "${bad[*]}"; fi
}

check_decisions() {
  zc collect ZC_AI "$S_AI" > "$WORK/ai.jsonl"
  local d; d=$(jq -c --arg c "$CALL" 'select(.event.type == "zc.ai.tool_call.decided" and .event.data.conversation_id == $c)
                | .event.data | {tool, source, decision: .decision.decision, required: .decision.required_effect}' "$WORK/ai.jsonl" | jq -sc .)
  info "decisions for the call: $d"
  local bad=()
  jq -e 'any(.tool == "crm_lookup_contact" and .source == "authorization" and .decision == "allow")' <<<"$d" >/dev/null || bad+=("no allow for the read")
  jq -e 'any(.tool == "create_ticket" and .decision == "needs_confirmation") and
         any(.tool == "create_ticket" and .source == "authorization" and .decision == "allow" and .required == "confirm")' <<<"$d" >/dev/null || bad+=("write not confirm-then-allow")
  grep -q 'zc-action-grant' "$WORK/ai.jsonl" && bad+=("a grant leaked into ZC_AI events")
  if [ ${#bad[@]} -eq 0 ]; then pass decisions "ZC_AI tool_call.decided: read allowed; write needs_confirmation, then allow (confirm) after the caller agreed; no grant in any event"
  else fail decisions "${bad[*]}"; fi
}

check_refusals() {
  local rt bad=() g g2 r1 r2 r3 r4 args='{"subject":"printer jam"}'
  rt=$(tok agent integrations service:zc-test)
  r1=$(int_api POST /tools/create_ticket/invoke "$rt" "{\"arguments\":$args}")
  g=$(authorize create_ticket "$args" | jq -r '.grant // empty')
  r2=$(int_api POST /tools/create_ticket/invoke "$rt" "{\"arguments\":{\"subject\":\"refund everyone\"},\"grant\":\"$g\"}")
  r3=$(int_api POST /tools/create_ticket/invoke "$rt" "{\"arguments\":$args,\"grant\":\"$g\"}")
  r4=$(int_api POST /tools/create_ticket/invoke "$rt" "{\"arguments\":$args,\"grant\":\"$g\"}")
  g2=$(tok agent integrations service:zc-test)  # a bearer token is not a grant
  local r5; r5=$(int_api POST /tools/create_ticket/invoke "$rt" "{\"arguments\":$args,\"grant\":\"$g2\"}")
  info "no grant: ${r1:0:120}"; info "other args: ${r2:0:120}"; info "good: ${r3:0:120}"; info "replay: ${r4:0:120}"; info "bearer as grant: ${r5:0:120}"
  [ -n "$g" ] || bad+=("gateway gave no grant for a confirmed create_ticket")
  [[ "$r1" == "403 "*grant_required* ]] || bad+=("no grant: ${r1:0:60}")
  [[ "$r2" == "403 "*grant_invalid* ]] || bad+=("other args: ${r2:0:60}")
  [[ "$r3" == "200 "*T-1002* ]] || bad+=("good grant: ${r3:0:80}")
  [[ "$r4" == "200 "*T-1002* && "$r4" == *'"replayed":true'* ]] || bad+=("replay: ${r4:0:80}")
  [[ "$r5" == "403 "*grant_invalid* ]] || bad+=("bearer as grant: ${r5:0:60}")
  local n; n=$(desk_got | jq -s '[.[] | select(.path == "/tickets")] | length')
  [ "$n" = 2 ] || bad+=("helpdesk has $n tickets, want 2")
  if [ ${#bad[@]} -eq 0 ]; then pass refusals "integrations refuses a write with no grant (403), a grant for other arguments (403) and a bearer token as grant (403); the valid grant ran once (T-1002) and sent again got the same ticket back, replayed"
  else fail refusals "${bad[*]}"; fi
}

check_audit() {
  audit_rows > "$WORK/audit.jsonl"
  local s; s=$(jq -sc '[.[] | {action, tool: .detail.tool, outcome: .detail.outcome, grant: (.detail.grant_id != null),
              confirmed: .detail.caller_confirmed, src: .detail.source, err: .detail.error, ticket: .detail.ticket_id}]' "$WORK/audit.jsonl")
  info "audit_log: $s"
  local bad=()
  jq -e --arg c "$CALL" 'any(.action == "ai.action.executed" and .detail.tool == "crm_lookup_contact" and .detail.grant_id != null
         and .detail.conversation_id == $c and .detail.source == "service:voice-agent")' -s "$WORK/audit.jsonl" >/dev/null || bad+=("no executed read row for the call")
  jq -e --arg c "$CALL" 'any(.action == "ai.action.executed" and .detail.tool == "create_ticket" and .detail.ticket_id == "T-1001"
         and .detail.caller_confirmed == true and .detail.effect == "confirm" and .detail.conversation_id == $c
         and (.detail.args_sha256 | length) == 64)' -s "$WORK/audit.jsonl" >/dev/null || bad+=("no executed write row for the call")
  [ "$(jq -s '[.[] | select(.action == "ai.action.executed" and .detail.tool == "create_ticket")] | length' "$WORK/audit.jsonl")" = 2 ] || bad+=("executed create_ticket rows != 2")
  [ "$(jq -s '[.[] | select(.action == "ai.action.refused")] | length' "$WORK/audit.jsonl")" = 3 ] || bad+=("refused rows != 3")
  [ "$(jq -s '[.[] | select(.action == "ai.action.replayed" and .detail.tool == "create_ticket")] | length' "$WORK/audit.jsonl")" = 1 ] || bad+=("replayed rows != 1")
  grep -q '"arguments"' "$WORK/audit.jsonl" && bad+=("arguments stored in audit_log")
  grep -qi 'printer' "$WORK/audit.jsonl" && bad+=("argument text stored in audit_log")
  zc collect ZC_INTEGRATION "$S_INT" > "$WORK/int.jsonl"
  local ev; ev=$(jq -r 'select(.event.type | startswith("zc.integration.action.")) | .event.type' "$WORK/int.jsonl" | sort | uniq -c | tr '\n' ' ')
  info "integration events: $ev"
  [[ "$ev" == *"zc.integration.action.executed"* && "$ev" == *"zc.integration.action.refused"* ]] || bad+=("no integration.action events")
  if [ ${#bad[@]} -eq 0 ]; then pass audit "audit_log has one row per attempt (3 executed, 3 refused, 1 replayed) with grant id, who confirmed and the args hash, no arguments; same on zc.<tid>.integration.action.*"
  else fail audit "${bad[*]}"; fi
}

echo "ZenConnect Phase 1m tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
conversation
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
cleanup
echo
echo "===== PHASE 1m SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
