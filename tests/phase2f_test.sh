#!/usr/bin/env bash
# ZenConnect Phase 2f: AI handover with a brief (build plan P2-06, ADR 0011 section 5).
# A verified caller talks to the AI agent "support" (real AI gateway with the mock model and the shipped policy,
# real integrations; the phone line is simulated inside the voice-agent container, tests/tools/va_handover_call.py),
# runs a read action, says no to a ticket, then asks for a person. The brief goes over the real bus; the test then
# enqueues the call with the real ACD using the parameters the agent asked for (pbx-control does this for a real
# call), and reads what the console shows:
#   brief     voice.handoff_requested carries who/what/mood/identity, what the AI did with each outcome
#             (done, caller said no), the agent's name and the time of the handover; no tool arguments
#   enqueue   the agent asked for queue "support" with its language; the ACD queued the call
#   console   web-admin's call detail has the brief (verified, no other identity facts), the call is marked
#             as handed over by the AI, and the live stream carried only the call id, never the brief
#   wait      waiting time counts from the handover: the ACD's enqueued_at and the console's queued_at are at
#             or after handed_over_at, not the conversation's start
#   tests/phase2f_test.sh        all checks
# Tenant acme. A queue "support" is created when acme has none and removed at the end; the synthetic call is
# ended at the end (call.ended), which takes it out of the queue. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1.
# Run as the stack's owner. Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WA=http://127.0.0.1:8090/api/v1
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WORK=$(mktemp -d /tmp/zen_p2f.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
PHONE=+97145552266

ALL=(brief enqueue console wait)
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
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
acd_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor acd service:zc-test)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "http://127.0.0.1:8093/api/v1/tenants/$TA$2"
}
JAR="$WORK/jar"
console() {  # method path -> body on stdout
  curl -s -b "$JAR" -X "$1" -H 'X-Requested-With: zenconnect' "$WA/tenants/$TA$2"
}

QCREATED=""; CALL=""; STREAM_PID=""
cleanup() {
  [ -n "$STREAM_PID" ] && kill "$STREAM_PID" 2>/dev/null
  if [ -n "$CALL" ]; then
    zc publish "zc.$TA.call.ended" "{\"call_id\":\"$CALL\",\"ended_at\":\"$(date -u +%FT%T.%3NZ)\",\"hangup_cause\":\"NORMAL_CLEARING\",\"duration_sec\":0,\"billsec\":0}" >/dev/null 2>&1
  fi
  [ -n "$QCREATED" ] && { sleep 1; acd_api DELETE "/queues/$QCREATED" >/dev/null; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

# ---- setup: sign in, a support queue, the live stream ----
pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
code=$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}' |
  curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' --data-binary @- "$WA/auth/login")
unset pw
[ "$code" = 200 ] || { echo "platform admin sign-in failed ($code)"; exit 1; }
QID=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .id' | head -1)
if [ -z "$QID" ]; then
  QID=$(acd_api POST /queues '{"name":"support","display_name":"Support (handover test)","number":"8072","wrap_up_seconds":0}' | jq -r '.id // empty')
  QCREATED=$QID
fi
info "tenant acme=$TA queue support=${QID:-none}${QCREATED:+ (created)}"
console GET /live/snapshot >/dev/null   # warms the live view for acme
curl -sN -b "$JAR" -H 'X-Requested-With: zenconnect' "$WA/tenants/$TA/live/stream" > "$WORK/stream.txt" 2>/dev/null &
STREAM_PID=$!
sleep 1

# ---- the conversation ----
T_START=$(date -u +%FT%T.%3NZ)
"${DC[@]}" exec -T voice-agent python - "$TA" "$PHONE" < "$TOOLS/va_handover_call.py" > "$WORK/conv.json" 2> "$WORK/conv.err"
RC=$?
info "conversation rc=$RC (started $T_START)"
jq -r '.steps[]? | "     " + .' "$WORK/conv.json" 2>/dev/null
[ $RC -eq 0 ] || sed 's/^/     err: /' "$WORK/conv.err" | tail -15
CALL=$(jq -r '.call_id // empty' "$WORK/conv.json")
BRIEF=$(jq -c '.brief' "$WORK/conv.json" 2>/dev/null)
HANDED=$(jq -r '.brief.handed_over_at // empty' "$WORK/conv.json" 2>/dev/null)

# ---- the ACD queues the call as pbx-control would on the agent's transfer ----
ENQ=$(jq -c '.transfers[-1].enqueue // {}' "$WORK/conv.json" 2>/dev/null)
REQ=$(jq -c --arg c "$CALL" --arg p "$PHONE" '. + {call_id: $c, channel: "voice", caller_number: $p}' <<<"$ENQ")
ACD_REPLY=$(zc request "zc.$TA.queue.cmd.enqueue" "$REQ")
info "enqueue request: $REQ"
info "ACD reply: $ACD_REPLY"
sleep 2
WB=$(acd_api GET /wallboard)
CONTACT=$(jq -c --arg c "$CALL" '[.contacts[]? | select(.call_id == $c)] | first' <<<"$WB")
DETAIL=$(console GET "/live/calls/$CALL")
SNAP=$(console GET /live/snapshot)
sleep 1
kill "$STREAM_PID" 2>/dev/null; STREAM_PID=""

check_brief() {
  local bad=()
  info "brief: $(jq -c '{brief, summary, sentiment, intent, reason, identity, actions, agent, turns, handed_over_at}' <<<"$BRIEF" 2>/dev/null | head -c 900)"
  jq -e '.reason == "caller_request" and (.brief | length > 0) and (.summary | test("Before that the caller said: .*create_ticket"))
         and (.sentiment | IN("negative", "neutral", "positive")) and .language == "en"' <<<"$BRIEF" >/dev/null || bad+=("brief fields")
  jq -e '.identity.verified == true and .identity.method == "one-time code"' <<<"$BRIEF" >/dev/null || bad+=("identity")
  jq -e '(.actions | map(.tool + "=" + .outcome)) as $a | ($a | index("crm_lookup_contact=done")) != null
         and ($a | index("create_ticket=caller said no")) != null' <<<"$BRIEF" >/dev/null || bad+=("actions $(jq -c .actions <<<"$BRIEF")")
  jq -e '[.actions[] | keys[]] | unique == ["label", "outcome", "tool"]' <<<"$BRIEF" >/dev/null || bad+=("actions carry more than names")
  jq -e '.agent.id == "support" and (.agent.name | length > 0) and .turns >= 2 and (.handed_over_at | length > 0)' <<<"$BRIEF" >/dev/null || bad+=("agent/turns/time")
  if [ ${#bad[@]} -eq 0 ]; then pass brief "handover brief: who (verified by one-time code), what was asked, mood, what the AI did (lookup done, ticket: caller said no), agent and time"
  else fail brief "${bad[*]}"; fi
}

check_enqueue() {
  local bad=()
  info "agent's enqueue: $ENQ; ACD contact: $CONTACT"
  jq -e '.queue_name == "support" and .language == "en"' <<<"$ENQ" >/dev/null || bad+=("enqueue params $ENQ")
  jq -e '.ok == true and (.contact_id | length > 0)' <<<"$ACD_REPLY" >/dev/null || bad+=("ACD reply $ACD_REPLY")
  jq -e '.status == "waiting"' <<<"$CONTACT" >/dev/null || bad+=("not waiting in the ACD: $CONTACT")
  if [ ${#bad[@]} -eq 0 ]; then pass enqueue "the agent asked for queue support (English); the ACD queued the call"
  else fail enqueue "${bad[*]}"; fi
}

check_console() {
  local bad=() b
  b=$(jq -c '.brief' <<<"$DETAIL" 2>/dev/null)
  info "console call: $(jq -c '.call | {state, queue, ai_handoff_at, queued_at, started_at}' <<<"$DETAIL" 2>/dev/null)"
  info "console brief: $(head -c 400 <<<"$b")"
  jq -e '.call.state == "queued" and (.call.ai_handoff_at | type == "number")' <<<"$DETAIL" >/dev/null || bad+=("call $(jq -c .call <<<"$DETAIL" | head -c 300)")
  jq -e '.identity == {verified: true, otp_verified: true, method: "one-time code"} and .reason == "caller_request"
         and (.summary | length > 0) and (.actions | length >= 2)' <<<"$b" >/dev/null || bad+=("brief in call detail")
  # Everyone's live view: the snapshot marks the call but has no brief; the stream carried only the call id.
  local s; s=$(jq -c --arg c "$CALL" '.calls[] | select(.call_uuid == $c)' <<<"$SNAP")
  jq -e '.ai_handoff_at != null and (has("brief") | not)' <<<"$s" >/dev/null || bad+=("snapshot $s")
  local line; line=$(grep -F '"zc.voice.handoff_requested"' "$WORK/stream.txt" | grep -F "$CALL" | head -1 | sed 's/^data: //')
  info "stream event: $(head -c 300 <<<"$line")"
  jq -e '.data | keys == ["call_id", "handed_over_at", "session_id"]' <<<"$line" >/dev/null || bad+=("stream event")
  local summary; summary=$(jq -r '.summary' <<<"$BRIEF" | head -c 40)
  [ -n "$summary" ] && grep -qF "$summary" "$WORK/stream.txt" && bad+=("the stream carried the summary")
  if [ ${#bad[@]} -eq 0 ]; then pass console "call detail has the brief (only verified/how of identity); snapshot and stream say only that the call has one"
  else fail console "${bad[*]}"; fi
}

check_wait() {
  local enq qd hd bad=()
  enq=$(jq -r '.enqueued_at // empty' <<<"$CONTACT")
  qd=$(jq -r '.call.queued_at // empty' <<<"$DETAIL"); hd=$(jq -r '.call.ai_handoff_at // empty' <<<"$DETAIL")
  info "conversation start $T_START; handed over $HANDED; ACD enqueued_at $enq; console queued_at $qd ai_handoff_at $hd"
  local e_ms h_ms s_ms
  e_ms=$(date -d "$enq" +%s%3N 2>/dev/null); h_ms=$(date -d "$HANDED" +%s%3N 2>/dev/null); s_ms=$(date -d "$T_START" +%s%3N)
  [ -n "$e_ms" ] && [ -n "$h_ms" ] && [ "$e_ms" -ge "$h_ms" ] || bad+=("ACD enqueued_at before the handover")
  [ -n "$h_ms" ] && [ "$h_ms" -gt $((s_ms + 2000)) ] || bad+=("handover not after the conversation")
  [ -n "$qd" ] && [ -n "$hd" ] && [ "$qd" -ge "$hd" ] || bad+=("console queued_at before the handover")
  if [ ${#bad[@]} -eq 0 ]; then pass wait "waiting time counts from the handover: enqueued $(( (e_ms - h_ms) )) ms after it, $(( (h_ms - s_ms) / 1000 )) s of AI conversation not counted"
  else fail wait "${bad[*]}"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2f summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
