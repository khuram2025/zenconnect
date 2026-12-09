#!/usr/bin/env bash
# ZenConnect Phase 1l: 3CX-style IVR numbers next to ACD queues inside 8000-8099 (migration 044,
# docs/ivr-numbers.md), on real calls through the stack. Synthetic data only, no carrier.
#   tests/phase1l_test.sh                 all checks
#   tests/phase1l_test.sh dial_8000 queue  selected checks (setup and cleanup always run)
# Setup (tenant acme, removed at the end): flow "l1 tree" (English say prompts, Arabic recordings that are
# 1 s of generated silence), IVR numbers 8000 (the flow from its start) and 8050 (its sales submenu, in
# Arabic), and ACD queue l1_q on 8001 (nobody logged in, 6 s wait, then overflow to extension 1002).
# Phone 1001 dials and presses keys with RFC 2833 (SIPp's dtmf_2833_*.pcap); 1002 answers overflowed calls.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
PCAPS=/usr/share/sip-tester
WORK=$(mktemp -d /tmp/zen_p1l.XXXXXX); chmod 755 "$WORK"

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local

ALL=(numbers precedence dial_8000 submenu_ar retries_invalid retries_noinput override queue ivr_to_queue)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
pw()  { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")

DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
api() {  # service(ivr|acd) method path [json] -> body; HTTP status in $WORK/api.status
  local svc=$1 base aud tok; shift
  case $svc in
    ivr) base="http://127.0.0.1:8092/api/v1/tenants/$TA/ivr"; aud=ivr-studio ;;
    acd) base="http://127.0.0.1:8093/api/v1/tenants/$TA"; aud=acd ;;
  esac
  tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin -aud "$aud")
  curl -s -o "$WORK/api.body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "$base$2" > "$WORK/api.status"
  cat "$WORK/api.body"
}

sipp_() { sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name (a tenant phone, background)
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -m 1 -p "$2" -mp "$3" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1 &
}

# Each SIPp DTMF capture has a fixed RTP timestamp; give every key its own (see phase1f_test.sh).
dtmf_pcap() {
  python3 - "$1" "$2" "$3" <<'PY'
import struct, sys
src, dst, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
d = bytearray(open(src, "rb").read())
o, first = 24, None
while o + 16 <= len(d):
    incl = struct.unpack_from("<I", d, o + 8)[0]
    p = o + 16
    rtp = p + 14 + (d[p + 14] & 15) * 4 + 8   # Ethernet, IPv4, UDP
    seq = struct.unpack_from(">H", d, rtp + 2)[0]
    first = seq if first is None else first
    struct.pack_into(">HI", d, rtp + 2, (10000 + 100 * n + seq - first) & 0xFFFF, 200000 + 16000 * n)
    o = p + incl
open(dst, "wb").write(d)
PY
}

# Phone 1001 dials a number and presses keys: name number mode(bye|wait) hold_ms token...
#   token: a key (0-9, *, #) or wN = pause N ms. bye: hang up after hold_ms; wait: the appliance must hang up
#   within hold_ms.
phone_call() {
  local name=$1 num=$2 mode=$3 hold=$4; shift 4
  local x="$WORK/$name.xml" t k gap=0 i=0
  sed '/^  <nop>/,$d' "$SC/uac_auth.xml" > "$x"     # up to and with the ACK of the answered call
  for t in "$@"; do
    case "$t" in
      w*) echo "  <pause milliseconds=\"${t#w}\"/>" >> "$x"; gap=0 ;;
      *) k=$t; [ "$k" = "#" ] && k=pound; [ "$k" = "*" ] && k=star
         [ $gap = 1 ] && echo "  <pause milliseconds=\"450\"/>" >> "$x"
         i=$((i + 1))
         dtmf_pcap "$PCAPS/dtmf_2833_$k.pcap" "$WORK/$name.key$i.pcap" "$i"
         echo "  <nop><action><exec play_pcap_audio=\"$WORK/$name.key$i.pcap\"/></action></nop>" >> "$x"
         gap=1 ;;
    esac
  done
  if [ "$mode" = bye ]; then
    echo "  <pause milliseconds=\"$hold\"/>" >> "$x"
    sed -n '/^  <pause\/>/,$p' "$SC/uac_auth.xml" | sed '1d' >> "$x"   # the BYE and its 200, to the end
  else
    cat >> "$x" <<X
  <recv request="BYE" timeout="$hold"/>
  <send>
    <![CDATA[
      SIP/2.0 200 OK
      [last_Via:]
      [last_From:]
      [last_To:]
      [last_Call-ID:]
      [last_CSeq:]
      Content-Length: 0

    ]]>
  </send>
</scenario>
X
  fi
  sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$x" -s "$num" -au 1001 -ap "$(pw $A 1001)" \
    -key from_user 1001 -key domain "$A" -m 1 -p 25091 -mp 27091 -timeout 100s -timeout_error \
    -trace_msg -message_file "$WORK/$name.msg" >/dev/null 2>&1
}
ivr_events() {  # after_seq -> one line per zc.ivr.call.* event: type node outcome target number
  zc collect ZC_IVR "$1" | jq -r 'select(.event.type | startswith("zc.ivr.call.")) |
    [(.event.type | sub("zc.ivr.call."; "")), (.event.data.node_id // "-"), (.event.data.outcome // "-"),
     (.event.data.target // "-"), (.event.data.number // "-")] | join(" ")'
}
ended() { grep '^ended ' <<<"$1" | tail -1 | cut -d' ' -f1-4; }
visited() { grep '^node ' <<<"$1" | awk '{print $2}' | paste -sd, -; }
plan() { sudo cat "$GEN/dialplan/$A.xml" 2>/dev/null; }
wait_plan() {  # grep -E pattern seconds: the tenant dial plan contains it
  local i; for i in $(seq 1 "$2"); do plan | grep -qE "$1" && return 0; sleep 1; done; return 1
}
wait_flow() {  # flow_id seconds: the provisioner wrote the runtime file
  local i; for i in $(seq 1 "$2"); do sudo test -s "$GEN/ivr/$1.json" && return 0; sleep 1; done; return 1
}

# ---------------------------------------------------------------------------------------------- setup
silence_wav() {  # 1 s of 8 kHz silence, base64 (no music, no voice)
  python3 -c 'import base64, io, wave
b = io.BytesIO(); w = wave.open(b, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b"\0\0" * 8000); w.close()
print(base64.b64encode(b.getvalue()).decode())'
}

flow_json() {
  jq -n -c '
    def pr($en; $rec): {say: {en: $en}, audio: {ar: $rec}};
    def menu($id; $p; $opts): {id: $id, type: "collect_dtmf", mode: "menu", prompt: $p, min_digits: 1, max_digits: 1,
                               timeout_ms: 3000, max_attempts: 3, on_failure: "bye_fail", options: $opts};
    def bye($id): {id: $id, type: "hangup"};
    {schema_version: "zenconnect.ivr/v1", name: "l1 tree", languages: ["en", "ar"], default_language: "en",
     start: "answer", emergency: {pack: "default", numbers: ["112", "999"], destination: "112"},
     schedules: {hours: {timezone: "Asia/Dubai", weekly: [{days: ["mon","tue","wed","thu","fri","sat","sun"], open: "00:00", close: "23:59"}]}},
     nodes: [
       {id: "answer", type: "answer", next: "language"},
       (menu("language"; pr("For English press 1."; "l1-language"); {"1": {next: "hours", set: {language: "en"}}, "2": {next: "hours", set: {language: "ar"}}})
          + {max_attempts: 2, on_no_input: "hours", on_invalid: "hours"}),
       {id: "hours", type: "condition", branches: [{when: {schedule: "hours", is: "open"}, next: "main"},
                                                   {when: {schedule: "hours", is: "holiday"}, next: "bye_holiday"}], else: "bye_closed"},
       (menu("main"; pr("Main menu. Sales 1, queue 2, goodbye 9."; "l1-main"); {"1": {next: "sales"}, "2": {next: "to_queue"}, "9": {next: "bye_main"}})
          + {no_input_prompt: pr("We did not hear a key."; "l1-noinput"), invalid_prompt: pr("That key is not an option."; "l1-invalid"),
             max_no_input: 2, on_no_input: "bye_noinput", on_invalid: "bye_invalid"}),
       (menu("sales"; pr("Sales. Press 1 to finish, star to go back."; "l1-sales"); {"1": {next: "bye_sales"}, "*": {next: "main"}})),
       {id: "to_queue", type: "route", target: {kind: "queue", queue: "8001"}, timeout_s: 30, use_queue_overflow: true, on_failure: "bye_fail"},
       bye("bye_main"), bye("bye_sales"), bye("bye_noinput"), bye("bye_invalid"), bye("bye_holiday"), bye("bye_closed"), bye("bye_fail")]}'
}

cleanup_rows() {
  local old
  for n in 8000 8050; do api ivr DELETE "/numbers/$n" >/dev/null; done
  for old in $(admin_sql "SELECT id FROM ivr_flows WHERE tenant_id = '$TA' AND name LIKE 'l1 %'"); do api ivr DELETE "/flows/$old" >/dev/null; done
  for old in $(admin_sql "SELECT id FROM acd_queues WHERE tenant_id = '$TA' AND name = 'l1_q'"); do api acd DELETE "/queues/$old" >/dev/null; done
}

setup() {
  cleanup_rows
  local wav p; wav=$(silence_wav)
  for p in l1-language l1-main l1-noinput l1-invalid l1-sales; do
    api ivr PUT "/prompts/$p/ar" "{\"audio_base64\":\"$wav\",\"description\":\"phase1l silence\"}" >/dev/null
  done
  FLOW=$(api ivr POST /flows "$(flow_json | jq -c '{name: "l1 tree", definition: .}')" | jq -r '.id // empty')
  local pub; pub=$(api ivr POST "/flows/$FLOW/publish" '{"version":1}' | jq -r '.published_version // .version // empty')
  info "flow $FLOW published: ${pub:-no, $(head -c 400 "$WORK/api.body")}"
  QUEUE=$(api acd POST /queues '{"name":"l1_q","display_name":"l1 queue","number":"8001","max_wait_seconds":6,
                                 "sla_seconds":20,"overflow":{"type":"extension","value":"1002"}}' | jq -r '.id // empty')
  info "queue l1_q (8001): ${QUEUE:-not created: $(head -c 300 "$WORK/api.body")}"
  wait_flow "$FLOW" 30 || info "flow file not written yet"
}

warm_up() {  # the first call of a new flow version waits for its English say prompts to be rendered
  api ivr PUT /numbers/8000 "{\"flow_id\":\"$FLOW\",\"name\":\"l1 main menu\"}" >/dev/null
  wait_plan 'ivr_number_8000' 30 || { info "8000 not in the dial plan for the warm-up call"; return; }
  phone_call warm 8000 bye 15000
  info "warm-up call to 8000 rc=$?"
}

# ---------------------------------------------------------------------------------------------- checks
check_numbers() {
  local a b c d
  a=$(api ivr PUT /numbers/8000 "{\"flow_id\":\"$FLOW\",\"name\":\"l1 main menu\"}" | jq -r '.number // empty'); local s1; s1=$(cat "$WORK/api.status")
  b=$(api ivr PUT /numbers/8050 "{\"flow_id\":\"$FLOW\",\"start_node\":\"sales\",\"language\":\"ar\"}" | jq -r '.language // empty'); local s2; s2=$(cat "$WORK/api.status")
  c=$(api ivr PUT /numbers/8001 "{\"flow_id\":\"$FLOW\"}" | jq -r '.code // empty'); local s3; s3=$(cat "$WORK/api.status")
  d=$(api ivr PUT /numbers/1002 "{\"flow_id\":\"$FLOW\"}" | jq -r '.code // empty'); local s4; s4=$(cat "$WORK/api.status")
  wait_plan 'ivr_number_8050' 30; local w=$?
  info "PUT 8000 -> $s1, 8050 (sales, ar) -> $s2/$b, 8001 (queue) -> $s3 $c, 1002 (extension) -> $s4 $d; dial plan rendered: $([ $w = 0 ] && echo yes || echo no)"
  if [[ "$s1" =~ ^20[01]$ ]] && [ "$s2" = 201 ] && [ "$b" = ar ] && [ "$s3" = 409 ] && [ "$c" = number_in_use ] && [ "$s4" = 409 ] && [ $w = 0 ]; then
    pass numbers "IVR numbers 8000 and 8050 saved next to queue 8001; 8001 and extension 1002 refused (one number space)"
  else fail numbers "8000=$s1 8050=$s2/$b 8001=$s3/$c 1002=$s4/$d rendered=$w"; fi
}

check_precedence() {
  local order; order=$(plan | grep -oE '<extension name="(ivr_number_80[0-9]{2}|acd_queue|local_extension[a-z_]*|zx_1001)"' | sed -E 's/.*name="([^"]+)"/\1/' | paste -sd, -)
  info "dial plan order: $order"
  if [[ "$order" == ivr_number_8000,ivr_number_8050,acd_queue,* ]]; then
    pass precedence "IVR numbers render above the 8000-8099 queue catch-all, phones after it"
  else fail precedence "order: $order"; fi
}

check_dial_8000() {
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call d8 8000 wait 40000 w2500 1 w3000 1 w3000 '*' w3000 9   # English, sales, back, goodbye
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  local num; num=$(grep '^started ' <<<"$ev" | tail -1 | awk '{print $5}')
  info "1001 rc=$rc; started on number ${num:-?}; nodes: $(visited "$ev"); $(ended "$ev")"
  if [ $rc -eq 0 ] && [ "$num" = 8000 ] && [[ "$(visited "$ev")" == answer,language,hours,main,sales,main,bye_main ]]; then
    pass dial_8000 "1001 dials IVR number 8000 (inside the queue range): language menu, hours, main, nested sales, * back, 9 goodbye"
  else fail dial_8000 "rc=$rc number=$num nodes=$(visited "$ev") $(ended "$ev")"; fi
}

check_submenu_ar() {
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call sa 8050 wait 30000 w2500 1
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  local ar; ar=$("${DC[@]}" logs --since 1m freeswitch 2>&1 | grep -c "/ar/l1-sales.wav")
  info "1001 rc=$rc; nodes: $(visited "$ev"); FreeSWITCH log lines with the Arabic sales recording: $ar"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == sales,bye_sales ]]; then
    pass submenu_ar "8050 starts the same flow at its sales submenu (Arabic): 1 -> bye_sales"
  else fail submenu_ar "rc=$rc nodes=$(visited "$ev")"; fi
}

check_retries_invalid() {
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call ri 8000 wait 60000 w2500 1 w3000 7 w5000 7 w5000 7
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "1001 rc=$rc; nodes: $(visited "$ev")"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == answer,language,hours,main,bye_invalid ]]; then
    pass retries_invalid "three invalid keys at the main menu (invalid prompt between) -> on_invalid"
  else fail retries_invalid "rc=$rc nodes=$(visited "$ev")"; fi
}

check_retries_noinput() {
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call rn 8000 wait 60000 w2500 1   # then silence: two no-input attempts (max_no_input 2)
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "1001 rc=$rc; nodes: $(visited "$ev")"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == answer,language,hours,main,bye_noinput ]]; then
    pass retries_noinput "silence twice at the main menu (no-input prompt between) -> on_no_input"
  else fail retries_noinput "rc=$rc nodes=$(visited "$ev")"; fi
}

check_override() {
  local until; until=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
  api ivr PUT /numbers/8000/override "{\"mode\":\"holiday\",\"until\":\"$until\",\"reason\":\"phase1l\"}" >/dev/null
  local st; st=$(cat "$WORK/api.status")
  wait_plan 'zc_ivr_override=holiday' 30; local w=$?
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call ov 8000 wait 30000 w2500 1
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  api ivr DELETE /numbers/8000/override >/dev/null
  info "override PUT $st, rendered: $([ $w = 0 ] && echo yes || echo no); 1001 rc=$rc; nodes: $(visited "$ev")"
  if [ "$st" = 200 ] && [ $w = 0 ] && [ $rc -eq 0 ] && [[ "$(visited "$ev")" == answer,language,hours,bye_holiday ]]; then
    pass override "holiday override on number 8000 (until $until) beats open hours, without republishing"
  else fail override "put=$st rendered=$w rc=$rc nodes=$(visited "$ev")"; fi
  local i; for i in $(seq 1 30); do plan | grep -q 'zc_ivr_override=holiday' || return 0; sleep 1; done
  info "override not cleared in the dial plan after 30 s"
}

check_queue() {
  reg_ready 1002 25092 || { fail queue "1002 could not register"; return; }
  uas uas_answer.xml 25092 27092 q_1002; local u=$!
  local q0; q0=$(zc last-seq ZC_QUEUE 2>/dev/null || echo 0)
  sipp_ -sf "$SC/uac_auth.xml" -s 8001 -au 1001 -ap "$(pw $A 1001)" -key from_user 1001 -key domain "$A" \
    -key pcap "$PCAPS/g711a.pcap" -d 12000 -m 1 -p 25091 -mp 27091; local rc=$?
  wait $u; local ru=$?
  local ov; ov=$(zc collect ZC_QUEUE "$q0" 2>/dev/null | jq -r 'select(.event.type == "zc.queue.contact.overflowed") | "\(.event.data.reason) \(.event.data.target.type):\(.event.data.target.value)"' | tail -1)
  info "1001 -> 8001 rc=$rc; 1002 rc=$ru; queue overflow event: ${ov:-none}"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && [ "$ov" = "max_wait extension:1002" ]; then
    pass queue "8001 (not an IVR number) reaches ACD queue l1_q; after its 6 s wait it overflows to extension 1002, which answers"
  else fail queue "caller=$rc 1002=$ru overflow=$ov"; fi
}

check_ivr_to_queue() {
  reg_ready 1002 25092 || { fail ivr_to_queue "1002 could not register"; return; }
  uas uas_answer.xml 25092 27092 iq_1002; local u=$!
  local s0; s0=$(zc last-seq ZC_IVR)
  phone_call iq 8000 bye 12000 w2500 1 w3000 2
  local rc=$?
  wait $u; local ru=$?
  local ev; ev=$(ivr_events "$s0")
  info "1001 rc=$rc; 1002 rc=$ru; $(ended "$ev")"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && [ "$(ended "$ev")" = "ended to_queue routed queue:8001" ]; then
    pass ivr_to_queue "menu 2 -> queue 8001 by number (use_queue_overflow) -> queue overflow -> extension 1002 answers"
  else fail ivr_to_queue "caller=$rc 1002=$ru $(ended "$ev")"; fi
}

setup
warm_up
for c in "${CHECKS[@]}"; do "check_$c"; done
cleanup_rows
[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"
echo
echo "== Phase 1l summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
