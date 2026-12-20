#!/usr/bin/env bash
# ZenConnect Phase 2o: durable voice sessions (build plan P2-07, ADR 0011 section 10).
# A carrier calls a DID whose IVR flow hands the call to the AI voice agent "support". While the caller talks to
# the AI, the voice runtime dies; the caller must reach a person within 3 s, and the person must still get a brief.
#   kill     voice-agent gets SIGKILL mid-call (a crash): the media socket closes, pbx-control runs the fallback
#            (call.ai_ended reason no_end_frame) and the ACD queues the caller within 3 s of the kill
#   recover  voice-agent starts again and claims the dead runtime's checkpoint (bucket zc_voice_sessions):
#            voice.handoff_requested (reason runtime_lost, recovered) and voice.ended (outcome handoff) for the
#            call, the checkpoint is gone, and the console's call detail shows the brief while the caller waits
#   freeze   voice-agent is frozen mid-call (docker pause: process hung, socket left open): the media gateway's
#            pings (0.5 s, 1.25 s timeout, 0.25 s close wait) end the stream and the caller is queued within 3 s; once thawed, the runtime
#            drops its own checkpoint (no recovered handover: it was never dead)
#   tests/phase2o_test.sh                all checks (recover needs kill first)
#   tests/phase2o_test.sh freeze         selected checks
# Setup (tenant acme, removed at the end): trunk o2-ip (ip mode, carrier 127.0.0.7:5097), DID +97145552301 -> IVR
# flow "o2 ai" (answer -> ai_agent support, on_error -> queue support), ACD queue "support" (8073) when acme has
# none. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 (no paid model calls). Signs in as the platform admin from
# secrets/web-admin-logins.txt (read by the script). Run as the stack's owner; uses sudo for SIPp.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
WA=http://127.0.0.1:8090/api/v1
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WORK=$(mktemp -d /tmp/zen_p2o.XXXXXX); chmod 755 "$WORK"

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CAR_IP=127.0.0.7; CAR_PORT=5097
DID=+97145552301
LIMIT_MS=3000

ALL=(kill recover freeze)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
app_tx() {  # tenant sql -> output of the last statement only
  "${DC[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres psql -h 127.0.0.1 -U "$APP_DB_USER" -d "$POSTGRES_DB" \
    -v ON_ERROR_STOP=1 -qtAX -c "BEGIN" -c "SET LOCAL app.tenant_id = '$1'" -c "$2" -c "COMMIT" </dev/null
}
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
pub() { zc publish "zc.$TA.pbx.$1" "$2" >/dev/null; }
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
ivr_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin ivr-studio zc-test-admin)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "http://127.0.0.1:8092/api/v1/tenants/$TA/ivr$2"
}
acd_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor acd service:zc-test)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "http://127.0.0.1:8093/api/v1/tenants/$TA$2"
}
JAR="$WORK/jar"
console() { curl -s -b "$JAR" -X "$1" -H 'X-Requested-With: zenconnect' "$WA/tenants/$TA$2"; }
ms() { date -d "$1" +%s%3N 2>/dev/null; }
wait_healthy() {  # service seconds
  local _ id
  for _ in $(seq 1 "$2"); do
    id=$("${DC[@]}" ps -q "$1")
    [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ] && return 0
    sleep 1
  done
  return 1
}
checkpoints() { zc kv-keys zc_voice_sessions "s.$TA."; }  # JSON lines {key, value}

TR=""; FLOW=""; QCREATED=""; CARRIER=""
teardown() {
  [ -n "$CARRIER" ] && { sudo kill "$CARRIER" 2>/dev/null; wait "$CARRIER" 2>/dev/null; }
  docker unpause "$("${DC[@]}" ps -q voice-agent)" >/dev/null 2>&1
  "${DC[@]}" start voice-agent >/dev/null 2>&1
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  [ -n "$TR" ] && { app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$TR'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$TR\"}"; }
  [ -n "$FLOW" ] && ivr_api DELETE "/flows/$FLOW" >/dev/null
  [ -n "$QCREATED" ] && acd_api DELETE "/queues/$QCREATED" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"
}
trap teardown EXIT

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local old
  for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name = 'o2-ip'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  for old in $(app_tx "$TA" "SELECT id FROM ivr_flows WHERE name = 'o2 ai'"); do ivr_api DELETE "/flows/$old" >/dev/null; done
  QID=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .id' | head -1)
  if [ -z "$QID" ]; then
    QID=$(acd_api POST /queues '{"name":"support","display_name":"Support (durable AI test)","number":"8073","wrap_up_seconds":0}' | jq -r '.id // empty')
    QCREATED=$QID
  fi
  TR=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode)
        VALUES ('$TA', 'o2-ip', '$CAR_IP', $CAR_PORT, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension') RETURNING id")
  jq -n '{schema_version: "zenconnect.ivr/v1", name: "o2 ai", default_language: "en", languages: ["en"],
          start: "answer", variables: {},
          emergency: {pack: "default", numbers: ["112", "911", "999"], destination: "112"},
          nodes: [
            {id: "answer", type: "answer", next: "ai"},
            {id: "ai", type: "ai_agent", agent: "support", max_turns: 20, timeout_s: 300,
             outcomes: {resolved: "bye"}, on_error: "human"},
            {id: "human", type: "route", target: {kind: "queue", queue: "support"}, timeout_s: 120, on_failure: "bye"},
            {id: "bye", type: "hangup", reason: "completed"}]} | {name: "o2 ai", definition: .}' > "$WORK/flow.json"
  FLOW=$(ivr_api POST /flows "$(cat "$WORK/flow.json")" | jq -r '.id // empty')
  ivr_api POST "/flows/$FLOW/publish" '{"version":1}' >/dev/null
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description)
        VALUES ('$TA', '$DID', '$TR', 'ivr', '$FLOW', 'o2 ai')" >/dev/null
  pub trunk.created "{\"trunk_id\":\"$TR\"}"; pub did.created "{\"did_id\":null,\"e164\":\"$DID\"}"
  local _; for _ in $(seq 1 30); do sudo test -s "$GEN/ivr/$FLOW.json" && break; sleep 1; done
  info "tenant acme=$TA queue support=${QID:-none}${QCREATED:+ (created)} trunk $TR flow $FLOW"
  # the carrier: answer, stay on 60 s (talking to the AI, then waiting for a person), hang up
  local x="$WORK/call.xml"
  sed -n '1,/^  <recv response="200" rrs="true"\/>/p' "$SC/carrier_uac.xml" > "$x"
  sed -n '/^  <recv response="200" rrs="true"\/>/,/^  <\/send>/p' "$SC/carrier_uac.xml" | tail -n +2 >> "$x"
  cat >> "$x" <<X
  <pause milliseconds="60000"/>
  <send retrans="500">
    <![CDATA[
      BYE [next_url] SIP/2.0
      Via: SIP/2.0/[transport] [local_ip]:[local_port];branch=[branch]
      [routes]
      From: <sip:+441632960100@carrier.test>;tag=[pid]Carrier[call_number]
      [last_To:]
      Call-ID: [call_id]
      CSeq: 2 BYE
      Max-Forwards: 70
      Content-Length: 0

    ]]>
  </send>
  <recv response="200"/>
  <nop next="end"/>
X
  sed -n '/^  <label id="fail"\/>/,$p' "$SC/carrier_uac.xml" >> "$x"
  # console sign-in (call detail with the brief)
  local pw code
  pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
  code=$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}' |
    curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' --data-binary @- "$WA/auth/login")
  unset pw
  [ "$code" = 200 ] || info "platform admin sign-in failed ($code): the console part of recover will fail"
  console GET /live/snapshot >/dev/null
  wait_healthy voice-agent 60 || info "voice-agent not healthy before the test"
}

# ------------------------------------------------------------------------------------- one call, one failure
# call_and <name> <kill|pause>: places the call, waits for the AI session and its checkpoint, then breaks the
# runtime. Sets CALL SID T_BREAK (ms) T_ENQ (ms or empty) AI_ENDED (reason next) S_VOICE (ZC_VOICE seq before)
call_and() {
  local n=$1 how=$2 s_call s_q cp
  s_call=$(zc last-seq ZC_CALL); s_q=$(zc last-seq ZC_QUEUE); S_VOICE=$(zc last-seq ZC_VOICE)
  sudo timeout 100 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$WORK/call.xml" -s "$DID" -i $CAR_IP -p $CAR_PORT -mp 27299 \
    -m 1 -timeout 90s -timeout_error -trace_msg -message_file "$WORK/$n.msg" >/dev/null 2>&1 &
  CARRIER=$!
  CALL=""; SID=""; T_BREAK=""; T_ENQ=""; AI_ENDED=""
  for _ in $(seq 1 40); do
    CALL=$(zc collect ZC_CALL "$s_call" | jq -r 'select(.event.type == "zc.call.ai_started") | .event.data.call_id' | head -1)
    [ -n "$CALL" ] && break; sleep 0.5
  done
  [ -n "$CALL" ] || { info "no AI session started"; return 1; }
  for _ in $(seq 1 20); do
    cp=$(checkpoints | jq -c --arg c "$CALL" 'select(.value.call_id == $c)' | head -1)
    [ -n "$cp" ] && break; sleep 0.5
  done
  SID=$(jq -r '.value.session_id // empty' <<<"$cp")
  info "call $CALL: AI session ${SID:-?}; checkpoint $(jq -c '.value | {agent_id, turns, instance, updated_at}' <<<"$cp" 2>/dev/null)"
  sleep 2  # the caller is talking to the AI
  T_BREAK=$(date +%s%3N)
  if [ "$how" = kill ]; then "${DC[@]}" kill -s SIGKILL voice-agent >/dev/null 2>&1
  else docker pause "$("${DC[@]}" ps -q voice-agent)" >/dev/null; fi
  for _ in $(seq 1 30); do
    T_ENQ=$(zc collect ZC_QUEUE "$s_q" | jq -r --arg c "$CALL" 'select(.event.type == "zc.queue.contact.enqueued" and .event.data.call_id == $c) | .event.time' | head -1)
    [ -n "$T_ENQ" ] && break; sleep 0.5
  done
  [ -n "$T_ENQ" ] && T_ENQ=$(ms "$T_ENQ")
  AI_ENDED=$(zc collect ZC_CALL "$s_call" | jq -r --arg c "$CALL" 'select(.event.type == "zc.call.ai_ended" and .event.data.call_id == $c) | "\(.event.data.reason) \(.event.data.next)"' | tail -1)
  info "$how at $(date -d "@${T_BREAK:0:10}" +%T).${T_BREAK:10}; queued ${T_ENQ:+$((T_ENQ - T_BREAK)) ms after}; call.ai_ended: ${AI_ENDED:-none}"
  return 0
}

check_kill() {
  if ! call_and kill kill; then fail kill "no AI session to break"; return; fi
  local d=$(( ${T_ENQ:-999999999999999} - T_BREAK ))
  if [ -n "$T_ENQ" ] && [ $d -le $LIMIT_MS ] && [[ "$AI_ENDED" == "no_end_frame "* ]]; then
    pass kill "voice runtime killed mid-call: fallback (call.ai_ended no_end_frame -> ${AI_ENDED#* }), caller queued for a person in $d ms"
  else fail kill "queued after ${d} ms (limit $LIMIT_MS), ai_ended=${AI_ENDED:-none}"; fi
}

check_recover() {
  [ -n "${CALL:-}" ] && [ -n "${SID:-}" ] || { fail recover "needs the kill check first"; return; }
  local t0 ho en left detail b
  t0=$(date +%s)
  "${DC[@]}" start voice-agent >/dev/null 2>&1
  wait_healthy voice-agent 90 || info "voice-agent not healthy after 90 s"
  info "voice-agent back after $(( $(date +%s) - t0 )) s"
  for _ in $(seq 1 30); do
    ho=$(zc collect ZC_VOICE "$S_VOICE" | jq -c --arg s "$SID" 'select(.event.type == "zc.voice.handoff_requested" and .event.data.session_id == $s and .event.data.recovered == true) | .event.data' | head -1)
    [ -n "$ho" ] && break; sleep 0.5
  done
  en=$(zc collect ZC_VOICE "$S_VOICE" | jq -c --arg s "$SID" 'select(.event.type == "zc.voice.ended" and .event.data.session_id == $s) | .event.data' | tail -1)
  left=$(checkpoints | jq -c --arg s "$SID" 'select(.value.session_id == $s)' | head -1)
  sleep 1
  detail=$(console GET "/live/calls/$CALL"); b=$(jq -c '.brief // empty' <<<"$detail" 2>/dev/null)
  info "recovered handover: $(jq -c '{reason, recovered, call_id, agent, turns, brief}' <<<"$ho" 2>/dev/null | head -c 400)"
  info "voice.ended: $(jq -c '{outcome, handoff_reason, recovered, turns}' <<<"$en" 2>/dev/null); checkpoint left: ${left:-none}"
  info "console call: $(jq -c '.call | {state, queue, ai_handoff_at}' <<<"$detail" 2>/dev/null); brief reason $(jq -r '.reason // "-"' <<<"$b" 2>/dev/null)"
  local bad=()
  jq -e --arg c "$CALL" '.reason == "runtime_lost" and .call_id == $c and (.brief | length > 0) and (.summary | length > 0)' <<<"$ho" >/dev/null 2>&1 || bad+=("no recovered handoff_requested")
  jq -e '.outcome == "handoff" and .handoff_reason == "runtime_lost" and .recovered == true' <<<"$en" >/dev/null 2>&1 || bad+=("voice.ended $en")
  [ -z "$left" ] || bad+=("checkpoint still in the bucket")
  jq -e '.reason == "runtime_lost"' <<<"$b" >/dev/null 2>&1 || bad+=("console has no brief for the call")
  if [ ${#bad[@]} -eq 0 ]; then pass recover "restarted runtime claimed the dead one's session: brief (runtime_lost) on the bus and in the console's call detail, voice.ended outcome handoff, checkpoint removed"
  else fail recover "${bad[*]}"; fi
  [ -n "$CARRIER" ] && { sudo kill "$CARRIER" 2>/dev/null; wait "$CARRIER" 2>/dev/null; CARRIER=""; }
  sleep 2
}

check_freeze() {
  wait_healthy voice-agent 90 || { fail freeze "voice-agent not healthy"; return; }
  sleep 4  # the recovered sweep (if any) is done; the bucket is quiet
  if ! call_and freeze pause; then fail freeze "no AI session to break"; docker unpause "$("${DC[@]}" ps -q voice-agent)" >/dev/null 2>&1; return; fi
  local d=$(( ${T_ENQ:-999999999999999} - T_BREAK )) left recovered
  docker unpause "$("${DC[@]}" ps -q voice-agent)" >/dev/null 2>&1
  for _ in $(seq 1 30); do
    left=$(checkpoints | jq -c --arg s "$SID" 'select(.value.session_id == $s)' | head -1)
    [ -z "$left" ] && break; sleep 0.5
  done
  recovered=$(zc collect ZC_VOICE "$S_VOICE" | jq -c --arg s "$SID" 'select(.event.type == "zc.voice.handoff_requested" and .event.data.session_id == $s and .event.data.recovered == true)' | grep -c . || true)
  info "after thawing: checkpoint left ${left:-none}; recovered handovers for the session: $recovered"
  [ -n "$CARRIER" ] && { sudo kill "$CARRIER" 2>/dev/null; wait "$CARRIER" 2>/dev/null; CARRIER=""; }
  if [ -n "$T_ENQ" ] && [ $d -le $LIMIT_MS ] && [[ "$AI_ENDED" == "no_end_frame "* ]] && [ -z "$left" ] && [ "$recovered" = 0 ]; then
    pass freeze "voice runtime frozen mid-call: pings ended the stream, caller queued for a person in $d ms; thawed runtime dropped its checkpoint"
  else fail freeze "queued after ${d} ms (limit $LIMIT_MS), ai_ended=${AI_ENDED:-none}, checkpoint left=${left:+yes}, recovered=$recovered"; fi
}

echo "ZenConnect Phase 2o tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
"${DC[@]}" start voice-agent >/dev/null 2>&1
wait_healthy voice-agent 90 && pass restore "voice-agent running and healthy" || fail restore "voice-agent not healthy"
echo
echo "===== PHASE 2o SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
