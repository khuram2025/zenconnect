#!/usr/bin/env bash
# ZenConnect Phase 1m: per-company feature codes, 3CX profile (migrations 048/049,
# services/pbx-provisioner/features.py, services/pbx-control/featurecodes.py), on real calls through the
# stack. Synthetic data only, no carrier, no outside numbers.
#   tests/phase1m_test.sh                  all checks
#   tests/phase1m_test.sh park hotdesk     selected checks (setup and cleanup always run)
# Setup (tenant acme, undone at the end): acme switches to the 3CX codes with company operator 1003;
# 1001 gets voicemail PIN 1111 (for hot desking); conference room 100 (synthetic organizer PIN 582913,
# participant PIN 7351) and a voicemail policy (056/057). globex keeps the ZenConnect codes.
# Phones press keys with RFC 2833 (SIPp's dtmf_2833_*.pcap).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
PCAP=/usr/share/sip-tester/g711a.pcap
PCAPS=/usr/share/sip-tester
WORK=$(mktemp -d /tmp/zen_p1m.XXXXXX); chmod 755 "$WORK"
SIPP_DEBUG=${SIPP_DEBUG:-0}
DBG="$ROOT/tests/output/phase1m-sipp"
[ "$SIPP_DEBUG" = 1 ] && mkdir -p "$DBG"

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local; G=globex.local

ALL=(defaults vm_access vm_deposit operator park unpark_empty pickup status acd hide_cid billing hotdesk hotdesk_bad_pin
     conf_collision conf_bad_pin conf_rooms vm_policy vm_operator vm_menu_operator vm_retention lunch_trip)
CONF_ORG=582913; CONF_PART=7351; CONF_ROOM=100   # synthetic
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

pw()  { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs()  { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")

sipp_() {
  if [ "$SIPP_DEBUG" = 1 ]; then
    (cd "$DBG" && sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error -trace_err "$@" >>"$DBG/sipp.out" 2>&1)
  else
    sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1
  fi
}
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name -> background; message log in $WORK/<name>.msg
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -m 1 -p "$2" -mp "$3" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1 &
}
uac() {  # from dest port mport hold_ms [extra...]: answered call, hang up after hold_ms
  local from=$1 dest=$2 port=$3 mport=$4 hold=$5; shift 5
  sipp_ -sf "$SC/uac_auth.xml" -s "$dest" -au "$from" -ap "$(pw $A "$from")" -key from_user "$from" -key domain "$A" \
    -key pcap "$PCAP" -d "$hold" -m 1 -p "$port" -mp "$mport" "$@"
}
uac_bye() {  # from dest port mport: answered call that the appliance hangs up
  sipp_ -sf "$SC/uac_wait_bye.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" -key from_user "$1" -key domain "$A" \
    -key pcap "$PCAP" -m 1 -p "$3" -mp "$4"
}
outcome() {  # from dest port mport name -> final status code of the INVITE (200 or the refusal)
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uac_outcome.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" \
    -key from_user "$1" -key domain "$A" -key pcap "$PCAP" -d 1000 -m 1 -p "$3" -mp "$4" -timeout 40s \
    -trace_msg -message_file "$WORK/$5.msg" >/dev/null 2>&1
  sudo awk '/^SIP\/2\.0 [2-6][0-9][0-9]/ && $2 != 100 && $2 != 180 && $2 != 183 && $2 != 407 { c = $2 } END { print c }' "$WORK/$5.msg" 2>/dev/null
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
keys_call() {  # name from number port mport key...: dial, wait 1.5 s, press keys, then the appliance hangs up
  local name=$1 from=$2 num=$3 port=$4 mport=$5; shift 5
  local x="$WORK/$name.xml" k i=0
  sed '/^  <nop>/,$d' "$SC/uac_auth.xml" > "$x"     # up to and with the ACK of the answered call
  echo '  <pause milliseconds="1500"/>' >> "$x"
  for k in "$@"; do
    [ "$k" = "#" ] && k=pound
    i=$((i + 1))
    dtmf_pcap "$PCAPS/dtmf_2833_$k.pcap" "$WORK/$name.key$i.pcap" "$i"
    echo "  <nop><action><exec play_pcap_audio=\"$WORK/$name.key$i.pcap\"/></action></nop>" >> "$x"
    echo '  <pause milliseconds="450"/>' >> "$x"
  done
  cat >> "$x" <<X
  <recv request="BYE" timeout="20000"/>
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
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$x" -s "$num" -au "$from" -ap "$(pw $A "$from")" \
    -key from_user "$from" -key domain "$A" -m 1 -p "$port" -mp "$mport" -timeout 40s -timeout_error \
    -trace_msg -message_file "$WORK/$name.msg" >/dev/null 2>&1
}
keys_hold_call() {  # name from number port mport hold_ms key...: dial, press keys, stay hold_ms, hang up ourselves
  local name=$1 from=$2 num=$3 port=$4 mport=$5 hold=$6; shift 6
  local x="$WORK/$name.xml" k i=0
  sed '/^  <nop>/,$d' "$SC/uac_auth.xml" > "$x"
  echo '  <pause milliseconds="1500"/>' >> "$x"
  for k in "$@"; do
    [ "$k" = "#" ] && k=pound
    [ "$k" = "*" ] && k=star
    i=$((i + 1))
    [ -f "$PCAPS/dtmf_2833_$k.pcap" ] || { info "no SIPp capture for key $k"; return 2; }
    dtmf_pcap "$PCAPS/dtmf_2833_$k.pcap" "$WORK/$name.key$i.pcap" "$i"
    echo "  <nop><action><exec play_pcap_audio=\"$WORK/$name.key$i.pcap\"/></action></nop>" >> "$x"
    echo '  <pause milliseconds="450"/>' >> "$x"
  done
  echo "  <pause milliseconds=\"$hold\"/>" >> "$x"
  sed '1,/<pause\/>/d' "$SC/uac_auth.xml" >> "$x"   # the BYE after uac_auth.xml's own <pause/>
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$x" -s "$num" -au "$from" -ap "$(pw $A "$from")" \
    -key from_user "$from" -key domain "$A" -m 1 -p "$port" -mp "$mport" -timeout 60s -timeout_error \
    -trace_msg -message_file "$WORK/$name.msg" >/dev/null 2>&1
}
digits() { echo "$1" | sed 's/./& /g'; }
scrypt_hash() {  # pin salt16 -> 056 hash (the format web-admin writes)
  python3 -c 'import base64,hashlib,sys; p,s=sys.argv[1].encode(),sys.argv[2].encode(); k=hashlib.scrypt(p,salt=s,n=16384,r=8,p=1,dklen=32); print("scrypt$16384$8$1$"+base64.b64encode(s).decode()+"$"+base64.b64encode(k).decode())' "$1" "$2"
}
pbx_request() {  # subject json -> reply (NATS request from inside pbx-control, with its credentials)
  "${DC[@]}" exec -T pbx-control python -c '
import asyncio, os, sys, nats
async def m():
    nc = await nats.connect(servers=[os.environ.get("NATS_URL", "nats://127.0.0.1:4222")], user=os.environ.get("NATS_APP_USER"), password=os.environ.get("NATS_APP_PASSWORD"))
    r = await nc.request(sys.argv[1], sys.argv[2].encode(), timeout=30)
    print(r.data.decode()); await nc.close()
asyncio.run(m())' "$1" "$2" </dev/null
}
conf_count() { fs "conference zcc-$CONF_ROOM-$A count" | tr -d '[:space:]'; }
plan() { sudo cat "$GEN/dialplan/$1.xml" 2>/dev/null; }
wait_sql() {  # sql expected seconds -> prints the last value (the expected one on success)
  local i v; for i in $(seq 1 "$3"); do v=$(admin_sql "$1"); [ "$v" = "$2" ] && { echo "$v"; return 0; }; sleep 1; done; echo "$v"; return 1
}
hash_get() {  # realm/key -> value, empty when unset (fs_cli prints "-ERR no reply" for an empty answer)
  local v; v=$(fs "hash select/$1"); [ "$v" = "-ERR no reply" ] && v=""; echo "$v"
}
status_of() {
  admin_sql "SELECT coalesce(x.manual_status, 'none') FROM sip_subscribers s LEFT JOIN extension_settings x ON x.subscriber_id = s.id
             WHERE s.tenant_id = '$TA' AND s.username = '$1'"
}

# ----------------------------------------------------------------------------------------- setup
# extension_settings rows this test creates (removed) or changes (put back) for 1001 and 1002
SAVED=""
cleanup() {
  admin_sql "DELETE FROM pbx_feature_settings WHERE tenant_id = '$TA';
             DELETE FROM pbx_hotdesk_sessions WHERE tenant_id = '$TA';
             DELETE FROM pbx_conference_rooms WHERE tenant_id = '$TA';
             DELETE FROM pbx_voicemail_retention_runs WHERE tenant_id = '$TA';
             DELETE FROM pbx_voicemail_policy WHERE tenant_id = '$TA';" >/dev/null
  [ -n "${VM_INJECTED:-}" ] && fs "vm_delete 1002@$A $VM_INJECTED" >/dev/null 2>&1
  if [ -n "$SAVED" ]; then
    admin_sql "UPDATE extension_settings x SET manual_status = v.manual_status, status_until = v.status_until, vm_pin = v.vm_pin
                 FROM json_to_recordset('$SAVED') AS v(subscriber_id bigint, manual_status text, status_until timestamptz, vm_pin text)
                WHERE x.subscriber_id = v.subscriber_id;
               DELETE FROM extension_settings x USING sip_subscribers s WHERE x.subscriber_id = s.id AND s.tenant_id = '$TA'
                  AND s.username IN ('1001', '1002')
                  AND NOT EXISTS (SELECT 1 FROM json_to_recordset('$SAVED') AS v(subscriber_id bigint) WHERE v.subscriber_id = x.subscriber_id);" >/dev/null
  fi
  for k in "zchd/1001@$A" "zchdr/1004@$A"; do fs "hash delete/$k" >/dev/null 2>&1; done
  "${DC[@]}" kill -s HUP pbx-provisioner >/dev/null 2>&1
  sudo rm -rf "$WORK"
}
trap cleanup EXIT

setup() {
  SAVED=$(admin_sql "SELECT coalesce(json_agg(json_build_object('subscriber_id', x.subscriber_id, 'manual_status', x.manual_status,
                       'status_until', x.status_until, 'vm_pin', x.vm_pin)), '[]') FROM extension_settings x
                       JOIN sip_subscribers s ON s.id = x.subscriber_id WHERE s.tenant_id = '$TA' AND s.username IN ('1001', '1002')") || return 1
  admin_sql "
    INSERT INTO pbx_feature_settings (tenant_id, profile, operator_extension) VALUES ('$TA', '3cx', '1003');
    INSERT INTO pbx_conference_rooms (tenant_id, room, name, organizer_pin_hash, participant_pin_hash, max_members)
      VALUES ('$TA', '$CONF_ROOM', 'Phase 1m room', '$(scrypt_hash $CONF_ORG 0123456789abcdef)', '$(scrypt_hash $CONF_PART fedcba9876543210)', 5);
    INSERT INTO pbx_voicemail_policy (tenant_id) VALUES ('$TA');
    INSERT INTO extension_settings (subscriber_id, tenant_id, vm_pin)
      SELECT id, tenant_id, '1111' FROM sip_subscribers WHERE tenant_id = '$TA' AND username = '1001'
      ON CONFLICT (subscriber_id) DO UPDATE SET vm_pin = '1111';" >/dev/null || return 1
  "${DC[@]}" kill -s HUP pbx-provisioner >/dev/null 2>&1
  local i
  for i in $(seq 1 30); do
    plan $A | grep -q 'zc_fc_hotdesk_login' && fs "xml_locate dialplan" 2>/dev/null | grep -q 'zc_fc_hotdesk_login' && break
    sleep 1
  done
  sleep 2  # the provisioner's reloadxml after writing
  plan $A | grep -q 'zc_fc_hotdesk_login'
}

# ----------------------------------------------------------------------------------------- checks
check_defaults() {
  local g a
  g=$(plan $G | grep -cE 'zc_fc_|zc_feature|\$\{zc_hd\}'); a=$(plan $A | grep -c 'expression="\^\\\*98\$"')
  info "globex: new feature entries=$g, *98 rendered=$(plan $G | grep -c 'expression="\^\\\*98\$"'); acme *98 rendered=$a"
  local r; r=$(outcome 1000 '*98' 25062 26000 d_98)
  if [ "$g" = 0 ] && plan $G | grep -q 'expression="\^\\\*98\$"' && [ "$a" = 0 ] && [ "$r" = 404 ]; then
    pass defaults "globex keeps the ZenConnect codes; on acme (3CX codes) *98 is no longer a code (404)"
  else fail defaults "globex new entries=$g acme *98=$a acme *98 call=$r"; fi
}

check_vm_access() {
  uac 1000 6666 25062 26000 2500; local r=$?
  info "1000 dials 6666 (voicemail): rc=$r"
  if [ $r -eq 0 ]; then pass vm_access "6666 answers with the caller's own voicemail"
  else fail vm_access "rc=$r"; fi
}

check_vm_deposit() {
  uac 1000 '*41002' 25062 26000 2500; local r=$?
  uac 1000 '*991002' 25062 26000 1500; local s=$?
  info "*41002 rc=$r; system target *991002 rc=$s"
  if [ $r -eq 0 ] && [ $s -eq 0 ]; then pass vm_deposit "*4 + extension leaves a voicemail; *99 + extension still works for IVR and transfers"
  else fail vm_deposit "*4 rc=$r *99 rc=$s"; fi
}

check_operator() {
  reg_ready 1003 25073 || { fail operator "1003 could not register"; return; }
  uas uas_answer.xml 25073 27030 op_1003; local b=$!
  sleep 0.5
  uac 1001 0 25062 26000 2000; local ra=$?
  wait $b; local rb=$?
  info "1001 (no department) dials 0 -> company operator 1003: rc caller=$ra 1003=$rb"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ]; then pass operator "0 reaches the company operator 1003 for callers without a department receptionist"
  else fail operator "rc caller=$ra 1003=$rb"; fi
}

check_park() {
  # 1000 parks itself in slot 3 (as a blind transfer to *03 would park the other party)
  # the parked caller is hung up by the appliance when the one who took the call back hangs up
  uac_bye 1000 '*03' 25062 26000 & local a=$!
  sleep 3
  local held; held=$(fs "valet_info zcslot_$A" | grep -c '>3</extension>')
  local busy; busy=$(outcome 1001 '*03' 25063 26100 pk_busy)
  uac 1002 '*13' 25064 26200 2000; local rr=$?
  sleep 1
  local after; after=$(fs "valet_info zcslot_$A" | grep -c '>3</extension>')
  wait $a; local ra=$?
  info "slot 3 held=$held; *03 again -> $busy; *13 retrieve rc=$rr; slot 3 after=$after; parked caller rc=$ra"
  if [ "$held" = 1 ] && [ "$busy" = 486 ] && [ $rr -eq 0 ] && [ "$after" = 0 ] && [ $ra -eq 0 ]; then
    pass park "*0 + slot parks (a used slot answers 486), *1 + slot takes the call back; nothing calls back by itself"
  else fail park "held=$held busy=$busy retrieve=$rr after=$after parked=$ra"; fi
}

check_unpark_empty() {
  uac_bye 1002 '*17' 25064 26200; local r=$?
  info "*17 with nothing parked: rc=$r (answered, error tone, hung up)"
  if [ $r -eq 0 ]; then pass unpark_empty "*1 + an empty slot plays an error tone and hangs up (does not park the caller)"
  else fail unpark_empty "rc=$r"; fi
}

check_pickup() {
  reg_ready 1002 25072 || { fail pickup "1002 could not register"; return; }
  uas uas_ring.xml 25072 27020 dp_1002; local b=$!
  sleep 0.5
  uac 1000 1002 25062 26000 9000 & local a=$!
  sleep 2.5
  uac_bye 1003 '*20*1002' 25063 26100; local rc=$?
  wait $a; local ra=$?; wait $b; local rb=$?
  info "1000 -> 1002 ringing; 1003 dials *20*1002: rc picker=$rc caller=$ra ringing=$rb"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ]; then pass pickup "*20* + extension picks up the call ringing there"
  else fail pickup "rc caller=$ra ringing=$rb picker=$rc"; fi
}

check_status() {
  uac_bye 1002 '*31' 25064 26200; local r1=$?
  local s1; s1=$(wait_sql "SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
                           WHERE s.tenant_id = '$TA' AND s.username = '1002'" away 8)
  local st1; st1=$(status_of 1002)
  uac_bye 1002 '*30' 25064 26200; local r2=$?
  wait_sql "SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
            WHERE s.tenant_id = '$TA' AND s.username = '1002'" available 8 >/dev/null
  local st2; st2=$(status_of 1002)
  local bad; bad=$(outcome 1999 '*31' 25065 26300 st_other)   # not an extension of acme: never reaches the code
  info "*31 rc=$r1 -> $st1; *30 rc=$r2 -> $st2; unknown caller -> ${bad:-no answer}"
  if [ $r1 -eq 0 ] && [ "$st1" = away ] && [ $r2 -eq 0 ] && [ "$st2" = available ]; then
    pass status "*3 + digit sets the caller's status (*31 away, *30 available)"
  else fail status "*31 rc=$r1 status=$st1; *30 rc=$r2 status=$st2"; fi
}

check_acd() {
  local mark; mark=$(date -u +%Y-%m-%dT%H:%M:%S)
  uac_bye 1002 '*62' 25064 26200; local r1=$?
  uac_bye 1002 '*63' 25064 26200; local r2=$?
  sleep 1
  local logs; logs=$("${DC[@]}" logs --no-color --since "$mark" pbx-control 2>/dev/null | grep -o 'feature code: 1002 queue state [a-z_]* -> [a-z_]*' | paste -sd ';' -)
  info "*62 rc=$r1, *63 rc=$r2; pbx-control: $logs"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && grep -q 'state available ->' <<<"$logs" && grep -q 'state logged_out ->' <<<"$logs"; then
    pass acd "*62 / *63 ask the ACD to log the caller in / out (queue.cmd.agent_state), with a tone for the answer"
  else fail acd "rc $r1/$r2 logs '$logs'"; fi
}

check_hide_cid() {
  reg_ready 1002 25072 || { fail hide_cid "1002 could not register"; return; }
  uas uas_answer.xml 25072 27020 hc_1002; local b=$!
  sleep 0.5
  uac 1000 '*51002' 25062 26000 2000; local ra=$?
  wait $b; local rb=$?
  local from; from=$(sudo grep -m1 -i '^From:' "$WORK/hc_1002.msg" 2>/dev/null)
  info "1000 dials *51002: rc=$ra/$rb; 1002 sees $from"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && grep -qi 'anonymous' <<<"$from" && ! grep -q '1000' <<<"$from"; then
    pass hide_cid "*5 + number calls without showing the caller's number"
  else fail hide_cid "rc=$ra/$rb From '$from'"; fi
}

check_billing() {
  reg_ready 1002 25072 || { fail billing "1002 could not register"; return; }
  local mark; mark=$(admin_sql "SELECT now()")
  uas uas_answer.xml 25072 27020 bc_1002; local b=$!
  sleep 0.5
  uac 1000 '1002**42' 25062 26000 2000; local ra=$?
  wait $b; local rb=$?
  local n; n=$(wait_sql "SELECT count(*) FROM cdrs WHERE tenant_id = '$TA' AND inserted_at >= '$mark' AND billing_code = '42'" 1 10)
  info "1000 dials 1002**42: rc=$ra/$rb; CDRs with billing code 42: $n"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ "$n" = 1 ]; then pass billing "<number>**<code> calls the number and records the billing code in the CDR"
  else fail billing "rc=$ra/$rb cdr=$n"; fi
}

check_hotdesk() {
  reg_ready 1001 25071 && reg_ready 1004 25074 && reg_ready 1002 25072 || { fail hotdesk "registration failed"; return; }
  keys_call hd_in 1004 '*77*1001' 25074 27040 1 1 1 1 '#'; local r1=$?
  local row; row=$(wait_sql "SELECT coalesce(string_agg(d.username || '>' || u.username, ','), '') FROM pbx_hotdesk_sessions h
                             JOIN sip_subscribers d ON d.id = h.desk_subscriber_id
                             JOIN sip_subscribers u ON u.id = h.user_subscriber_id WHERE h.tenant_id = '$TA'" '1004>1001' 8)
  sleep 1
  local hv; hv=$(hash_get "zchd/1001@$A")
  # a call to 1001 rings the desk phone too; 1004 answers it
  uas uas_ring.xml 25071 27010 hd_1001; local b=$!
  uas uas_answer.xml 25074 27040 hd_1004; local c=$!
  sleep 0.5
  uac 1000 1001 25062 26000 2000; local ra=$?
  wait $c; local rc=$?; wait $b 2>/dev/null
  # calls from the desk phone show 1001
  uas uas_answer.xml 25072 27020 hd_1002; local d=$!
  sleep 0.5
  uac 1004 1002 25064 26200 1500; local rd=$?
  wait $d; local re=$?
  local from; from=$(sudo grep -m1 -i '^From:' "$WORK/hd_1002.msg" 2>/dev/null)
  uac_bye 1004 '*77*' 25074 27040; local r2=$?     # answered, OK tone, hung up by the appliance
  local left; left=$(wait_sql "SELECT count(*) FROM pbx_hotdesk_sessions WHERE tenant_id = '$TA'" 0 8)
  sleep 1
  local hv2; hv2=$(hash_get "zchd/1001@$A")
  info "login rc=$r1 session=$row hash=$hv; call to 1001 answered on 1004 rc=$ra/$rc; 1004 -> 1002 From $from (rc $rd/$re); logout rc=$r2 sessions=$left hash='$hv2'"
  if [ $r1 -eq 0 ] && [ "$row" = '1004>1001' ] && [ "$hv" = 1004 ] && [ $ra -eq 0 ] && [ $rc -eq 0 ] && [ $rd -eq 0 ] \
     && grep -q 'sip:1001@' <<<"$from" && [ $r2 -eq 0 ] && [ "$left" = 0 ] && [ -z "$hv2" ]; then
    pass hotdesk "*77* + extension + PIN logs in on a desk phone: its calls show 1001, calls to 1001 ring it; *77* logs out"
  else fail hotdesk "login=$r1 row=$row hash=$hv call=$ra/$rc out=$rd/$re from='$from' logout=$r2 left=$left hash2='$hv2'"; fi
  absorb_mwi 25071
}

check_hotdesk_bad_pin() {
  reg_ready 1004 25074 || { fail hotdesk_bad_pin "1004 could not register"; return; }
  keys_call hd_bad 1004 '*77*1001' 25074 27040 9 9 9 9 '#'; local r=$?
  sleep 1
  local n; n=$(admin_sql "SELECT count(*) FROM pbx_hotdesk_sessions WHERE tenant_id = '$TA'")
  info "wrong PIN: rc=$r sessions=$n"
  if [ $r -eq 0 ] && [ "$n" = 0 ]; then pass hotdesk_bad_pin "a wrong PIN plays the error tone and logs nobody in"
  else fail hotdesk_bad_pin "rc=$r sessions=$n"; fi
}

check_conf_collision() {
  local ext7000 park g
  # rolled back whatever happens: the test never leaves an extension behind
  ext7000=$(admin_sql "BEGIN; INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b)
                       VALUES ('$TA', '7000', '$A', repeat('0', 32), repeat('0', 32)); ROLLBACK;" 2>&1 | grep -o 'conference_access' | head -1)
  park=$(admin_sql "SELECT string_agg(problem, ',') FROM pbx_feature_codes_check('$TA', '3cx', '{\"park_auto\": \"*70\"}', '1003', '{}')
                    WHERE key = 'conference_access'")
  g=$(plan $G | grep -c 'zc_fc_conference')
  info "extension 7000 on acme -> '$ext7000'; 3CX + *70 park -> $park; globex conference entries=$g"
  if [ -n "$ext7000" ] && [ "$park" = system_number ] && [ "$g" = 0 ] && plan $A | grep -q 'expression="\^\\\*07\$"' \
     && plan $A | grep -q 'expression="\^7000\$"'; then
    pass conf_collision "7000 is the conference number next to the *0/*1 slot codes; extension 7000 and the *70 park orbits are refused; globex unchanged"
  else fail conf_collision "ext7000='$ext7000' park='$park' globex=$g"; fi
}

check_conf_bad_pin() {
  keys_call cf_bad 1000 7000 25062 26000 $(digits $CONF_ROOM) '#' 1 1 1 1 1 1 '#'; local r=$?
  local n; n=$(conf_count)
  info "room $CONF_ROOM with a wrong PIN: rc=$r, members='$n'"
  if [ $r -eq 0 ] && ! [[ "$n" =~ ^[1-9] ]]; then pass conf_bad_pin "a wrong PIN plays the error tone and hangs up; nobody joins"
  else fail conf_bad_pin "rc=$r members='$n'"; fi
}

check_conf_rooms() {
  # a participant first: in the room, waiting for the organizer
  keys_hold_call cf_part 1001 7000 25061 26050 16000 $(digits $CONF_ROOM) '#' $(digits $CONF_PART) '#' & local p=$!
  sleep 7
  local n1 l1; n1=$(conf_count); l1=$(fs "conference zcc-$CONF_ROOM-$A list" | tr '\n' ' ')
  keys_hold_call cf_org 1002 7000 25064 26200 5000 $(digits $CONF_ROOM) '#' $(digits $CONF_ORG) '#' & local o=$!
  sleep 8
  local n2 l2; n2=$(conf_count); l2=$(fs "conference zcc-$CONF_ROOM-$A list" | tr '\n' ' ')
  wait $o; local ro=$?; wait $p; local rp=$?
  local dial; dial=$(plan $A | sed -n '/name="zc_conference_enter"/,/<\/extension>/p' | grep -c 'conference_set_auto_outcall\|application="bridge"\|originate')
  info "participant alone: count=$n1; with organizer: count=$n2; rc organizer=$ro participant=$rp; dial-out actions=$dial"
  info "list: $l2"
  if [ "$n1" = 1 ] && [ "$n2" = 2 ] && grep -q 'moderator' <<<"$l2" && [ $ro -eq 0 ] && [ $rp -eq 0 ] && [ "$dial" = 0 ]; then
    pass conf_rooms "7000 + room + PIN: the participant waits in the room, the organizer PIN joins as moderator; no dial-out"
  else fail conf_rooms "count $n1/$n2 rc $ro/$rp dial=$dial list='$l2'"; fi
}

check_vm_policy() {
  local q m; q=$(fs "user_data 1001@$A param vm-disk-quota" | tr -d '[:space:]')
  m=$("${DC[@]}" exec -T freeswitch grep -o 'name="min-record-len" value="[0-9]*"' /etc/freeswitch/autoload_configs/voicemail.conf.xml </dev/null)
  local gq; gq=$(fs "user_data 1001@$G param vm-disk-quota" | tr -d '[:space:]'); [ "$gq" = "-ERRnoreply" ] && gq=""
  info "acme quota=$q s (5 GB at 16 kB/s = 335544); globex quota='$gq'; $m"
  if [ "$q" = 335544 ] && [ -z "$gq" ] && grep -q 'value="2"' <<<"$m"; then
    pass vm_policy "5 GB mailbox limit on acme mailboxes only, messages under 2 seconds are not kept"
  else fail vm_policy "quota=$q globex='$gq' min='$m'"; fi
}

check_vm_operator() {
  reg_ready 1003 25073 || { fail vm_operator "1003 could not register"; return; }
  uas uas_answer.xml 25073 27030 vmop_1003; local b=$!
  sleep 0.5
  keys_hold_call vmop 1000 '*41002' 25062 26000 3000 9; local ra=$?
  wait $b; local rb=$?
  info "1000 leaves a voicemail for 1002 and presses 9: caller rc=$ra, operator 1003 rc=$rb"
  if [ $rb -eq 0 ]; then pass vm_operator "9 while leaving a message reaches the company operator 1003"
  else fail vm_operator "caller=$ra operator=$rb"; fi
}

check_vm_menu_operator() {
  reg_ready 1003 25073 || { fail vm_menu_operator "1003 could not register"; return; }
  uas uas_answer.xml 25073 27030 vmmo_1003; local b=$!
  sleep 0.5
  keys_hold_call vmmo 1000 6666 25062 26000 3000 '*' 9; local ra=$?
  wait $b; local rb=$?
  info "1000 dials 6666 and presses *9: caller rc=$ra, operator 1003 rc=$rb"
  if [ $rb -eq 0 ]; then pass vm_menu_operator "*9 in the voicemail menu (6666) reaches the company operator 1003"
  else fail vm_menu_operator "caller=$ra operator=$rb"; fi
}

check_vm_retention() {
  fs "voicemail_inject 1002@$A /usr/share/freeswitch/sounds/en/us/callie/ivr/8000/ivr-thank_you_for_calling.wav 1999 Phase1m" >/dev/null
  VM_INJECTED=$(fs "vm_list 1002@$A xml" | grep -B6 '<cid-number>1999</cid-number>' | sed -n 's/.*<uuid>\(.*\)<\/uuid>.*/\1/p' | tail -1)
  local r1 r2 left
  r1=$(pbx_request "zc.$TA.pbx.cmd.vm_retention_run" '{}')
  admin_sql "UPDATE pbx_voicemail_policy SET purge_enabled = true, purge_enabled_by = gen_random_uuid(), retention_days = 1 WHERE tenant_id = '$TA'" >/dev/null
  r2=$(pbx_request "zc.$TA.pbx.cmd.vm_retention_run" '{}')
  left=$(fs "vm_list 1002@$A xml" | grep -c "<uuid>$VM_INJECTED</uuid>")
  local rows; rows=$(admin_sql "SELECT string_agg(mode || ':' || deleted, ',' ORDER BY id) FROM pbx_voicemail_retention_runs WHERE tenant_id = '$TA'")
  info "injected $VM_INJECTED; report run: ${r1:0:160}"
  info "purge run (1 day): ${r2:0:160}; message still there: $left; runs: $rows"
  if [ -n "$VM_INJECTED" ] && grep -q '"mode": "report"' <<<"$r1" && grep -q '"mode": "purge"' <<<"$r2" && [ "$left" = 1 ] \
     && [ "$rows" = 'report:0,purge:0' ]; then
    pass vm_retention "retention only reports until deletion is turned on; with it on, a new message is kept (only older ones go)"
  else fail vm_retention "msg=$VM_INJECTED left=$left rows=$rows"; fi
  absorb_mwi 25072 2>/dev/null
}

check_lunch_trip() {
  # 063: before the company maps any digit to them, neither status is in any dial plan
  local before; before=$( (plan $A; plan $G) | grep -cE 'lunch|business_trip')
  admin_sql "UPDATE pbx_feature_settings SET status_map = '{\"3\": \"lunch\", \"4\": \"business_trip\"}' WHERE tenant_id = '$TA'" >/dev/null
  "${DC[@]}" kill -s HUP pbx-provisioner >/dev/null 2>&1
  local i; for i in $(seq 1 30); do
    plan $A | grep -q 'zc_feature_arg=business_trip' && fs "xml_locate dialplan" 2>/dev/null | grep -q 'zc_feature_arg=business_trip' && break
    sleep 1
  done
  sleep 2
  local g; g=$(plan $G | grep -cE 'lunch|business_trip')
  reg_ready 1002 25072 || { fail lunch_trip "1002 could not register"; return; }
  # *33: lunch, and calls still ring like available
  uac_bye 1002 '*33' 25064 26200; local r1=$?
  local s1; s1=$(wait_sql "SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
                           WHERE s.tenant_id = '$TA' AND s.username = '1002'" lunch 8)
  local h1; for i in $(seq 1 10); do h1=$(hash_get "zc_status/1002@$A"); [ "$h1" = lunch ] && break; sleep 1; done
  uas uas_answer.xml 25072 27020 lt_1002; local b=$!
  sleep 0.5
  uac 1000 1002 25062 26000 1500; local ra=$?
  wait $b; local rb=$?
  # *34: business trip, and calls go straight to voicemail like out of office (no ringing)
  uac_bye 1002 '*34' 25064 26200; local r2=$?
  local s2; s2=$(wait_sql "SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
                           WHERE s.tenant_id = '$TA' AND s.username = '1002'" business_trip 8)
  local h2; for i in $(seq 1 10); do h2=$(hash_get "zc_status/1002@$A"); [ "$h2" = business_trip ] && break; sleep 1; done
  local t0 t1; t0=$(date +%s%N)
  local code; code=$(outcome 1000 1002 25062 26000 lt_vm)
  t1=$(date +%s%N); local ms=$(( (t1 - t0) / 1000000 ))
  uac_bye 1002 '*30' 25064 26200; local r3=$?
  wait_sql "SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
            WHERE s.tenant_id = '$TA' AND s.username = '1002'" available 8 >/dev/null
  info "before opt-in: lunch/business_trip in dial plans=$before; globex after=$g; *33 rc=$r1 -> $s1 (hash $h1), call rang 1002 rc=$ra/$rb"
  info "*34 rc=$r2 -> $s2 (hash $h2), call answered $code after ${ms} ms (voicemail, no ring); *30 rc=$r3"
  if [ "$before" = 0 ] && [ "$g" = 0 ] && [ $r1 -eq 0 ] && [ "$s1" = lunch ] && [ "$h1" = lunch ] && [ $ra -eq 0 ] && [ $rb -eq 0 ] \
     && [ $r2 -eq 0 ] && [ "$s2" = business_trip ] && [ "$h2" = business_trip ] && [ "$code" = 200 ] && [ "$ms" -lt 6000 ] && [ $r3 -eq 0 ]; then
    pass lunch_trip "status map 3 -> lunch, 4 -> business_trip: *33 rings like available, *34 goes to voicemail like out of office; other companies unchanged"
  else fail lunch_trip "before=$before globex=$g lunch=$r1/$s1/$h1 call=$ra/$rb trip=$r2/$s2/$h2 code=$code ${ms}ms back=$r3"; fi
  absorb_mwi 25072 2>/dev/null
}

# ----------------------------------------------------------------------------------------- run
if ! setup; then
  fail setup "could not switch acme to the 3CX feature codes (dial plan not rendered)"
else
  pass setup "acme switched to the 3CX feature codes; dial plan rendered and loaded"
  for c in "${CHECKS[@]}"; do "check_$c"; done
fi
echo; echo "== Phase 1m summary =="; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
