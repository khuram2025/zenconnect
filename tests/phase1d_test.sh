#!/usr/bin/env bash
# ZenConnect Phase 1d: outbound dialing (call.cmd.dial, ADR 0004 section 4), AMD (call.amd), the dialer service.
#   tests/phase1d_test.sh              all checks
#   tests/phase1d_test.sh amd busy     selected checks
# There are no carrier trunks: pbx-control's lab loopback trunk sends +99900... to a SIPp UAS that this
# script runs on SIP_IP:5094 (answer / busy / no answer, with synthetic "customer" audio for AMD).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
WORK=$(mktemp -d /tmp/zen_p1d.XXXXXX); chmod 755 "$WORK"
trap 'sudo rm -rf "$WORK"; jobs -p | xargs -r kill 2>/dev/null' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local; G=globex.local
LAB_PORT=5094
CID=+97143000000

ALL=(services answered hold busy noanswer capacity refusals on_timeout amd campaign)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
pw()  { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs()  { "${DC[@]}" exec -T freeswitch fs_cli -x "$1"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1"; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'"); TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$G'")

# synthetic customer audio for the lab trunk (human / machine / silence), generated, never committed
python3 "$TOOLS/amd_pcap.py" "$WORK/pcap" >/dev/null || { echo "cannot write pcaps" >&2; exit 2; }

sipp_() { sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 90s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$3" -key domain "$2" -m 1 -p "$4" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$A" "$(pw $A "$1")" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name (agent leg, background)
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -m 1 -p "$2" -mp "$3" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error >/dev/null 2>&1 &
}
# the lab trunk's far end ("the customer"): scenario pcap calls [extra sipp args] (background, sets LAB)
lab() {
  local sf=$1 pc=$2 n=$3; shift 3
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -i "$IP" -p $LAB_PORT -mp 27300 -m "$n" -aa \
    -key pcap "$WORK/pcap/$pc" -timeout 60s -timeout_error "$@" >"$WORK/lab.out" 2>&1 &
  LAB=$!
  sleep 0.5
}
uuid() { cat /proc/sys/kernel/random/uuid; }
dial() {  # call_id to_number on_answer_json [amd_json] [ring] [record_id] -> reply
  local amd=${4:-} ring=${5:-20} rec=${6:-att-$1}
  [ -n "$amd" ] || amd='{"enabled":false}'
  zc request "zc.$TA.call.cmd.dial" "{\"call_id\":\"$1\",\"to_number\":\"$2\",\"caller_id_number\":\"$CID\",\"caller_id_name\":\"Acme Renewals\",\"ring_timeout_seconds\":$ring,\"amd\":$amd,\"on_answer\":$3,\"origin\":{\"connector\":\"dialer\",\"record_id\":\"$rec\"}}"
}
events_since() { zc collect ZC_CALL "$1"; }
ev() {  # file call_id type -> data (last)
  jq -c --arg c "$2" --arg t "zc.call.$3" 'select(.event.type == $t and .event.data.call_id == $c) | .event.data' "$1" | tail -1
}
wait_ended() {  # call_id seconds -> 0 once call.ended is published
  local i; for i in $(seq 1 $(( $2 * 2 ))); do
    events_since "$SEQ0" | jq -e --arg c "$1" 'select(.event.type == "zc.call.ended" and .event.data.call_id == $c)' >/dev/null && return 0
    sleep 0.5
  done; return 1
}
ACD=http://127.0.0.1:8093/api/v1/tenants
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
acd_api() {  # method path [json] -> body
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin,supervisor -aud acd)
  curl -s -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    ${3:+-d "$3"} "$ACD/$TA$2"
}
acd_up() {
  "${DC[@]}" start acd >/dev/null 2>&1
  local i; for i in $(seq 1 60); do curl -sf http://127.0.0.1:8093/readyz >/dev/null && return 0; sleep 0.5; done; return 1
}
queue_setup() {  # sets AGENT QDIAL (8051, agent 1001) QEMPTY (8052, no members) and their ids
  [ -n "${QDIAL:-}" ] && return 0
  acd_up || return 1
  acd_api POST /agents '{"extension":"1001","display_name":"Alice (dialer e2e)"}' >/dev/null
  AGENT=$(acd_api GET /agents | jq -r '.items[] | select(.extension == "1001") | .id')
  acd_api POST /queues "{\"name\":\"zc_dial\",\"display_name\":\"Dialer e2e\",\"number\":\"8051\",\"wrap_up_seconds\":0,\"members\":[\"$AGENT\"]}" >/dev/null
  acd_api POST /queues '{"name":"zc_dial_empty","display_name":"Dialer e2e (nobody)","number":"8052","wrap_up_seconds":0}' >/dev/null
  QDIAL=$(acd_api GET /queues | jq -r '.items[] | select(.name == "zc_dial") | .id')
  QEMPTY=$(acd_api GET /queues | jq -r '.items[] | select(.name == "zc_dial_empty") | .id')
  acd_api PATCH "/queues/$QDIAL" "{\"members\":[\"$AGENT\"],\"wrap_up_seconds\":0}" >/dev/null
  [ -n "$QDIAL" ] && [ -n "$QEMPTY" ]
}

# ---------------------------------------------------------------------------------------------
check_services() {
  local rz mem trunk
  rz=$(curl -s http://127.0.0.1:8105/readyz | jq -r .status 2>/dev/null)
  mem=$(docker stats --no-stream --format '{{.MemUsage}}' zenconnect-dialer-1 2>/dev/null)
  trunk=$("${DC[@]}" logs pbx-control 2>/dev/null | grep -c "lab trunk on")
  info "dialer /readyz=$rz, memory $mem; pbx-control lab trunk: $([ "$trunk" -gt 0 ] && echo on || echo off); host: $(free -m | awk '/^Mem:/{print $3" MiB used, "$7" MiB available"}')"
  if [ "$rz" = ok ] && [ "$trunk" -gt 0 ]; then pass services "dialer service up on 127.0.0.1:8105 ($mem); pbx-control lab loopback trunk on for +99900..."
  else fail services "dialer=$rz trunk=$trunk"; fi
}

check_answered() {
  queue_setup || { fail answered "ACD queue setup failed"; return; }
  local st; st=$(acd_api PUT "/agents/$AGENT/state" '{"state":"available"}' | jq -r '.agent.state // .state')
  reg_ready 1001 25081 || { fail answered "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030; local agent_pid=$!
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_lab_hangup.xml human.pcap 1 -d 5000
  local c; c=$(uuid)
  local r; r=$(dial "$c" "+999001000001" '{"type":"queue","value":"8051","priority":5,"max_wait_seconds":20,"on_timeout":{"type":"hangup"}}' '' 20 "att-answered")
  wait $LAB; local rl=$?
  wait $agent_pid; local ra=$?
  wait_ended "$c" 10
  sleep 1
  local out="$WORK/answered.jsonl"; events_since "$SEQ0" > "$out"
  local s a b e
  s=$(ev "$out" "$c" started); a=$(ev "$out" "$c" answered); b=$(ev "$out" "$c" bridged); e=$(ev "$out" "$c" ended)
  acd_api PUT "/agents/$AGENT/state" '{"state":"logged_out"}' >/dev/null
  info "dial reply: $r; customer UAS rc=$rl, agent 1001 rc=$ra (agent state was $st)"
  info "started: $(jq -c '{direction, destination_number, origin}' <<<"$s")"
  info "answered: $(jq -c '{direction, answered_by_extension, origin}' <<<"$a")"
  info "bridged: $(jq -c '{extension, contact_id, queue_id}' <<<"$b")"
  info "ended: $(jq -c '{direction, hangup_cause, billsec, extensions, contact_id, queue_id, origin}' <<<"$e")"
  local ok=1
  [ "$(jq -r .ok <<<"$r")" = true ] && [ "$(jq -r .call_id <<<"$r")" = "$c" ] || ok=0
  [ $rl -eq 0 ] && [ $ra -eq 0 ] || ok=0
  for x in "$s" "$a" "$e"; do jq -e '.direction == "outbound" and .origin.connector == "dialer" and .origin.record_id == "att-answered"' <<<"$x" >/dev/null || ok=0; done
  [ "$(jq -r .destination_number <<<"$s")" = "+999001000001" ] && [ "$(jq -r .answered_by_extension <<<"$a")" = null ] || ok=0  # the customer answered
  jq -e --arg q "$QDIAL" '.extension == "1001" and .queue_id == $q and (.contact_id | length) > 0' <<<"$b" >/dev/null || ok=0
  jq -e '(.extensions | index("1001")) and (.contact_id | length) > 0' <<<"$e" >/dev/null || ok=0
  local cdr; cdr=$(admin_sql "SELECT count(*) FROM cdrs WHERE call_uuid = '$c'")
  info "cdrs rows for call_id: $cdr"
  [ "$cdr" = 1 ] || ok=0
  if [ $ok -eq 1 ]; then pass answered "dial +99900 -> customer answers -> enqueue (queue 8051, priority/max_wait/on_timeout passed through) -> ACD bridges agent 1001; call.started/answered/ended direction outbound with origin"
  else fail answered "see above"; fi
}

check_busy() {
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_lab_busy.xml silence.pcap 1
  local c env r1 r2 r3; c=$(uuid); env=$(uuid)
  r1=$(ZC_ENVELOPE_ID=$env dial "$c" "+999004860001" '{"type":"queue","value":"8051"}')
  r2=$(ZC_ENVELOPE_ID=$env dial "$c" "+999004860001" '{"type":"queue","value":"8051"}')   # retry: same envelope id
  r3=$(dial "$c" "+999004860001" '{"type":"queue","value":"8051"}')                          # new envelope, same call_id
  wait $LAB; local rl=$?
  wait_ended "$c" 10
  local e; e=$(ev <(events_since "$SEQ0") "$c" ended)
  info "first $r1; retry with the same envelope id $r2; new envelope, same call_id $r3"
  info "UAS rc=$rl; call.ended: $(jq -c '{hangup_cause, billsec, direction, origin}' <<<"$e")"
  if [ "$(jq -r .hangup_cause <<<"$e")" = USER_BUSY ] && [ "$r1" = "$r2" ] && [ "$(jq -r .ok <<<"$r1")" = true ] \
     && [ "$(jq -r .code <<<"$r3")" = duplicate_call_id ] && [ $rl -eq 0 ]; then
    pass busy "busy customer (486) -> call.ended hangup_cause USER_BUSY; retrying the same envelope gets the first reply; a new envelope with a used call_id -> duplicate_call_id"
  else fail busy "see above"; fi
}

check_noanswer() {
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_ring.xml silence.pcap 1
  local c r t0 t1; c=$(uuid); t0=$(date +%s%3N)
  r=$(dial "$c" "+999004080001" '{"type":"queue","value":"8051"}' '' 6)
  wait $LAB; local rl=$?
  wait_ended "$c" 10; t1=$(date +%s%3N)
  local e; e=$(ev <(events_since "$SEQ0") "$c" ended)
  info "reply $r; UAS (ring until CANCEL) rc=$rl; call.ended after $(( t1 - t0 )) ms: $(jq -c '{hangup_cause, billsec}' <<<"$e")"
  if [ "$(jq -r .hangup_cause <<<"$e")" = NO_ANSWER ] && [ $rl -eq 0 ]; then
    pass noanswer "no answer within ring_timeout_seconds (6) -> CANCEL, call.ended hangup_cause NO_ANSWER"
  else fail noanswer "see above"; fi
}

check_capacity() {
  local cap=${DIAL_MAX_PER_TENANT:-4} ids=() codes=() i c r
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_ring.xml silence.pcap $((cap + 1))
  for i in $(seq 1 $((cap + 1))); do
    c=$(uuid); ids+=("$c")
    r=$(dial "$c" "+99900200000$i" '{"type":"queue","value":"8051"}' '' 30)
    codes+=("$(jq -r 'if .ok then "ok" else .code end' <<<"$r")")
    sleep 0.3
  done
  local g; g=$(zc request "zc.$TG.call.cmd.dial" "{\"call_id\":\"$(uuid)\",\"to_number\":\"+999002000099\",\"caller_id_number\":\"$CID\",\"ring_timeout_seconds\":5,\"on_answer\":{\"type\":\"queue\",\"value\":\"8000\"}}")
  sleep 1
  for c in "${ids[@]}"; do fs "uuid_kill $c" >/dev/null 2>&1; done
  fs "uuid_kill $(jq -r '.call_id // empty' <<<"$g")" >/dev/null 2>&1
  sudo kill $LAB 2>/dev/null; wait $LAB 2>/dev/null
  info "cap $cap per tenant: replies ${codes[*]}; other tenant (globex) at the same time: $(jq -c . <<<"$g")"
  local want; want="$(printf 'ok %.0s' $(seq 1 $cap))capacity"
  if [ "${codes[*]}" = "$want" ] && [ "$(jq -r .ok <<<"$g")" = true ]; then
    pass capacity "per-tenant outbound cap: $cap concurrent dials ok, the next -> capacity; another tenant is not affected"
  else fail capacity "codes=${codes[*]} other=$g"; fi
  sleep 2
}

check_refusals() {
  local nr ic inv tm
  # no_route: globex has no trunks (acme may have a lab or test trunk that routes any number)
  nr=$(zc request "zc.$TG.call.cmd.dial" "{\"call_id\":\"$(uuid)\",\"to_number\":\"+442071234567\",\"caller_id_number\":\"$CID\",\"on_answer\":{\"type\":\"queue\",\"value\":\"8051\"}}" | jq -r .code)
  ic=$(zc request "zc.$TA.call.cmd.dial" "{\"call_id\":\"$(uuid)\",\"to_number\":\"+999001000009\",\"caller_id_number\":\"anonymous\",\"on_answer\":{\"type\":\"queue\",\"value\":\"8051\"}}" | jq -r .code)
  inv=$(dial "$(uuid)" "+999001000009" '{"type":"ivr","value":"x"}' | jq -r .code)
  tm=$(zc request "zc.$TA.call.cmd.dial" "{\"call_id\":\"$(uuid)\",\"to_number\":\"+999001000009\",\"caller_id_number\":\"$CID\",\"on_answer\":{\"type\":\"queue\",\"value\":\"8051\"}}" "$TG" | jq -r .code)
  info "non-lab number: $nr; caller id 'anonymous': $ic; on_answer type ivr: $inv; envelope tenant != subject: $tm"
  if [ "$nr" = no_route ] && [ "$ic" = invalid_caller_id ] && [ "$inv" = invalid ] && [ "$tm" = tenant_mismatch ]; then
    pass refusals "no_route (globex, no trunks: only the lab prefix routes), invalid_caller_id, invalid on_answer, tenant_mismatch"
  else fail refusals "no_route=$nr caller_id=$ic on_answer=$inv tenant=$tm"; fi
}

check_on_timeout() {
  queue_setup || { fail on_timeout "ACD queue setup failed"; return; }
  "${DC[@]}" exec -T freeswitch sh -c "mkdir -p /var/lib/freeswitch/prompts/$A && cp /usr/share/freeswitch/sounds/en/us/callie/ivr/8000/ivr-thank_you_for_calling.wav /var/lib/freeswitch/prompts/$A/abandon_test.wav"
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_lab_wait.xml human.pcap 1
  local c r; c=$(uuid)
  r=$(dial "$c" "+999001000002" "{\"type\":\"queue\",\"value\":\"$QEMPTY\",\"priority\":5,\"max_wait_seconds\":2,\"on_timeout\":{\"type\":\"play\",\"value\":\"abandon_test\"}}")
  wait $LAB; local rl=$?
  wait_ended "$c" 15
  local out="$WORK/timeout.jsonl"; events_since "$SEQ0" > "$out"
  local a e ms; a=$(ev "$out" "$c" answered); e=$(ev "$out" "$c" ended)
  ms=$(jq -rn --arg a "$(jq -r .answered_at <<<"$a")" --arg e "$(jq -r .ended_at <<<"$e")" \
        '(($e | sub("\\.[0-9]+Z$"; "Z") | fromdate) - ($a | sub("\\.[0-9]+Z$"; "Z") | fromdate))')
  info "reply $r; customer UAS got the PBX's BYE: rc=$rl; answered -> ended ~${ms}s; call.ended: $(jq -c '{destination_number, hangup_cause, contact_id, queue_id}' <<<"$e")"
  if [ "$(jq -r .destination_number <<<"$e")" = zc_play ] && [ $rl -eq 0 ] && [ "${ms:-0}" -ge 3 ] && [ "${ms:-99}" -le 12 ]; then
    pass on_timeout "on_answer by queue_id, nobody free: ACD max_wait_seconds 2 -> on_timeout {type:play} -> pbx-control plays the prompt, then hangs up"
  else fail on_timeout "see above"; fi
}

check_amd() {
  queue_setup || { fail amd "ACD queue setup failed"; return; }
  local kind c r rl out="$WORK/amd.jsonl" res=() ok=1
  SEQ0=$(zc last-seq ZC_CALL)
  declare -A ids
  for kind in human machine silence; do
    lab uas_lab_wait.xml $kind.pcap 1
    c=$(uuid); ids[$kind]=$c
    r=$(dial "$c" "+999001000003" '{"type":"queue","value":"8052","max_wait_seconds":1,"on_timeout":{"type":"hangup"}}' \
         '{"enabled":true,"machine_action":"hangup"}' 20 "att-amd-$kind")
    wait $LAB; rl=$?
    wait_ended "$c" 15
    [ "$(jq -r .ok <<<"$r")" = true ] && [ $rl -eq 0 ] || ok=0
  done
  events_since "$SEQ0" > "$out"
  for kind in human machine silence; do
    local a e; a=$(ev "$out" "${ids[$kind]}" amd); e=$(ev "$out" "${ids[$kind]}" ended)
    info "$kind audio -> call.amd $(jq -c '{result, detect_ms, origin}' <<<"$a"); then $(jq -r '.destination_number + " / " + .hangup_cause' <<<"$e")"
    res+=("$kind=$(jq -r .result <<<"$a")")
    jq -e --arg k "$kind" '.origin.record_id == ("att-amd-" + $k) and (.detect_ms | type) == "number"' <<<"$a" >/dev/null || ok=0
  done
  local mdest; mdest=$(jq -r .destination_number <<<"$(ev "$out" "${ids[machine]}" ended)")
  [ "${res[*]}" = "human=human machine=machine silence=unknown" ] || ok=0
  if [ $ok -eq 1 ]; then pass amd "call.amd from the gateway's energy/silence detector: ${res[*]} (synthetic audio); machine -> hung up (machine_action hangup), human/unknown -> queue"
  else fail amd "${res[*]}"; fi
}

check_hold() {
  queue_setup || { fail hold "ACD queue setup failed"; return; }
  acd_api PUT "/agents/$AGENT/state" '{"state":"available"}' >/dev/null
  reg_ready 1001 25081 || { fail hold "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030; local agent_pid=$!
  SEQ0=$(zc last-seq ZC_CALL)
  lab uas_lab_hold.xml human.pcap 1 -d 2000
  local c; c=$(uuid)
  dial "$c" "+999001000021" '{"type":"queue","value":"8051","max_wait_seconds":20}' >/dev/null
  local i; for i in $(seq 1 30); do
    events_since "$SEQ0" | jq -e --arg c "$c" 'select(.event.type == "zc.call.bridged" and .event.data.call_id == $c)' >/dev/null && break
    sleep 0.3
  done
  # the agent desktop's commands (web-admin publishes them; call_id or call_uuid)
  zc publish "zc.$TA.pbx.cmd.hold" "{\"agent_extension\":\"1001\",\"call_id\":\"$c\"}" >/dev/null
  sleep 1.5
  local mid; mid=$(fs "uuid_getvar $c hold_music" >/dev/null; events_since "$SEQ0" | jq -c --arg c "$c" 'select(.event.data.call_id == $c and (.event.type | test("held|resumed"))) | .event.type' | wc -l)
  zc publish "zc.$TA.pbx.cmd.hold" "{\"agent_extension\":\"1001\",\"call_uuid\":\"$c\"}" >/dev/null   # again: no second call.held
  sleep 1
  zc publish "zc.$TA.pbx.cmd.resume" "{\"agent_extension\":\"1001\",\"call_uuid\":\"$c\"}" >/dev/null
  wait $LAB; local rl=$?; wait $agent_pid; local ra=$?
  wait_ended "$c" 10
  acd_api PUT "/agents/$AGENT/state" '{"state":"logged_out"}' >/dev/null
  local out="$WORK/hold.jsonl"; events_since "$SEQ0" > "$out"
  local seq; seq=$(jq -r --arg c "$c" 'select(.event.data.call_id == $c) | .event.type | sub("zc.call."; "")' "$out" | tr '\n' ' ')
  local h r; h=$(ev "$out" "$c" held); r=$(ev "$out" "$c" resumed)
  info "events for the call: $seq; call.held $(jq -c . <<<"$h"); call.resumed $(jq -c . <<<"$r"); customer rc=$rl agent rc=$ra"
  local nh nr; nh=$(grep -o ' held ' <<<" $seq " | wc -l); nr=$(grep -o ' resumed ' <<<" $seq " | wc -l)
  if [ "$nh" = 1 ] && [ "$nr" = 1 ] && [ "$mid" = 1 ] && jq -e '.extension == "1001"' <<<"$h" >/dev/null \
     && [[ "$seq" == *"bridged held resumed"* || "$seq" == *"bridged"*"held"*"resumed"* ]] && [ $rl -eq 0 ] && [ $ra -eq 0 ]; then
    pass hold "queue call bridged to 1001: desktop hold -> call.held {call_id, extension 1001} once (a repeated hold adds none), resume -> call.resumed"
  else fail hold "held=$nh resumed=$nr (after the first hold: $mid)"; fi
}

# --- the dialer service end to end (ADR 0012): campaign -> call.cmd.dial -> ... -> attempt outcome ---------
dialer_api() {  # method path [json] -> body
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin,supervisor -aud dialer)
  curl -s -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    ${3:+-d "$3"} "http://127.0.0.1:8105/api/v1/tenants/$TA$2"
}
campaign_run() {  # name phone -> sets CAMP ATT (the attempt once it has an outcome)
  local old; for old in $(dialer_api GET /campaigns | jq -r '.items[] | select(.queue_number == "8051" and (.status == "running" or .status == "paused")) | .id'); do
    dialer_api POST "/campaigns/$old/complete" '{}' >/dev/null   # one running campaign per queue
  done
  CAMP=$(dialer_api POST /campaigns "{\"name\":\"$1_$(date +%H%M%S)\",\"mode\":\"progressive\",\"queue_id\":\"$QDIAL\",\"queue_number\":\"8051\",\"caller_id_number\":\"$CID\",\"caller_id_name\":\"Acme Lab\",\"default_country\":\"ZZ\",\"ring_timeout_seconds\":15,\"max_attempts\":1,\"amd\":{\"enabled\":true,\"machine_action\":\"hangup\"}}" | jq -r .id)
  dialer_api POST "/campaigns/$CAMP/lists" "{\"name\":\"lab\",\"records\":[{\"phone\":\"$2\",\"external_ref\":\"$1\"}]}" >/dev/null
  dialer_api POST "/campaigns/$CAMP/start" '{"acknowledge_warnings":true}' >/dev/null
  local i; ATT=
  for i in $(seq 1 90); do
    ATT=$(dialer_api GET "/campaigns/$CAMP/attempts" | jq -c '(.items // .)[0] // empty | select(.outcome != null)')
    [ -n "$ATT" ] && break; sleep 0.5
  done
  dialer_api POST "/campaigns/$CAMP/complete" '{}' >/dev/null
}

check_campaign() {
  queue_setup || { fail campaign "ACD queue setup failed"; return; }
  [ "$(curl -s http://127.0.0.1:8105/readyz | jq -r .status 2>/dev/null)" = ok ] || { fail campaign "dialer not ready"; return; }
  # (not "docker compose logs | grep -q": under pipefail grep -q closing the pipe early fails the pipeline)
  [ "$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' zenconnect-dialer-1 2>/dev/null | grep -c '^DIALER_LAB_PREFIX=+999')" -ge 1 ] || { fail campaign "dialer lab numbers off (DIALER_LAB_PREFIX)"; return; }
  acd_api PUT "/agents/$AGENT/state" '{"state":"available"}' >/dev/null
  reg_ready 1001 25081 || { fail campaign "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030; local agent_pid=$!
  SEQ0=$(zc last-seq ZC_CALL)
  # 1) answered by a person -> AMD human -> queue 8051 -> agent 1001
  lab uas_lab_hangup.xml human.pcap 1 -d 4000
  campaign_run lab_e2e "+999001000011"
  local a1=$ATT; wait $LAB; local rl=$?; wait $agent_pid; local ra=$?
  local c1; c1=$(jq -r .call_id <<<"$a1")
  # 2) busy
  lab uas_lab_busy.xml silence.pcap 1
  campaign_run lab_busy "+999004860011"
  local a2=$ATT; wait $LAB
  acd_api PUT "/agents/$AGENT/state" '{"state":"logged_out"}' >/dev/null
  sleep 1
  local out="$WORK/campaign.jsonl"; events_since "$SEQ0" > "$out"
  local kinds cdr; kinds=$(jq -r --arg c "$c1" 'select(.event.data.call_id == $c) | .event.type | sub("zc.call."; "")' "$out" | tr '\n' ' ')
  cdr=$(admin_sql "SELECT count(*) FROM cdrs WHERE call_uuid = '$c1'")
  info "answered: attempt $(jq -c '{outcome, amd_result, agent_extension, hangup_cause, wait_to_connect_ms, talk_seconds}' <<<"$a1"); customer rc=$rl agent rc=$ra"
  info "  events for its call_id: $kinds; origin.record_id = attempt id: $(ev "$out" "$c1" ended | jq -r --arg a "$(jq -r .id <<<"$a1")" '.origin.record_id == $a'); cdrs rows: $cdr"
  info "busy: attempt $(jq -c '{outcome, hangup_cause}' <<<"$a2")"
  local ok=1
  jq -e '.outcome == "connected" and .amd_result == "human" and .agent_extension == "1001"' <<<"$a1" >/dev/null || ok=0
  for k in started answered amd bridged ended; do [[ " $kinds " == *" $k "* ]] || ok=0; done
  [ "$(ev "$out" "$c1" ended | jq -r --arg a "$(jq -r .id <<<"$a1")" '.origin.record_id == $a')" = true ] || ok=0
  [ "$cdr" = 1 ] && [ $rl -eq 0 ] && [ $ra -eq 0 ] || ok=0
  jq -e '.outcome == "busy" and .hangup_cause == "USER_BUSY"' <<<"$a2" >/dev/null || ok=0
  if [ $ok -eq 1 ]; then pass campaign "dialer campaign (progressive, AMD on, lab numbers): call.cmd.dial -> answered -> call.amd human -> ACD bridges 1001 -> ended; attempt outcome connected, one cdrs row; busy number -> outcome busy"
  else fail campaign "see above"; fi
}

echo "ZenConnect Phase 1d tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
echo
echo "===== PHASE 1d SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
