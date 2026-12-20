#!/usr/bin/env bash
# ZenConnect Phase 1f: the IVR runtime. A DID with target ivr runs the flow published in ivr-studio on a
# live call (pbx-provisioner writes the flow file, pbx-control runs it over the event socket).
#   tests/phase1f_test.sh              all checks
#   tests/phase1f_test.sh menu_queue   selected checks (setup and cleanup always run)
# Setup (tenant acme, removed at the end): trunk f1-ip (ip mode, carrier 127.0.0.3:5099), DIDs
# +97145552001 (ivr: the test flow) and +97145552002 (ivr: a flow that is never published), a shared
# schedule "f1 hours" (open all week), and the flow "f1 menu": version 1 = examples/simple-menu.json,
# version 2 = the same menu with the shared schedule, direct dial, an input node, a variable condition,
# an http_tool to a private address, voice kal, and its sales route on the ACD queue zc_dial (8051,
# 8 s wait, then back into the flow at "busy").
# The carrier presses keys with RFC 2833 (SIPp's dtmf_2833_*.pcap).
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
WORK=$(mktemp -d /tmp/zen_p1f.XXXXXX); chmod 755 "$WORK"
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CAR_IP=127.0.0.3; CAR_PORT=5099
DID_IVR=+97145552001; DID_UNPUB=+97145552002

ALL=(publish say silence menu_queue unknown_queue direct_dial input_var http_private closed emergency unpublished)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
pw()  { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs()  { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
app_tx() {  # tenant sql -> output of the last statement only
  "${DC[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres psql -h 127.0.0.1 -U "$APP_DB_USER" -d "$POSTGRES_DB" \
    -v ON_ERROR_STOP=1 -qtAX -c "BEGIN" -c "SET LOCAL app.tenant_id = '$1'" -c "$2" -c "COMMIT" </dev/null
}
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
pub() { zc publish "zc.$TA.pbx.$1" "$2" >/dev/null; }

IVR=http://127.0.0.1:8092/api/v1/tenants
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
ivr_api() {  # method path [json] -> body; HTTP status in $WORK/ivr.status
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin -aud ivr-studio)
  curl -s -o "$WORK/ivr.body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "$IVR/$TA/ivr$2" > "$WORK/ivr.status"
  cat "$WORK/ivr.body"
}

sipp_() { sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name (a tenant phone, background)
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -m 1 -p "$2" -mp "$3" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1 &
}
carrier_call() {  # did name -> rc; final code in $WORK/<name>.code (carrier_uac.xml: answered calls hold 3 s)
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac.xml" -s "$1" -i $CAR_IP -p $CAR_PORT \
    -mp 27099 -key pcap "$PCAPS/g711a.pcap" -d 3000 -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$2.msg" >/dev/null 2>&1
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$2.msg" 2>/dev/null | tail -1 | awk '{print $2}' > "$WORK/$2.code"
  return $rc
}
# The carrier calls the IVR DID and presses keys: name mode(bye|wait) hold_ms token...
#   token: a key (0-9, *, #) sent as RFC 2833, or wN = pause N ms. mode bye: hang up after hold_ms;
#   wait: the appliance must hang up within hold_ms.
# Each SIPp DTMF capture has its own fixed RTP timestamp, so a key pressed twice looks like a
# retransmission of the first press, and a key whose capture has an older timestamp than the previous
# one looks out of date: FreeSWITCH drops both (a real phone moves the timestamp on with every press).
# Copy the capture with the timestamp and sequence set from the key's position in the call.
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

ivr_call() {
  local name=$1 mode=$2 hold=$3; shift 3
  local x="$WORK/$name.xml" t k
  sed -n '1,/^  <recv response="200" rrs="true"\/>/p' "$SC/carrier_uac.xml" > "$x"
  sed -n '/^  <recv response="200" rrs="true"\/>/,/^  <\/send>/p' "$SC/carrier_uac.xml" | tail -n +2 >> "$x"
  local gap=0 i=0   # 450 ms between keys, none after the last one (a BYE may arrive right after it)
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
    cat >> "$x" <<X
  <pause milliseconds="$hold"/>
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
  <nop next="end"/>
X
  fi
  sed -n '/^  <label id="fail"\/>/,$p' "$SC/carrier_uac.xml" >> "$x"
  sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$x" -s "$DID_IVR" -i $CAR_IP -p $CAR_PORT -mp 27099 \
    -m 1 -timeout 100s -timeout_error -trace_msg -message_file "$WORK/$name.msg" >/dev/null 2>&1
}
ivr_events() {  # after_seq -> one line per zc.ivr.call.* event: type node outcome target
  zc collect ZC_IVR "$1" | jq -r 'select(.event.type | startswith("zc.ivr.call.")) |
    [(.event.type | sub("zc.ivr.call."; "")), (.event.data.node_id // "-"), (.event.data.outcome // "-"), (.event.data.target // "-")] | join(" ")'
}
ended() { grep '^ended ' <<<"$1" | tail -1; }
visited() { grep '^node ' <<<"$1" | awk '{print $2}' | paste -sd, -; }
wait_flow() {  # flow_id jq-test seconds: the provisioner's flow file passes the test
  local i; for i in $(seq 1 "$3"); do
    sudo jq -e "$2" "$GEN/ivr/$1.json" >/dev/null 2>&1 && return 0; sleep 1
  done; return 1
}

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local old
  for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name = 'f1-ip'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 LIKE '+9714555200%'" >/dev/null
  for old in $(app_tx "$TA" "SELECT id FROM ivr_flows WHERE name LIKE 'f1 %'"); do
    ivr_api DELETE "/flows/$old" >/dev/null
  done
  for old in $(app_tx "$TA" "SELECT id FROM ivr_schedules WHERE name = 'f1 hours'"); do
    ivr_api DELETE "/schedules/$old" >/dev/null
  done
  # the say cache starts empty so the render is seen (files FreeSWITCH rendered for earlier runs)
  "${DC[@]}" exec -T freeswitch sh -c 'rm -f /var/lib/freeswitch/tts/*.wav' </dev/null
  TR=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode)
        VALUES ('$TA', 'f1-ip', '$CAR_IP', $CAR_PORT, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension') RETURNING id")
  SCHED=$(ivr_api POST /schedules '{"name":"f1 hours","timezone":"Asia/Dubai","weekly":[{"days":["mon","tue","wed","thu","fri","sat","sun"],"open":"00:00","close":"23:59"}]}' | jq -r '.id // empty')
  local ex="$ROOT/services/ivr-studio/examples/simple-menu.json"
  FLOW=$(ivr_api POST /flows "$(jq -c '{name: "f1 menu", definition: .}' "$ex")" | jq -r '.id // empty')
  local p1; p1=$(ivr_api POST "/flows/$FLOW/publish" '{"version":1}' | jq -r '.version // .published_version // empty')
  info "schedule $SCHED, flow $FLOW (version 1 = simple-menu.json published: ${p1:-no, $(head -c 300 "$WORK/ivr.body")})"
  # version 2: the same menu, plus everything the runtime checks below need
  jq -c --arg s "$SCHED" '
    .voice = {"en": "kal"}
    | .schedules.business_hours = {"ref": $s, "timezone": "Asia/Dubai", "weekly": [{"days": ["mon","tue","wed","thu","fri","sat","sun"], "open": "00:00", "close": "23:59"}]}
    | .nodes |= map(
        if .id == "main_menu" then .max_digits = 4 | .direct_dial = {"timeout_s": 15, "on_failure": "goodbye"}
          | .options["5"] = {"next": "split_menu"}
          | .options["3"] = {"next": "acct"} | .options["4"] = {"next": "lookup"}
        elif .id == "route_sales" then .target.queue = "zc_dial" | .timeout_s = 8
        else . end)
    | .nodes += [
        {"id": "split_menu", "type": "collect_dtmf", "mode": "menu", "prompt": {"say": {"en": "Press one."}},
         "min_digits": 1, "max_digits": 1, "timeout_ms": 3000, "max_attempts": 1, "options": {"1": {"next": "goodbye"}},
         "on_timeout": "silent_exit", "on_failure": "invalid_exit"},
        {"id": "silent_exit", "type": "hangup", "reason": "no_input"},
        {"id": "invalid_exit", "type": "hangup", "reason": "invalid_input"},
        {"id": "acct", "type": "collect_dtmf", "mode": "input", "prompt": {"say": {"en": "Enter your account number, then press hash."}},
         "min_digits": 4, "max_digits": 6, "timeout_ms": 6000, "terminator": "#", "max_attempts": 2, "save_as": "account",
         "next": "check_acct", "on_failure": "goodbye"},
        {"id": "check_acct", "type": "condition", "branches": [{"when": {"var": "account", "op": "eq", "value": "1234"}, "next": "vip_bye"}], "else": "goodbye"},
        {"id": "vip_bye", "type": "hangup", "reason": "vip"},
        {"id": "lookup", "type": "http_tool", "method": "GET", "url": "http://127.0.0.1:8092/healthz", "timeout_ms": 2000,
         "save_as": "lookup", "next": "http_ok", "on_error": "http_blocked"},
        {"id": "http_ok", "type": "hangup", "reason": "http_ok"},
        {"id": "http_blocked", "type": "hangup", "reason": "http_blocked"}]
    | .tests = [
        {"name": "Sales", "scenario": {"schedules": {"business_hours": "open"}, "events": [{"dtmf": "1"}]}, "expect": {"outcome": "routed", "target": "queue:zc_dial"}},
        {"name": "Closed", "scenario": {"schedules": {"business_hours": "closed"}, "events": []}, "expect": {"outcome": "hangup", "end_node": "hangup_closed"}}]
    | {definition: .}' "$ex" > "$WORK/v2.json"
  local v2; v2=$(ivr_api POST "/flows/$FLOW/versions" "$(cat "$WORK/v2.json")" | jq -r '.version // empty')
  local p2; p2=$(ivr_api POST "/flows/$FLOW/publish" "{\"version\":${v2:-0}}" | jq -r '.version // .published_version // empty')
  info "version $v2 published: ${p2:-no, $(head -c 400 "$WORK/ivr.body")}"
  UNPUB=$(ivr_api POST /flows "$(jq -c '{name: "f1 unpublished", definition: .}' "$ex")" | jq -r '.id // empty')
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description) VALUES
        ('$TA', '$DID_IVR', '$TR', 'ivr', '$FLOW', 'f1 menu'), ('$TA', '$DID_UNPUB', '$TR', 'ivr', '$UNPUB', 'f1 unpublished')" >/dev/null
  pub trunk.created "{\"trunk_id\":\"$TR\"}"; pub did.created "{\"did_id\":null,\"e164\":\"$DID_IVR\"}"
  wait_flow "$FLOW" ".version == ${v2:-0}" 30 || info "flow file for version $v2 not written yet"
  sleep 2
}

teardown() {
  ivr_api DELETE "/schedules/$SCHED/override" >/dev/null 2>&1
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 LIKE '+9714555200%'" >/dev/null
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$TR'" >/dev/null
  pub trunk.deleted "{\"trunk_id\":\"$TR\"}"
  for f in $FLOW $UNPUB; do ivr_api DELETE "/flows/$f" >/dev/null; done
  ivr_api DELETE "/schedules/$SCHED" >/dev/null
}

# ---------------------------------------------------------------------------------------------- checks
check_publish() {
  local f="$GEN/ivr/$FLOW.json" v n
  v=$(sudo jq -r '"version \(.version), \(.definition.nodes | length) nodes, schedule ref \(.definition.schedules.business_hours.ref == "'"$SCHED"'")"' "$f" 2>/dev/null)
  n=$(sudo ls "$GEN/ivr" 2>/dev/null | grep -c "$UNPUB")
  local did; did=$(sudo grep -c "zc_ivr_flow=$FLOW" "$GEN/dialplan/000_zen_trunk_in.xml")
  info "flow file: $v; unpublished flow file present: $n; DID dial plan lines with zc_ivr_flow: $did"
  if [[ "$v" == "version 2, "*"schedule ref true" ]] && [ "$n" = 0 ] && [ "$did" -ge 1 ]; then
    pass publish "published version 2 written for the runtime (shared schedule inlined); unpublished flow not written; DID -> zc_ivr"
  else fail publish "file: $v / unpublished=$n / did=$did"; fi
}

check_say() {
  local mod; mod=$(fs "module_exists mod_flite")
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call say bye 1500 w5000 0 w1000 # the welcome and menu prompts play, then 0 = route_general (no such queue)
  sleep 4
  local files; files=$("${DC[@]}" exec -T freeswitch sh -c 'ls -l /var/lib/freeswitch/tts/*.wav 2>/dev/null' </dev/null | awk '$5 > 4000' | wc -l)
  local logs; logs=$("${DC[@]}" logs --since 2m pbx-control 2>&1 | grep -c "rendered say text")
  local fslog; fslog=$("${DC[@]}" logs --since 2m freeswitch 2>&1 | grep -ci "flite")
  info "mod_flite loaded: $mod; rendered cache files > 4 kB: $files; pbx-control 'rendered say text' lines: $logs"
  if [ "$mod" = true ] && [ "$files" -ge 1 ]; then
    pass say "English say prompts spoken by flite and rendered into the cache ($files files)"
  else fail say "mod_flite=$mod files=$files logs=$logs fslog=$fslog"; fi
}

check_silence() {
  local seq ev expected rc
  for expected in silent_exit invalid_exit; do
    seq=$(zc last-seq ZC_IVR)
    if [ "$expected" = invalid_exit ]; then
      ivr_call "$expected" wait 25000 w2500 5 w4000 8
    else
      ivr_call "$expected" wait 25000 w2500 5
    fi
    rc=$?
    sleep 1
    ev=$(ivr_events "$seq")
    if [ "$rc" -ne 0 ] || [[ "$(ended "$ev")" != "ended $expected hangup -" ]]; then
      fail silence "expected $expected, rc=$rc, visited $(visited "$ev"), got $(ended "$ev")"
      return
    fi
  done
  pass silence "No digits and an invalid key reached separate exits on two SIP calls"
}

check_menu_queue() {
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call mq wait 40000 w2500 1   # sales -> queue zc_dial, 8 s, nobody answers -> back at "busy" -> hangup
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "caller rc=$rc; events: $(tr '\n' '|' <<<"$ev")"
  if [ $rc -eq 0 ] && grep -q '^ended route_sales routed queue:zc_dial$' <<<"$ev" && grep -q '^started busy' <<<"$ev" \
     && grep -q '^ended hangup_busy hangup' <<<"$ev"; then
    pass menu_queue "1 -> queue zc_dial; after its 8 s wait the ACD sent the call back into the flow at busy -> hangup_busy"
  else fail menu_queue "rc=$rc events: $(tr '\n' '|' <<<"$ev")"; fi
}

check_unknown_queue() {
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call uq wait 30000 w2500 2   # support: no such queue -> on_failure busy -> hangup_busy
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "caller rc=$rc; nodes: $(visited "$ev"); $(ended "$ev")"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == *route_support,busy,hangup_busy ]] && [[ "$(ended "$ev")" == "ended hangup_busy hangup -" ]]; then
    pass unknown_queue "2 -> queue support (unknown_queue) -> on_failure busy -> hangup_busy"
  else fail unknown_queue "rc=$rc $(visited "$ev") / $(ended "$ev")"; fi
}

check_direct_dial() {
  reg_ready 1001 25081 || { fail direct_dial "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 dd_1001; local u=$!
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call dd bye 3000 w2500 1 0 0 1
  local rc=$?
  wait $u; local ru=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "caller rc=$rc, 1001 rc=$ru; $(ended "$ev")"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && [ "$(ended "$ev")" = "ended main_menu routed extension:1001" ]; then
    pass direct_dial "1001 dialled at the menu: extension 1001 answered (direct_dial)"
  else fail direct_dial "caller=$rc 1001=$ru $(ended "$ev")"; fi
}

check_input_var() {
  local s0; s0=$(zc last-seq ZC_IVR)
  # 3 at the menu; the menu then waits 2 s for more keys (direct dial) before the account prompt
  ivr_call iv wait 30000 w2500 3 w4000 1 2 3 4 '#'
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  info "caller rc=$rc; nodes: $(visited "$ev"); $(ended "$ev")"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == *main_menu,acct,check_acct,vip_bye ]] && [[ "$(ended "$ev")" == "ended vip_bye hangup -" ]]; then
    pass input_var "3 -> input 1234# saved as account -> condition account eq 1234 -> vip_bye"
  else fail input_var "rc=$rc $(visited "$ev") / $(ended "$ev")"; fi
}

check_http_private() {
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call hp wait 30000 w2500 4
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  local refused; refused=$("${DC[@]}" logs --since 1m pbx-control 2>&1 | grep -c "refused: target is not a public address")
  info "caller rc=$rc; nodes: $(visited "$ev"); refusal log lines: $refused"
  if [ $rc -eq 0 ] && [[ "$(visited "$ev")" == *lookup,http_blocked ]] && [ "$refused" -ge 1 ]; then
    pass http_private "http_tool to 127.0.0.1 refused (not a public address) -> on_error"
  else fail http_private "rc=$rc $(visited "$ev") refused=$refused"; fi
}

check_closed() {
  ivr_api PUT "/schedules/$SCHED/override" '{"mode":"closed","reason":"phase1f"}' >/dev/null
  local st; st=$(cat "$WORK/ivr.status")
  wait_flow "$FLOW" '.definition.schedules.business_hours.override.mode == "closed"' 20; local w=$?
  local s0; s0=$(zc last-seq ZC_IVR)
  ivr_call cl wait 30000
  local rc=$?
  sleep 1
  local ev; ev=$(ivr_events "$s0")
  ivr_api DELETE "/schedules/$SCHED/override" >/dev/null
  wait_flow "$FLOW" ".definition.schedules.business_hours.override == null" 20   # open again for the next checks
  info "override PUT $st, flow file updated: $([ $w -eq 0 ] && echo yes || echo no); caller rc=$rc; nodes: $(visited "$ev")"
  if [ $rc -eq 0 ] && [ $w -eq 0 ] && [[ "$(visited "$ev")" == answer,hours_check,closed,closed_bye,hangup_closed ]]; then
    pass closed "override closed on the shared schedule -> closed branch, without republishing"
  else fail closed "put=$st file=$w rc=$rc $(visited "$ev")"; fi
}

check_emergency() {
  local s0; s0=$(zc last-seq ZC_IVR)
  local c0; c0=$(zc last-seq ZC_CALL)
  ivr_call em bye 4000 w2500 1 1 2
  sleep 2
  local ev; ev=$(ivr_events "$s0")
  local ce; ce=$(zc collect ZC_CALL "$c0" | jq -r 'select(.event.type == "zc.call.emergency") | .event.data.number' | tail -1)
  info "$(ended "$ev"); call.emergency number: ${ce:-none}"
  if [ "$(ended "$ev")" = "ended main_menu emergency 112" ] && [ -n "$ce" ]; then
    pass emergency "112 pressed at the menu goes to the emergency destination 112 (call.emergency $ce)"
  else fail emergency "$(ended "$ev") emergency=$ce"; fi
}

check_unpublished() {
  carrier_call "$DID_UNPUB" up; local rc=$?
  local code; code=$(cat "$WORK/up.code")
  local early; early=$(sudo grep -ac '^SIP/2\.0 183' "$WORK/up.msg")
  info "carrier -> $DID_UNPUB (flow never published): final $code, 183 early media: $early"
  if [ "$code" = 480 ] && [ "$early" -ge 1 ]; then
    pass unpublished "unpublished flow: early-media message, then 480 Temporarily Unavailable (no 500)"
  else fail unpublished "code=$code 183=$early rc=$rc"; fi
}

setup
for c in "${CHECKS[@]}"; do "check_$c"; done
teardown
echo
echo "== Phase 1f summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
