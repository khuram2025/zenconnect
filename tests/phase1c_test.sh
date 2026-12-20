#!/usr/bin/env bash
# ZenConnect Phase 1c: media gateway (AI voice agent / copilot streams), PCI pause, recordings,
# ai_agent routing, play / dial / auto_answer (ADR 0004, ADR 0008 draft).
#   tests/phase1c_test.sh                 all checks
#   tests/phase1c_test.sh listen bidi     selected checks
# Measurements come from tests/tools/media_spike.py (one asyncio program: WS runtime + SIP/RTP callers).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
VENV="$ROOT/tests/.venv"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
SC="$ROOT/tests/sipp"
WORK=$(mktemp -d /tmp/zen_p1c.XXXXXX); chmod 700 "$WORK"
trap 'sudo rm -rf "$WORK"; jobs -p | xargs -r kill 2>/dev/null' EXIT
set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP

ALL=(gateway listen bidi latency load pci recording ai play_dial auto_answer)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

"$VENV/bin/python" -c "import nats, websockets" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 websockets==15.0.1 >/dev/null
TA=$("${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
# call.cmd.dial to an outside number is refused (no_route) for a tenant without trunks: globex (acme may have a lab trunk)
export ZC_NO_TRUNK_TENANT=$("${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
spike() { timeout 600 "$VENV/bin/python" "$ROOT/tests/tools/media_spike.py" --creds "$CREDS" --tenant "$TA" "$@" 2>"$WORK/spike.err" | tail -1; }
j() { jq -r "$1" <<<"$OUT"; }

need_spike() {
  local t=() c
  for c in "${CHECKS[@]}"; do
    case $c in listen) t+=(listen);; bidi) t+=(bidi);; latency) t+=(rtt);; pci|recording) t+=(pci);; ai) t+=(ai);; play_dial) t+=(play);; load) t+=(load);; esac
  done
  [ ${#t[@]} -gt 0 ] || return 0
  OUT=$(spike --tests "$(printf '%s\n' "${t[@]}" | sort -u | paste -sd,)" --load 10,40)
  [ -n "$OUT" ] || { echo "media_spike failed: $(tail -3 "$WORK/spike.err")"; OUT='{}'; }
}

check_gateway() {
  local h; h=$(curl -sf http://127.0.0.1:8100/healthz)
  local st; st=$(docker inspect -f '{{.State.Health.Status}}' "$("${DC[@]}" ps -q media-gateway)" 2>/dev/null)
  local exposed; exposed=$(sudo -n ufw status | grep -cE '^(5098|8100|22000)')
  info "media-gateway health=$st $h; ufw rules for its ports: $exposed"
  if [ "$st" = healthy ] && [ "$exposed" -eq 0 ]; then pass gateway "media-gateway healthy; SIP 5098 / RTP 22000-22999 / control 8100 not opened in ufw (loopback + host only)"
  else fail gateway "health=$st exposed=$exposed"; fi
}

check_listen() {
  local p99 n tone legs ch tok
  p99=$(j '.listen.gap_ms.p99'); n=$(j '.listen.frames'); tone=$(j '.listen.frames_with_tone')
  legs=$(j '.listen.start_message.legs'); ch=$(j '.listen.start_message.channels'); tok=$(j '.listen.ws_path | test("[?&]token=spike-token")')
  info "listen: $n frames of $(j '.listen.frame_bytes[0]') B, gap p50 $(j '.listen.gap_ms.p50') / p99 $p99 / max $(j '.listen.gap_ms.max') ms, tone in $tone; start legs=$legs channels=$ch; token in URL=$tok, auth header=$(j '.listen.auth_header_present')"
  if [ "${n:-0}" -ge 300 ] && awk -v p="$p99" 'BEGIN{exit !(p > 0 && p <= 25)}' && [ "${tone:-0}" -ge 250 ] && [ "$legs" = mixed ] && [ "$ch" = 1 ] && [ "$tok" = true ]; then
    pass listen "listen stream: start JSON (legs mixed, channels 1: stock eavesdrop cannot split legs) + 20 ms L16 frames (p99 gap $p99 ms), caller audio present, token in URL"
  else fail listen "frames=$n p99=$p99 tone=$tone legs=$legs channels=$ch token=$tok"; fi
}

check_bidi() {
  local depth c2s marks errmax
  depth=$(j '.bidirectional.gateway.depth_ms.p99'); c2s=$(j '.bidirectional.clear_to_silence_ms')
  marks=$(j '.bidirectional.marks_echoed'); errmax=$(j '.bidirectional.mark_abs_err_ms.max')
  info "bidirectional: play-out depth p99 ${depth} ms (cap 100), clear->silence ${c2s} ms (dropped $(j '.bidirectional.gateway_dropped_on_clear_ms') ms), marks $marks/5 echoed $(j '.bidirectional.mark_echo_minus_heard_end_ms') ms vs caller hearing the boundary"
  if [ "${depth:-999}" -le 100 ] && awk -v c="$c2s" 'BEGIN{exit !(c > 0 && c <= 80)}' && [ "$marks" = 5 ] && awk -v e="$errmax" 'BEGIN{exit !(e <= 60)}'; then
    pass bidi "bidirectional: buffer <=100 ms (p99 $depth), clear->silence $c2s ms, marks echoed within $errmax ms of the caller hearing that point"
  else fail bidi "depth=$depth clear=$c2s marks=$marks err=$errmax"; fi
}

check_latency() {
  local add; add=$(j '.mouth_to_ear.added_round_trip_ms')
  info "round trip caller->PBX->caller: FreeSWITCH echo $(j '.mouth_to_ear.freeswitch_echo_rtt.median_ms') ms, through gateway+WS echo $(j '.mouth_to_ear.through_gateway_rtt.median_ms') ms"
  if awk -v a="$add" 'BEGIN{exit !(a > 0 && a <= 60)}'; then pass latency "gateway adds $add ms to the round trip (~$(awk -v a="$add" 'BEGIN{printf "%.0f", a/2}') ms each way)"
  else fail latency "added=$add"; fi
}

check_load() {
  local ok=1 n
  for n in 0 1; do
    local s h tx gw
    s=$(j ".load[$n].streams"); h=$(j ".load[$n].calls_hearing_echo"); tx=$(j ".load[$n].worst_tx_gap_p99_ms")
    gw=$(j ".load[$n].loaded[\"zenconnect-media-gateway-1\"].cpu_pct")
    info "$s streams: $h hear their echo; gateway CPU ${gw}% / $(j ".load[$n].loaded[\"zenconnect-media-gateway-1\"].mem_mib") MiB, FreeSWITCH $(j ".load[$n].loaded[\"zenconnect-freeswitch-1\"].cpu_pct")%, RTPEngine $(j ".load[$n].loaded[\"zenconnect-rtpengine-1\"].cpu_pct")%; worst tx p99 $tx ms; host free $(j ".load[$n].host_free_mib") MiB"
    [ "$h" = "$s" ] && awk -v t="$tx" 'BEGIN{exit !(t > 0 && t <= 30)}' || ok=0
  done
  if [ $ok -eq 1 ]; then pass load "10 and 40 concurrent bidirectional streams: every caller hears its echo, play-out p99 <= 30 ms"
  else fail load "see above"; fi
}

check_pci() {
  local during after texts masked
  during=$(j '.pci.frames_during_pause'); after=$(j '.pci.frames_after_resume'); masked=$(j '.pci.pause_reply.recording_masked')
  texts=$(j '[.pci.texts[].type] | join(",")')
  info "pause reply $(j '.pci.pause_reply'); frames while paused $during; after resume $after; stream messages: $texts"
  if [ "$during" = 0 ] && [ "${after:-0}" -gt 20 ] && [ "$masked" = true ] && [ "$texts" = "pause,resume,stop" ]; then
    pass pci "pci_pause: {type:pause,reason:pci} sent, no audio while paused, recording masked; pci_resume: {type:resume}, audio back"
  else fail pci "during=$during after=$after masked=$masked texts=$texts"; fi
}

check_recording() {
  local ev path dur ch
  ev=$(j '.pci.recording_ready'); path=$(jq -r '.path // empty' <<<"$ev"); dur=$(jq -r '.duration_sec // 0' <<<"$ev"); ch=$(jq -r '.channels // 0' <<<"$ev")
  local ro; ro=$("${DC[@]}" exec -T pbx-control sh -c "test -r /recordings/$path && touch /recordings/x 2>/dev/null && echo rw || echo ro")
  info "call.recording_ready: $ev; consumer mount: $ro"
  if [ -n "$path" ] && [ "${path:0:1}" != / ] && awk -v d="$dur" 'BEGIN{exit !(d > 1)}' && [ "$ch" = 2 ] && [ "$ro" = ro ]; then
    pass recording "call.recording_ready {path relative to zc_recordings, duration ${dur}s, 2 channels}; volume mounted read-only by consumers"
  else fail recording "event=$ev mount=$ro"; fi
}

check_ai() {
  local ok=1 so
  so=$(j '.ai.session_open.data | tostring')
  info "session_open data: $so"
  info "AI stream: auth=$(j '.ai.ai_auth') start=$(j '.ai.ai_start | tostring') caller heard AI: $(j '.ai.caller_heard_ai') pkts; DTMF seen by AI: $(j '.ai.dtmf_to_ai | tostring') (9 pressed while PCI-paused)"
  info "end frame -> caller hung up by PBX: $(j '.ai.caller_hung_up_by_pbx')"
  info "close without end, reply fallback: $(j '.ai.no_end | tostring'); route fallback: $(j '.ai.no_end_route | tostring')"
  info "handoff: reply $(j '.ai.handoff_reply | tostring'); $(j '.ai.handoff | tostring')"
  info "no runtime reply: $(j '.ai.noreply | tostring')"
  info "ai_ended: $(j '[.ai.events[] | select(.type=="zc.call.ai_ended") | .data | {reason,outcome,next}] | tostring')"
  [ "$(j '.ai.session_open.data | (has("call_id") and .agent_id=="billing-bot" and .sample_rate==16000 and .language=="en" and .facts["identity.verified"]==true and .inputs.plan=="gold" and .node.max_turns==4 and .called_number=="9300" and .caller_number=="1000")')" = true ] || ok=0
  [ "$(j '.ai.ok_reply.ok')" = true ] && [ "$(j '.ai.ai_auth')" = true ] && [ "$(j '.ai.caller_heard_ai')" -gt 20 ] || ok=0
  [ "$(j '.ai.ai_start | (.legs=="caller" and .channels==1 and .sample_rate==16000 and (.tenant_id|length>0))')" = true ] || ok=0
  [ "$(j '.ai.dtmf_to_ai | tostring')" = '["5"]' ] || ok=0
  [ "$(j '.ai.caller_hung_up_by_pbx')" = true ] || ok=0
  [ "$(j '.ai.no_end.now_at')" = '*991004' ] && [ "$(j '.ai.no_end_route.now_at')" = '*991005' ] || ok=0
  [ "$(j '.ai.handoff_reply.ok')" = true ] && [ "$(j '.ai.handoff.caller_up')" = true ] && [ "$(j '.ai.handoff.now_at')" = zc_queue_named ] || ok=0
  [ "$(j '.ai.handoff.enqueue | (.queue_name=="support" and (has("queue_number")|not) and .intent=="billing_dispute" and .priority==5)')" = true ] || ok=0
  [ "$(j '[.ai.events[] | select(.type=="zc.call.ai_ended") | .data.reason] | join(",")')" = "completed,no_end_frame,no_end_frame,handoff" ] || ok=0
  [ "$(j '.ai.noreply.now_at')" = '*991005' ] && awk -v s="$(j '.ai.noreply.seconds')" 'BEGIN{exit !(s >= 1.9 && s <= 3)}' || ok=0
  if [ $ok -eq 1 ]; then pass ai "ai_agent (ADR 0011): session_open {call_id, agent_id, language, caller/called_number, sample_rate, inputs, facts, node} -> stream with url+token; DTMF forwarded, suppressed during PCI; end frame -> hang up; close without end -> reply fallback, else route fallback; handoff via transfer queue{queue_name} keeps the caller; no reply in 2 s -> fallback"
  else fail ai "see above"; fi
}

check_play_dial() {
  info "play: $(j '.play_dial | {play_reply, hung_up_by_pbx, after_s, prompt_packets} | tostring'); bad prompt id: $(j '.play_dial.bad_play | tostring'); dial: $(j '.play_dial.dial_external | tostring')"
  if [ "$(j '.play_dial.play_reply.ok')" = true ] && [ "$(j '.play_dial.hung_up_by_pbx')" = true ] && [ "$(j '.play_dial.prompt_packets')" -gt 10 ] \
     && [ "$(j '.play_dial.bad_play.code')" = invalid ] && [ "$(j '.play_dial.dial_external.code')" = no_route ]; then
    pass play_dial "transfer {type:play} plays the tenant prompt then hangs up; bad prompt id refused; call.cmd.dial to a non-lab number -> no_route"
  else fail play_dial "see above"; fi
}

check_auto_answer() {
  local C="$CREDS" f="$WORK/acd.jsonl" tr="$WORK/aa.msg"
  "${DC[@]}" stop acd >/dev/null 2>&1
  sipp_() { sudo timeout 90 sipp "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
  pw() { jq -r --arg e "$1" '."acme.local"[$e].password' "$C"; }
  sipp_ -sf "$SC/register.xml" -s 1001 -au 1001 -ap "$(pw 1001)" -key domain acme.local -m 1 -p 25071
  sudo timeout 15 sipp "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p 25071 -timeout 8s >/dev/null 2>&1
  sudo timeout 60 sipp "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -m 1 -p 25071 -mp 27010 -rtp_echo -aa -key domain acme.local \
     -timeout 40s -trace_msg -message_file "$tr" >/dev/null 2>&1 & local u=$!
  "$VENV/bin/python" "$ROOT/tests/tools/zc_nats.py" stub-acd "$TA" accept 25 > "$f" 2>&1 & local s=$!
  sleep 1
  sipp_ -sf "$SC/uac_auth.xml" -s 8000 -au 1000 -ap "$(pw 1000)" -key from_user 1000 -key domain acme.local \
     -key pcap /usr/share/sip-tester/g711a.pcap -d 6000 -m 1 -p 25062 -mp 26000 & local a=$!
  local i line; for i in $(seq 1 80); do line=$(grep -m1 call_id "$f" 2>/dev/null) && break; sleep 0.1; done
  local cid ct; cid=$(jq -r .call_id <<<"$line"); ct=$(jq -r .contact_id <<<"$line")
  local r; r=$("$VENV/bin/python" "$ROOT/tests/tools/zc_nats.py" request "zc.$TA.call.cmd.bridge" \
      "{\"call_id\":\"$cid\",\"contact_id\":\"$ct\",\"attempt\":1,\"auto_answer\":true,\"target\":{\"type\":\"extension\",\"value\":\"1001\"},\"ring_timeout_seconds\":15}")
  wait $a; local ra=$?; wait $u; kill $s 2>/dev/null
  local ci ai; ci=$(sudo grep -m1 -iE '^Call-Info:' "$tr" | tr -d '\r'); ai=$(sudo grep -m1 -iE '^Alert-Info:' "$tr" | tr -d '\r')
  "${DC[@]}" start acd >/dev/null 2>&1
  info "bridge(auto_answer) -> $r; agent INVITE had '$ci' and '$ai'; caller rc=$ra"
  if [[ "$ci" == *"answer-after=0"* ]] && [[ "$ai" == *"info=alert-autoanswer"* ]] && [ "$ra" -eq 0 ]; then
    pass auto_answer "call.cmd.bridge auto_answer:true -> agent INVITE carries Call-Info answer-after=0 and Alert-Info alert-autoanswer"
  else fail auto_answer "Call-Info='$ci' Alert-Info='$ai' rc=$ra"; fi
}

echo "ZenConnect Phase 1c tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
OUT='{}'
# the ACD answers enqueue and the voice agent answers session_open for every tenant; these tests use stubs
"${DC[@]}" stop acd voice-agent >/dev/null 2>&1
need_spike
"${DC[@]}" start voice-agent >/dev/null 2>&1
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
"${DC[@]}" start acd >/dev/null 2>&1
echo "$OUT" > "$ROOT/tests/output-phase1c-media.json" 2>/dev/null || true
echo
echo "===== PHASE 1c SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
