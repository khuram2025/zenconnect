#!/usr/bin/env bash
# ZenConnect Phase 1l: an AI voice agent answers a phone number (build plan task P0-10, ADR 0011).
# A carrier calls a DID whose IVR flow hands the call to the voice-agent service; the caller asks for an
# order (one tool call), then asks for a person (handover to a queue). Each stage's delay is logged.
#   tests/phase1l_test.sh                 all checks
#   tests/phase1l_test.sh service         selected checks (setup, the call and cleanup always run)
# Without speech or model keys this runs on the offline mocks: conv-intel's mock speech returns the lines of
# secrets/speech-mock/script.json for each caller utterance (the caller sends tone bursts, see
# tests/tools/tone_pcap.py), the AI gateway's mock model calls a tool whose name is in the caller's words,
# and the voice agent speaks with test tones. With keys the same flow runs on real speech and models, but this
# script stays on the mocks so its result does not depend on a provider. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 in
# deploy/compose/.env (dev and test appliances only).
# Setup (tenant acme, removed at the end): trunk l1-ip (ip mode, carrier 127.0.0.6:5096), DID +97145552101
# -> IVR flow "l1 ai" (answer -> ai_agent support -> hangup), ACD queue "support" (8071) when acme has none.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
SCRIPT="$COMPOSE_DIR/secrets/speech-mock/script.json"
WORK=$(mktemp -d /tmp/zen_p1l.XXXXXX); chmod 755 "$WORK"
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CAR_IP=127.0.0.6; CAR_PORT=5096
DID=+97145552101
LINE1="lookup_order A-12345"
LINE2="I want to talk to a person"

ALL=(service route conversation tool handoff latency)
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
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles "$1" -aud "$2"; }
ivr_api() {  # method path [json] -> body
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin ivr-studio)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "http://127.0.0.1:8092/api/v1/tenants/$TA/ivr$2"
}
acd_api() {  # method path [json] -> body
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor acd)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "http://127.0.0.1:8093/api/v1/tenants/$TA$2"
}
since() { zc collect "$1" "$2"; }
of_call() { jq -c --arg c "$CALL" "select(.event.data.call_id == \$c)"; }

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local old
  for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name = 'l1-ip'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  for old in $(app_tx "$TA" "SELECT id FROM ivr_flows WHERE name = 'l1 ai'"); do ivr_api DELETE "/flows/$old" >/dev/null; done

  QCREATED=
  QID=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .id' | head -1)
  if [ -z "$QID" ]; then
    QID=$(acd_api POST /queues '{"name":"support","display_name":"Support (AI handover test)","number":"8071","wrap_up_seconds":0}' | jq -r '.id // empty')
    QCREATED=$QID
  fi

  TR=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode)
        VALUES ('$TA', 'l1-ip', '$CAR_IP', $CAR_PORT, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension') RETURNING id")
  jq -n '{schema_version: "zenconnect.ivr/v1", name: "l1 ai", default_language: "en", languages: ["en"],
          start: "answer", variables: {},
          emergency: {pack: "default", numbers: ["112", "911", "999"], destination: "112"},
          nodes: [
            {id: "answer", type: "answer", next: "ai"},
            {id: "ai", type: "ai_agent", agent: "support", max_turns: 10, timeout_s: 120,
             outcomes: {resolved: "bye"}, on_error: "ai_error"},
            {id: "bye", type: "hangup", reason: "completed"},
            {id: "ai_error", type: "hangup", reason: "ai_unavailable"}]} | {name: "l1 ai", definition: .}' > "$WORK/flow.json"
  FLOW=$(ivr_api POST /flows "$(cat "$WORK/flow.json")" | jq -r '.id // empty')
  local p; p=$(ivr_api POST "/flows/$FLOW/publish" '{"version":1}')
  info "queue support: ${QID:-none}${QCREATED:+ (created)}; trunk $TR; flow $FLOW publish: $(jq -c '{version, published_version, error: (.error // .title // null)}' <<<"$p" 2>/dev/null || head -c 300 <<<"$p")"
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description)
        VALUES ('$TA', '$DID', '$TR', 'ivr', '$FLOW', 'l1 ai')" >/dev/null
  pub trunk.created "{\"trunk_id\":\"$TR\"}"; pub did.created "{\"did_id\":null,\"e164\":\"$DID\"}"
  local i; for i in $(seq 1 30); do sudo test -s "$GEN/ivr/$FLOW.json" && break; sleep 1; done
  sudo test -s "$GEN/ivr/$FLOW.json" || info "flow file not written yet"
  # The edge (Kamailio) must trust the carrier address before the call, else the INVITE is refused at once.
  # The provisioner reloads it after the gateways; a busy reload is retried and can take several seconds.
  for i in $(seq 1 30); do
    curl -s -m 3 -d '{"jsonrpc":"2.0","method":"permissions.addressDump","id":1}' http://127.0.0.1:8088/RPC 2>/dev/null | grep -q "\"$CAR_IP\"" && break
    sleep 1
  done
  [ "$i" -lt 30 ] || info "edge does not trust $CAR_IP yet"
  jq -n --arg a "$LINE1" --arg b "$LINE2" '{caller: [$a, $b]}' > "$SCRIPT"
  chmod 644 "$SCRIPT"
  sleep 2
}

teardown() {
  rm -f "$SCRIPT"
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$TR'" >/dev/null
  pub trunk.deleted "{\"trunk_id\":\"$TR\"}"
  [ -n "$FLOW" ] && ivr_api DELETE "/flows/$FLOW" >/dev/null
  [ -n "$QCREATED" ] && acd_api DELETE "/queues/$QCREATED" >/dev/null
}

# ---------------------------------------------------------------------------------------------- the call
# The carrier calls the DID and holds 32 s. The agent greets (about 6 s of test tones), the caller says line 1
# (a 1.5 s burst, then 3 s of silence), waits for the answer, says line 2, then waits in the queue and hangs up.
ai_call() {
  python3 "$TOOLS/tone_pcap.py" "$WORK/say.pcap" 1500 3000
  local x="$WORK/ai.xml"
  sed -n '1,/^  <recv response="200" rrs="true"\/>/p' "$SC/carrier_uac.xml" > "$x"
  sed -n '/^  <recv response="200" rrs="true"\/>/,/^  <\/send>/p' "$SC/carrier_uac.xml" | tail -n +2 >> "$x"
  cat >> "$x" <<X
  <pause milliseconds="7500"/>
  <nop><action><exec play_pcap_audio="$WORK/say.pcap"/></action></nop>
  <pause milliseconds="10000"/>
  <nop><action><exec play_pcap_audio="$WORK/say.pcap"/></action></nop>
  <pause milliseconds="14000"/>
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
  S_IVR=$(zc last-seq ZC_IVR); S_CALL=$(zc last-seq ZC_CALL); S_VOICE=$(zc last-seq ZC_VOICE); S_Q=$(zc last-seq ZC_QUEUE)
  T0=$(date +%s.%N)
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$x" -s "$DID" -i $CAR_IP -p $CAR_PORT -mp 27199 \
    -m 1 -timeout 70s -timeout_error -trace_msg -message_file "$WORK/ai.msg" >/dev/null 2>&1
  CALL_RC=$?
  sleep 3
  since ZC_IVR "$S_IVR" > "$WORK/ivr.jsonl"; since ZC_CALL "$S_CALL" > "$WORK/call.jsonl"
  since ZC_VOICE "$S_VOICE" > "$WORK/voice.jsonl"; since ZC_QUEUE "$S_Q" > "$WORK/queue.jsonl"
  CALL=$(jq -r 'select(.event.type == "zc.call.ai_started") | .event.data.call_id' "$WORK/call.jsonl" | tail -1)
  jq -c "select(.event.data.call_id == \"$CALL\") | .event" "$WORK/voice.jsonl" > "$WORK/v.jsonl"
  ENDED=$(jq -c 'select(.type == "zc.voice.ended") | .data' "$WORK/v.jsonl" | tail -1)
  [ -n "$ENDED" ] || ENDED={}
  info "carrier call rc=$CALL_RC; call_id ${CALL:-none}; voice events: $(jq -r '.type | sub("zc.voice."; "")' "$WORK/v.jsonl" | paste -sd, -)"
}

# ---------------------------------------------------------------------------------------------- checks
check_service() {
  local st h r
  st=$(docker inspect -f '{{.State.Health.Status}}' "$("${DC[@]}" ps -q voice-agent)" 2>/dev/null || echo missing)
  h=$(curl -s http://127.0.0.1:8101/healthz); r=$(curl -s http://127.0.0.1:8101/readyz)
  local caller; caller=$(jq -r '.keys[] | select(.kid == "voice-agent") | .kid' "$COMPOSE_DIR/secrets/service-jwks.json" 2>/dev/null)
  local mock; mock=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$("${DC[@]}" ps -q ai-gateway)" 2>/dev/null | sed -n 's/^AI_GATEWAY_ENABLE_MOCK_PROVIDER=//p')
  info "voice-agent container: $st; healthz $h; readyz $r; service-jwks.json has kid: ${caller:-none}; AI gateway mock models: ${mock:-0}"
  [ "$mock" = 1 ] || info "set AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 in deploy/compose/.env (dev/test appliance only) and recreate ai-gateway for this test"
  if [ "$st" != missing ] && [ "$(jq -r .status <<<"$r")" = ok ] && [ "$caller" = voice-agent ]; then
    pass service "voice-agent runs in the stack (ready, its key trusted by the AI gateway and conv-intel)"
  else fail service "state=$st ready=$r kid=$caller"; fi
}

check_route() {
  local ended; ended=$(jq -r 'select(.event.type == "zc.ivr.call.ended") | [.event.data.node_id, .event.data.outcome, .event.data.target] | join(" ")' "$WORK/ivr.jsonl" | tail -1)
  local so; so=$(jq -c "select(.event.type == \"zc.call.ai_started\" and .event.data.call_id == \"$CALL\") | .event.data | {agent_id, session_id}" "$WORK/call.jsonl" | tail -1)
  info "IVR ended: $ended; call.ai_started: $so"
  if [ "$ended" = "ai routed ai_agent:support" ] && [ "$(jq -r .agent_id <<<"$so")" = support ]; then
    pass route "DID $DID -> IVR flow -> ai_agent node -> voice agent 'support' took the call (media gateway stream)"
  else fail route "ivr: $ended / ai_started: $so"; fi
}

check_conversation() {
  local u; u=$(jq -r 'select(.type == "zc.voice.utterance") | "\(.data.role): \(.data.text)"' "$WORK/v.jsonl")
  info "utterances:"; while IFS= read -r l; do info "  $l"; done <<<"$u"
  local first; first=$(head -1 <<<"$u")
  if [[ "$first" == agent:* ]] && grep -qxF "caller: $LINE1" <<<"$u" && grep -qxF "caller: $LINE2" <<<"$u" \
     && grep -q '^agent: mock reply: lookup_order returned' <<<"$u"; then
    pass conversation "agent greeted first; both caller turns heard (speech -> conv-intel STT); the model answered from the tool result"
  else fail conversation "see the utterances above"; fi
}

check_tool() {
  local tc; tc=$(jq -c 'select(.type == "zc.voice.tool_called") | .data | {tool, ms, turn}' "$WORK/v.jsonl")
  local n; n=$(jq -r '.tools_called // 0' <<<"$ENDED")
  info "voice.tool_called: $(paste -sd' ' - <<<"$tc"); voice.ended tools_called: $n; denied/failed: $(jq -c 'select(.type == "zc.voice.tool_denied" or .type == "zc.voice.tool_failed") | .data' "$WORK/v.jsonl" | paste -sd' ' -)"
  if [ "$(jq -r 'select(.tool == "lookup_order") | .tool' <<<"$tc" | head -1)" = lookup_order ] && [ "$n" -ge 1 ]; then
    pass tool "one tool call: lookup_order (authorised by the AI gateway policy, run by the voice agent) in $(jq -r 'select(.tool == "lookup_order") | .ms' <<<"$tc" | head -1) ms"
  else fail tool "tool events: $tc; tools_called=$n"; fi
}

check_handoff() {
  local hr; hr=$(jq -c 'select(.type == "zc.voice.handoff_requested") | .data | {queue, target}' "$WORK/v.jsonl" | tail -1)
  local ae; ae=$(jq -c "select(.event.type == \"zc.call.ai_ended\" and .event.data.call_id == \"$CALL\") | .event.data | {reason, outcome, next}" "$WORK/call.jsonl" | tail -1)
  local q; q=$(jq -r "select(.event.data.call_id == \"$CALL\") | .event.type | sub(\"zc.queue.\"; \"\")" "$WORK/queue.jsonl" | paste -sd, -)
  info "handoff_requested: $hr; call.ai_ended: $ae; queue events for the call: ${q:-none}"
  info "voice.ended: $(jq -c '{outcome, flow_outcome, handoff_reason, handoff_queue, turns, duration_sec}' <<<"$ENDED")"
  if [ "$(jq -r .queue <<<"$hr")" = support ] && [ "$(jq -r .outcome <<<"$ENDED")" = handoff ] \
     && [ "$(jq -r .handoff_reason <<<"$ENDED")" = caller_request ] && [[ ",$q," == *,contact.enqueued,* ]]; then
    pass handoff "caller asked for a person -> handover brief -> queue 'support' (queue.contact.enqueued; the caller stayed on the line)"
  else fail handoff "handoff=$hr ended=$ENDED queue=$q"; fi
}

check_latency() {
  local t; t=$(jq -c 'select(.type == "zc.voice.turn_latency") | .data' "$WORK/v.jsonl")
  local st; st=$(jq -r 'select(.type == "zc.voice.started") | .time' "$WORK/v.jsonl" | head -1)
  local ai; ai=$(jq -r "select(.event.type == \"zc.call.ai_started\" and .event.data.call_id == \"$CALL\") | .event.time" "$WORK/call.jsonl" | tail -1)
  local iv; iv=$(jq -r 'select(.event.type == "zc.ivr.call.started") | .event.time' "$WORK/ivr.jsonl" | head -1)
  ms_between() { python3 -c "import sys,datetime as d;f=lambda s:d.datetime.fromisoformat(s.replace('Z','+00:00'));print(round((f(sys.argv[2])-f(sys.argv[1])).total_seconds()*1000))" "$1" "$2" 2>/dev/null; }
  info "IVR start -> call.ai_started: $(ms_between "$iv" "$ai") ms; call.ai_started -> voice.started: $(ms_between "$ai" "$st") ms"
  while IFS= read -r l; do [ -n "$l" ] && info "turn $(jq -r .turn <<<"$l"): caller silence until end of turn $(jq -r .endpoint_ms <<<"$l") ms, -> final text $(jq -r .stt_final_ms <<<"$l") ms, -> model's first text $(jq -r .model_first_text_ms <<<"$l") ms, -> first audio $(jq -r .tts_ms <<<"$l") ms; after end of turn $(jq -r .eot_to_first_audio_ms <<<"$l") ms"; done <<<"$t"
  "${DC[@]}" logs --since 3m voice-agent 2>&1 | grep -E "latency|tool .* done in" | tail -4 | sed 's/^/     log: /'
  if [ "$(grep -c . <<<"$t")" -ge 1 ] && [ "$(jq -c '.latency_ms | length' <<<"$ENDED")" -ge 1 ]; then
    pass latency "each stage's delay logged per turn (voice.turn_latency events, voice.ended latency_ms, service log)"
  else fail latency "turn_latency events: $(grep -c . <<<"$t")"; fi
}

setup
ai_call
for c in "${CHECKS[@]}"; do "check_$c"; done
teardown
echo
echo "== Phase 1l summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
