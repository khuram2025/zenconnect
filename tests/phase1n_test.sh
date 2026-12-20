#!/usr/bin/env bash
# ZenConnect Phase 1n: AI off switches and the fallback to people (build plan task P0-11, ADR 0024).
# A carrier calls a DID whose IVR flow hands the call to the AI voice agent "support"; its on_error path goes
# to the support queue. Each scenario places one call and checks that it reached the queue (a person's queue)
# without an AI session:
#   switch   the company turns voice_agent off -> no AI session, call.ai_unavailable reason ai_off, queued;
#            the gateway refuses the voice agent's model calls with 503 ai_feature_off
#   gateway  switch on again, ai-gateway container stopped -> reason ai_unavailable, queued; console still up
#   runtime  gateway back, voice-agent container stopped -> reason no_reply, IVR on_error -> queued
#   restore  every container running again, every switch reads on
#   tests/phase1n_test.sh                 all checks
#   tests/phase1n_test.sh switch runtime  selected scenarios (setup, restore and cleanup always run)
# Setup (tenant acme, removed at the end): trunk n1-ip (ip mode, carrier 127.0.0.7:5097), DID +97145552102
# -> IVR flow "n1 ai" (answer -> ai_agent support, on_error -> route queue support -> hangup), ACD queue "support"
# (8071) when acme has none. Needs no AI keys: no model is called.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
WORK=$(mktemp -d /tmp/zen_p1n.XXXXXX); chmod 755 "$WORK"
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CAR_IP=127.0.0.7; CAR_PORT=5097
DID=+97145552102

ALL=(switch gateway runtime)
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
ivr_api() {  # method path [json] -> body
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin ivr-studio zc-test-admin)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "http://127.0.0.1:8092/api/v1/tenants/$TA/ivr$2"
}
acd_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor acd service:zc-test)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "http://127.0.0.1:8093/api/v1/tenants/$TA$2"
}
features() {  # [off-json-array] -> GET or PUT the company's switches (as a company admin)
  if [ $# -gt 0 ]; then
    curl -s -m 5 -X PUT -H "Authorization: Bearer $(tok tenant_admin ai-gateway zc-test-admin)" -H 'Content-Type: application/json' \
      -d "{\"off\":$1}" "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/features"
  else
    curl -s -m 5 -H "Authorization: Bearer $(tok agent ai-gateway zc-test-agent)" "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/features"
  fi
}
voice_state() { jq -r '[.features[] | select(.id == "voice_agent") | (.enabled | tostring), (.off_by // "-")] | join(" ")'; }
wait_healthy() {  # service seconds
  local i id
  for i in $(seq 1 "$2"); do
    id=$("${DC[@]}" ps -q "$1")
    if [ "$1" = ai-gateway ]; then  # no compose healthcheck (distroless image): ask it directly
      curl -sf -m 2 -o /dev/null http://127.0.0.1:8091/healthz && return 0
    elif [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local old
  for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name = 'n1-ip'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  for old in $(app_tx "$TA" "SELECT id FROM ivr_flows WHERE name = 'n1 ai'"); do ivr_api DELETE "/flows/$old" >/dev/null; done

  QCREATED=
  QID=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .id' | head -1)
  if [ -z "$QID" ]; then
    QID=$(acd_api POST /queues '{"name":"support","display_name":"Support (AI fallback test)","number":"8071","wrap_up_seconds":0}' | jq -r '.id // empty')
    QCREATED=$QID
  fi
  TR=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode)
        VALUES ('$TA', 'n1-ip', '$CAR_IP', $CAR_PORT, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension') RETURNING id")
  jq -n '{schema_version: "zenconnect.ivr/v1", name: "n1 ai", default_language: "en", languages: ["en"],
          start: "answer", variables: {},
          emergency: {pack: "default", numbers: ["112", "911", "999"], destination: "112"},
          nodes: [
            {id: "answer", type: "answer", next: "ai"},
            {id: "ai", type: "ai_agent", agent: "support", max_turns: 10, timeout_s: 120,
             outcomes: {resolved: "bye"}, on_error: "human"},
            {id: "human", type: "route", target: {kind: "queue", queue: "support"}, timeout_s: 60, on_failure: "bye"},
            {id: "bye", type: "hangup", reason: "completed"}]} | {name: "n1 ai", definition: .}' > "$WORK/flow.json"
  FLOW=$(ivr_api POST /flows "$(cat "$WORK/flow.json")" | jq -r '.id // empty')
  local p; p=$(ivr_api POST "/flows/$FLOW/publish" '{"version":1}')
  info "queue support: ${QID:-none}${QCREATED:+ (created)}; trunk $TR; flow $FLOW publish: $(jq -c '{version, published_version, error: (.error // .title // null)}' <<<"$p" 2>/dev/null || head -c 300 <<<"$p")"
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description)
        VALUES ('$TA', '$DID', '$TR', 'ivr', '$FLOW', 'n1 ai')" >/dev/null
  pub trunk.created "{\"trunk_id\":\"$TR\"}"; pub did.created "{\"did_id\":null,\"e164\":\"$DID\"}"
  local i; for i in $(seq 1 30); do sudo test -s "$GEN/ivr/$FLOW.json" && break; sleep 1; done
  sudo test -s "$GEN/ivr/$FLOW.json" || info "flow file not written yet"
  # the carrier: answer, wait 10 s (in the queue by then), hang up
  local x="$WORK/call.xml"
  sed -n '1,/^  <recv response="200" rrs="true"\/>/p' "$SC/carrier_uac.xml" > "$x"
  sed -n '/^  <recv response="200" rrs="true"\/>/,/^  <\/send>/p' "$SC/carrier_uac.xml" | tail -n +2 >> "$x"
  cat >> "$x" <<X
  <pause milliseconds="10000"/>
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
  features '[]' >/dev/null
  sleep 2
}

teardown() {
  features '[]' >/dev/null
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$TR'" >/dev/null
  pub trunk.deleted "{\"trunk_id\":\"$TR\"}"
  [ -n "$FLOW" ] && ivr_api DELETE "/flows/$FLOW" >/dev/null
  [ -n "$QCREATED" ] && acd_api DELETE "/queues/$QCREATED" >/dev/null
}

# ---------------------------------------------------------------------------------------------- one call
# call <name>: places the call, then sets CALL, REASON (call.ai_unavailable), FB, AI_STARTED, QEV, QMS
call() {
  local n=$1
  local s_ivr s_call s_voice s_q
  s_ivr=$(zc last-seq ZC_IVR); s_call=$(zc last-seq ZC_CALL); s_voice=$(zc last-seq ZC_VOICE); s_q=$(zc last-seq ZC_QUEUE)
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$WORK/call.xml" -s "$DID" -i $CAR_IP -p $CAR_PORT -mp 27299 \
    -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$n.msg" >/dev/null 2>&1
  CALL_RC=$?
  sleep 3
  zc collect ZC_IVR "$s_ivr" > "$WORK/$n.ivr.jsonl"; zc collect ZC_CALL "$s_call" > "$WORK/$n.call.jsonl"
  zc collect ZC_VOICE "$s_voice" > "$WORK/$n.voice.jsonl" 2>/dev/null; zc collect ZC_QUEUE "$s_q" > "$WORK/$n.queue.jsonl"
  local un; un=$(jq -c 'select(.event.type == "zc.call.ai_unavailable") | .event' "$WORK/$n.call.jsonl" | tail -1)
  CALL=$(jq -r '.data.call_id // empty' <<<"$un"); REASON=$(jq -r '.data.reason // "-"' <<<"$un"); FB=$(jq -r '.data.fallback // "-"' <<<"$un")
  AI_STARTED=$(jq -r "select(.event.type == \"zc.call.ai_started\") | .event.data.call_id" "$WORK/$n.call.jsonl" | grep -c . || true)
  QEV=$(jq -r "select(.event.data.call_id == \"$CALL\") | .event.type | sub(\"zc.queue.\"; \"\")" "$WORK/$n.queue.jsonl" | paste -sd, -)
  local t_ivr t_q
  t_ivr=$(jq -r 'select(.event.type == "zc.ivr.call.started") | .event.time' "$WORK/$n.ivr.jsonl" | head -1)
  t_q=$(jq -r "select(.event.type == \"zc.queue.contact.enqueued\" and .event.data.call_id == \"$CALL\") | .event.time" "$WORK/$n.queue.jsonl" | head -1)
  QMS=$(python3 -c "import sys,datetime as d;f=lambda s:d.datetime.fromisoformat(s.replace('Z','+00:00'));print(round((f(sys.argv[2])-f(sys.argv[1])).total_seconds()*1000))" "$t_ivr" "$t_q" 2>/dev/null || echo "?")
  local ivr_end; ivr_end=$(jq -r 'select(.event.type == "zc.ivr.call.ended") | [.event.data.node_id, .event.data.outcome, .event.data.target] | join(" ")' "$WORK/$n.ivr.jsonl" | paste -sd'; ' -)
  info "call rc=$CALL_RC; call ${CALL:-none}; call.ai_unavailable reason $REASON fallback $FB; AI sessions started: $AI_STARTED"
  info "IVR ended: ${ivr_end:-none}; queue events: ${QEV:-none}; IVR start -> queued: $QMS ms"
}
reached_people() { [ -n "$CALL" ] && [ "$AI_STARTED" = 0 ] && [[ ",$QEV," == *,contact.enqueued,* ]]; }

# ---------------------------------------------------------------------------------------------- scenarios
check_switch() {
  local put; put=$(features '["voice_agent"]')
  info "company switch: voice_agent $(voice_state <<<"$put")"
  local chat; chat=$(curl -s -m 5 -X POST -H "Authorization: Bearer $(tok agent ai-gateway service:voice-agent)" -H 'Content-Type: application/json' \
    -d '{"conversation_id":"p1n","route":"voice-fast","messages":[{"role":"user","content":"hello"}]}' "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/chat")
  info "voice agent model call: $(jq -c '{status, code, feature, off_by, fallback}' <<<"$chat")"
  sleep 6  # the voice runtime caches the switch for 5 s
  call switch
  features '[]' >/dev/null
  if reached_people && [ "$REASON" = ai_off ] && [ "$(jq -r .code <<<"$chat")" = ai_feature_off ] && [ "$(voice_state <<<"$put")" = "false company" ]; then
    pass switch "voice_agent off for the company: no AI session, the caller went to queue 'support' in $QMS ms; model calls refused (ai_feature_off)"
  else fail switch "reason=$REASON ai_started=$AI_STARTED queue=$QEV chat=$(jq -r .code <<<"$chat")"; fi
}

check_gateway() {
  sleep 6
  "${DC[@]}" stop ai-gateway >/dev/null 2>&1
  local web; web=$(curl -sk -m 5 -o /dev/null -w '%{http_code}' "https://$IP:9443/")  # nginx listens on SIP_IP only
  local svc; svc=$(curl -s -m 3 http://127.0.0.1:8091/healthz || echo down)
  info "ai-gateway stopped (healthz: ${svc:-down}); web console answers $web"
  call gateway
  "${DC[@]}" start ai-gateway >/dev/null 2>&1
  wait_healthy ai-gateway 60 || info "ai-gateway not healthy after 60 s"
  if reached_people && [ "$REASON" = ai_unavailable ] && [ "$web" = 200 ]; then
    pass gateway "AI gateway stopped: no AI session, the caller went to queue 'support' in $QMS ms; console still serving"
  else fail gateway "reason=$REASON ai_started=$AI_STARTED queue=$QEV web=$web"; fi
}

check_runtime() {
  "${DC[@]}" stop voice-agent >/dev/null 2>&1
  call runtime
  "${DC[@]}" start voice-agent >/dev/null 2>&1
  wait_healthy voice-agent 60 || info "voice-agent not healthy after 60 s"
  if reached_people && [ "$REASON" = no_reply ] && [[ "$FB" == ivr:* ]]; then
    pass runtime "voice runtime stopped: IVR on_error -> queue 'support' in $QMS ms"
  else fail runtime "reason=$REASON fallback=$FB ai_started=$AI_STARTED queue=$QEV"; fi
}

restore() {
  local ok=1 s
  for s in ai-gateway voice-agent; do
    "${DC[@]}" start "$s" >/dev/null 2>&1
    wait_healthy "$s" 60 || { ok=0; info "$s not healthy"; }
  done
  local st; st=$(features)
  local off; off=$(jq -r '[.features[] | select(.enabled == false) | .id] | join(",")' <<<"$st")
  info "switches off now: ${off:-none} (appliance list: $(jq -c .appliance_off <<<"$st"))"
  if [ $ok = 1 ] && [ -z "$off" ]; then pass restore "ai-gateway and voice-agent running and healthy; every AI switch on"
  else fail restore "healthy=$ok off=$off"; fi
}

setup
for c in "${CHECKS[@]}"; do "check_$c"; done
restore
teardown
echo
echo "== Phase 1n summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
