#!/usr/bin/env bash
# ZenConnect Phase 1e: SIP trunks and DID numbers (ADR 0014), against SIPp acting as the carrier.
#   tests/phase1e_test.sh              all checks
#   tests/phase1e_test.sh register     selected checks (setup and cleanup always run)
# Trunks (tenant acme, created here and removed at the end; a dev "lab-carrier" trunk is removed too):
#   e1-default  register mode, carrier registrar/UAS on SIP_IP:5095, default outbound, caller ID trunk_number
#   e1-ip       ip mode, inbound_cidrs 127.0.0.2/32, carrier UAS on 127.0.0.2:5097, dial prefix 9,
#               caller ID extension, max_channels 1
# The recording check (ADR 0021) needs the recordings service running (services/recordings in compose).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1e.XXXXXX); chmod 755 "$WORK"
REG_PID=
cleanup_jobs() { [ -n "$REG_PID" ] && sudo kill "$REG_PID" 2>/dev/null; sudo pkill -f "^sipp .*-p 5095( |$)" 2>/dev/null; sleep 0.3; true; }
trap 'cleanup_jobs; sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
TRUNK_NUMBER=+97145550000
DID_EXT=+97145551001; DID_QUEUE=+97145551002; DID_VM=+97145551003; DID_IP=+97145551004

ALL=(register wrong_password did_extension did_queue did_voicemail did_refused outbound_default outbound_dial
     outbound_prefix max_channels ip_cidr recording)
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
pub() { zc publish "zc.$TA.pbx.$1" "$2" >/dev/null; }   # trunk.created {"trunk_id":..} etc.

sipp_() { sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name [extra] (a tenant phone, background)
  local sf=$1 port=$2 mport=$3 name=$4; shift 4
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -m 1 -p "$port" -mp "$mport" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$name.msg" "$@" >/dev/null 2>&1 &
}
uac() {  # from dest port mport hold_ms (a tenant phone calling through the edge)
  sipp_ -sf "$SC/uac_auth.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" -key from_user "$1" -key domain "$A" \
    -key pcap "$PCAP" -d "$5" -m 1 -p "$3" -mp "$4"
}
# the carrier calling in: did from_ip from_port name [hold_ms] -> rc; final code in $WORK/<name>.code
carrier_call() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac.xml" -s "$1" -i "$2" -p "$3" -mp $(( $3 + 21000 )) \
    -key pcap "$PCAP" -d "${5:-4000}" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$4.msg" 2>/dev/null | tail -1 | awk '{print $2}' > "$WORK/$4.code"
  return $rc
}
# the carrier answering an outbound call: ip port name [calls] (background, sets CAR)
carrier_uas() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -i "$1" -p "$2" -mp $(( $2 + 22000 )) -rtp_echo \
    -m "${4:-1}" -timeout 45s -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1 &
  CAR=$!
  sleep 0.5
}
invites() { sudo awk '/^INVITE sip:/{print $2} /^From:/{if (f) print "  from " $0; f=0} /^INVITE sip:/{f=1}' "$WORK/$1.msg" 2>/dev/null; }
events_since() { zc collect ZC_CALL "$1"; }
stop_registrar() { cleanup_jobs; REG_PID=; sleep 0.3; }
status_of() { admin_sql "SELECT state || '|' || coalesce(last_error, '') FROM sip_trunk_status WHERE trunk_id = '$1'"; }
wait_status() {  # trunk state seconds
  local i st; for i in $(seq 1 "$3"); do st=$(status_of "$1"); [ "${st%%|*}" = "$2" ] && break; sleep 1; done; echo "$st"
}
ACD=http://127.0.0.1:8093/api/v1/tenants
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
acd_api() {
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin,supervisor -aud acd)
  curl -s -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "$ACD/$TA$2"
}

# ---------------------------------------------------------------------------------------------- setup
PASS1=$(head -c 15 /dev/urandom | base64 | tr -d '/+=')   # never printed
setup() {
  cleanup_jobs   # any carrier registrar already on 5095 (e.g. a dev lab-carrier) would answer with its own password
  "${DC[@]}" start acd >/dev/null 2>&1
  local old; for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name LIKE 'e1-%' OR name = 'lab-carrier'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 LIKE '+9714555100%'" >/dev/null
  if [ -n "$(app_tx "$TA" "SELECT id FROM sip_trunks WHERE is_default_outbound")" ]; then
    echo "acme already has a default outbound trunk that is not a test trunk; refusing to change it" >&2; exit 2
  fi
  T1=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode,
        caller_id_number, is_default_outbound) VALUES ('$TA', 'e1-default', '$IP', 5095, 'udp', 'register', 'e1user', true,
        'trunk_number', '$TRUNK_NUMBER', true) RETURNING id")
  app_tx "$TA" "SELECT set_trunk_secret('$T1', '$PASS1', NULL)" >/dev/null
  T2=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode,
        outbound_prefix, max_channels) VALUES ('$TA', 'e1-ip', '127.0.0.2', 5097, 'udp', 'ip', false, '{127.0.0.2/32}', 'extension',
        '9', 1) RETURNING id")
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, target_type, target_value) VALUES
        ('$TA', '$DID_EXT', 'extension', '1001'), ('$TA', '$DID_QUEUE', 'queue', '8051'), ('$TA', '$DID_VM', 'voicemail', '1005'),
        ('$TA', '$DID_IP', 'extension', '1001')" >/dev/null
  app_tx "$TA" "UPDATE did_numbers SET trunk_id = '$T2' WHERE e164 = '$DID_IP'" >/dev/null
  # the carrier's registrar (it also checks the digest), until the outbound checks need 5095 for calls
  sudo timeout 600 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -i "$IP" -p 5095 \
    -key user e1user -key pass "$PASS1" -m 100000 -l 50 -timeout 600s >/dev/null 2>&1 &
  REG_PID=$!
  pub trunk.created "{\"trunk_id\":\"$T1\"}"; pub trunk.created "{\"trunk_id\":\"$T2\"}"
  pub did.created "{\"did_id\":null,\"e164\":\"$DID_EXT\"}"
  local i; for i in $(seq 1 30); do
    [ "$(admin_sql "SELECT count(*) FROM kamailio_trunk_address WHERE tag IN ('$T1', '$T2')")" -ge 3 ] && \
      fs "sofia status gateway zt_$T2" | grep -q "^Name" && break
    sleep 1
  done
  info "trunks e1-default=$T1 e1-ip=$T2; edge rows: $(admin_sql "SELECT count(*) FROM kamailio_trunk_address")"
}
teardown() {
  cleanup_jobs; REG_PID=
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 LIKE '+9714555100%'" >/dev/null
  app_tx "$TA" "DELETE FROM sip_trunks WHERE name LIKE 'e1-%'" >/dev/null
  pub trunk.deleted "{\"trunk_id\":\"$T1\"}"; pub trunk.deleted "{\"trunk_id\":\"$T2\"}"
  "${DC[@]}" start acd >/dev/null 2>&1
}

# ---------------------------------------------------------------------------------------------- checks
check_register() {
  local st gw; st=$(wait_status "$T1" up 40)
  gw=$(fs "sofia status gateway zt_$T1" | awk '/^State/{print $2}')
  local rows; rows=$(admin_sql "SELECT ip_addr || '/' || mask || ':' || port FROM kamailio_trunk_address WHERE tag = '$T1'")
  info "e1-default: sip_trunk_status '$st', gateway $gw, edge trusts $rows"
  if [ "${st%%|*}" = up ] && [ "$gw" = REGED ] && [ "$rows" = "$IP/32:5095" ]; then
    pass register "register-mode trunk registers with the carrier through the edge (digest checked by the carrier); status up; edge trusts the carrier"
  else fail register "status=$st gateway=$gw rows=$rows"; fi
}

check_wrong_password() {
  app_tx "$TA" "SELECT set_trunk_secret('$T1', 'wrong-$RANDOM', NULL)" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$T1\"}"
  local bad; bad=$(wait_status "$T1" failed 40)
  app_tx "$TA" "SELECT set_trunk_secret('$T1', '$PASS1', NULL)" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$T1\"}"
  local good; good=$(wait_status "$T1" up 40)
  info "wrong password: '$bad'; restored: '$good'"
  if [ "$bad" = "failed|403 Forbidden from carrier" ] && [ "${good%%|*}" = up ]; then
    pass wrong_password "wrong password -> status failed '403 Forbidden from carrier'; right password -> up again"
  else fail wrong_password "bad=$bad good=$good"; fi
}

check_did_extension() {
  stop_registrar   # port 5095 is the carrier sending calls now
  reg_ready 1001 25081 || { fail did_extension "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 e_1001; local u=$!
  local seq0; seq0=$(zc last-seq ZC_CALL)
  carrier_call "$DID_EXT" "$IP" 5095 did_ext 3000; local rc=$?
  wait $u; local ru=$?
  sleep 1
  local ev; ev=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.ended") | .event.data | {direction, destination_number, extensions, hangup_cause}' | tail -1)
  info "carrier -> $DID_EXT: carrier rc=$rc ($(cat "$WORK/did_ext.code")), 1001 answered rc=$ru; call.ended $ev"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && jq -e '.direction == "inbound" and (.extensions | index("1001"))' <<<"$ev" >/dev/null; then
    pass did_extension "carrier call to DID $DID_EXT (no credentials) rings extension 1001; call events say direction inbound"
  else fail did_extension "carrier=$rc 1001=$ru ev=$ev"; fi
}

check_did_queue() {
  stop_registrar   # port 5095 is the carrier sending calls now
  local agent q; agent=$(acd_api GET /agents | jq -r '.items[] | select(.extension == "1001") | .id')
  q=$(acd_api GET /queues | jq -r '.items[] | select(.number == "8051") | .id')
  [ -n "$agent" ] && [ -n "$q" ] || { fail did_queue "ACD agent 1001 / queue 8051 missing (run phase1d first)"; return; }
  acd_api PUT "/agents/$agent/state" '{"state":"available"}' >/dev/null
  reg_ready 1001 25081 || { fail did_queue "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 q_1001; local u=$!
  local seq0; seq0=$(zc last-seq ZC_CALL)
  carrier_call "$DID_QUEUE" "$IP" 5095 did_queue 4000; local rc=$?
  wait $u; local ru=$?
  sleep 1
  acd_api PUT "/agents/$agent/state" '{"state":"logged_out"}' >/dev/null
  local b; b=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.bridged") | .event.data | {extension, queue_id}' | tail -1)
  info "carrier -> $DID_QUEUE: carrier rc=$rc, agent 1001 rc=$ru; call.bridged $b"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && jq -e --arg q "$q" '.extension == "1001" and .queue_id == $q' <<<"$b" >/dev/null; then
    pass did_queue "carrier call to DID $DID_QUEUE enters queue 8051 and the ACD bridges agent 1001"
  else fail did_queue "carrier=$rc agent=$ru bridged=$b"; fi
}

check_did_voicemail() {
  stop_registrar   # port 5095 is the carrier sending calls now
  local seq0; seq0=$(zc last-seq ZC_CALL)
  carrier_call "$DID_VM" "$IP" 5095 did_vm 3000; local rc=$?
  sleep 1
  local ev; ev=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.ended") | .event.data | {direction, destination_number}' | tail -1)
  info "carrier -> $DID_VM: carrier rc=$rc; call.ended $ev"
  if [ $rc -eq 0 ] && jq -e '.destination_number == "*991005" and .direction == "inbound"' <<<"$ev" >/dev/null; then
    pass did_voicemail "carrier call to DID $DID_VM is answered by voicemail box 1005"
  else fail did_voicemail "carrier=$rc ev=$ev"; fi
}

check_did_refused() {
  stop_registrar   # port 5095 is the carrier sending calls now
  carrier_call "+97145559999" "$IP" 5095 unknown; local c1; c1=$(cat "$WORK/unknown.code")
  carrier_call "1001" "$IP" 5095 internal; local c2; c2=$(cat "$WORK/internal.code")
  carrier_call "$DID_EXT" 127.0.0.3 5099 untrusted; local c3; c3=$(cat "$WORK/untrusted.code")
  app_tx "$TA" "UPDATE did_numbers SET enabled = false WHERE e164 = '$DID_VM'" >/dev/null; pub did.updated "{\"did_id\":null,\"e164\":\"$DID_VM\"}"
  sleep 4
  carrier_call "$DID_VM" "$IP" 5095 disabled; local c4; c4=$(cat "$WORK/disabled.code")
  app_tx "$TA" "UPDATE did_numbers SET enabled = true WHERE e164 = '$DID_VM'" >/dev/null; pub did.updated "{\"did_id\":null,\"e164\":\"$DID_VM\"}"
  info "unknown DID: $c1; carrier to internal 1001: $c2; untrusted source 127.0.0.3: $c3; disabled DID: $c4"
  if [ "$c1" = 404 ] && [ "$c2" = 404 ] && [ "$c3" = 407 ] && [ "$c4" = 403 ]; then
    pass did_refused "unknown DID 404; the carrier cannot reach internal 1001 (404); an untrusted source is challenged like a phone (407); disabled DID 403"
  else fail did_refused "unknown=$c1 internal=$c2 untrusted=$c3 disabled=$c4"; fi
}

check_outbound_default() {
  stop_registrar   # 5095 now answers calls
  carrier_uas "$IP" 5095 out_default
  uac 1000 "+441632960001" 25062 26000 3000; local ra=$?
  wait $CAR; local rc=$?
  local inv; inv=$(invites out_default | tr '\n' ' ')
  info "1000 -> +441632960001: caller rc=$ra, carrier rc=$rc; carrier got: $inv"
  if [ $ra -eq 0 ] && [[ "$inv" == *"sip:+441632960001@"* ]] && [[ "$inv" == *"<sip:$TRUNK_NUMBER@"* ]]; then
    pass outbound_default "extension 1000 dials +441632960001: out through the default trunk, caller ID $TRUNK_NUMBER (trunk_number)"
  else fail outbound_default "caller=$ra carrier=$rc inv=$inv"; fi
}

check_outbound_dial() {
  app_tx "$TA" "UPDATE sip_trunks SET caller_id_mode = 'passthrough' WHERE id = '$T1'" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$T1\"}"
  sleep 4
  carrier_uas "$IP" 5095 out_dial
  local c; c=$(cat /proc/sys/kernel/random/uuid)
  local r; r=$(zc request "zc.$TA.call.cmd.dial" "{\"call_id\":\"$c\",\"to_number\":\"+441632960004\",\"caller_id_number\":\"+97145557777\",\"ring_timeout_seconds\":15,\"on_answer\":{\"type\":\"queue\",\"value\":\"8052\",\"max_wait_seconds\":1,\"on_timeout\":{\"type\":\"hangup\"}}}")
  wait $CAR; local rc=$?
  app_tx "$TA" "UPDATE sip_trunks SET caller_id_mode = 'trunk_number' WHERE id = '$T1'" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$T1\"}"
  local inv; inv=$(invites out_dial | tr '\n' ' ')
  info "call.cmd.dial +441632960004 (passthrough): reply $r; carrier got: $inv"
  if [ "$(jq -r .ok <<<"$r")" = true ] && [[ "$inv" == *"sip:+441632960004@"* ]] && [[ "$inv" == *"<sip:+97145557777@"* ]]; then
    pass outbound_dial "call.cmd.dial to a real number goes out the default trunk (no more no_route); passthrough keeps the campaign caller ID"
  else fail outbound_dial "reply=$r inv=$inv"; fi
  sleep 3
}

check_outbound_prefix() {
  carrier_uas 127.0.0.2 5097 out_prefix
  uac 1000 "9441632960003" 25062 26000 3000; local ra=$?
  wait $CAR
  local inv; inv=$(invites out_prefix | tr '\n' ' ')
  info "1000 -> 9441632960003: caller rc=$ra; carrier (127.0.0.2:5097) got: $inv"
  if [ $ra -eq 0 ] && [[ "$inv" == *"sip:441632960003@"* ]] && [[ "$inv" == *"<sip:1000@"* ]]; then
    pass outbound_prefix "dial prefix 9 picks trunk e1-ip, strips the prefix, caller ID = the extension (1000)"
  else fail outbound_prefix "caller=$ra inv=$inv"; fi
}

check_max_channels() {
  carrier_uas 127.0.0.2 5097 out_max 2
  uac 1000 "9441632960005" 25062 26000 6000 & local a=$!
  sleep 1.5
  uac 1003 "9441632960006" 25063 26100 2000; local rb=$?
  wait $a; local ra=$?
  sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  local n; n=$(invites out_max | grep -c '^sip:')
  info "max_channels 1 on e1-ip: first call rc=$ra, second call rc=$rb; INVITEs the carrier saw: $n"
  if [ $ra -eq 0 ] && [ $rb -ne 0 ] && [ "$n" = 1 ]; then
    pass max_channels "max_channels 1: the second concurrent call on the trunk is refused (503) and never reaches the carrier"
  else fail max_channels "first=$ra second=$rb invites=$n"; fi
}

check_ip_cidr() {
  stop_registrar   # port 5095 is the carrier sending calls now
  reg_ready 1001 25081 || { fail ip_cidr "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 ip_1001; local u=$!
  carrier_call "$DID_IP" 127.0.0.2 5096 ip_in 2000; local rc=$?
  wait $u; local ru=$?
  carrier_call "$DID_IP" "$IP" 5095 ip_wrongtrunk; local c2; c2=$(cat "$WORK/ip_wrongtrunk.code")
  info "from 127.0.0.2 (e1-ip CIDR) -> $DID_IP: carrier rc=$rc, 1001 rc=$ru; same DID from the other trunk's carrier: $c2"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && [ "$c2" = 404 ]; then
    pass ip_cidr "ip-mode trunk: calls from its CIDR (127.0.0.2) reach its DID without credentials; a DID bound to it is not reachable from another trunk (404)"
  else fail ip_cidr "rc=$rc 1001=$ru other=$c2"; fi
}

# Call recording by policy (ADR 0021). With the default policy (record external calls), a DID call to an
# extension, a DID call through ACD queue 8051 and an outbound call through the default trunk each give one
# stereo WAV and one call.recording_ready, and services/recordings indexes it (ready, sha256).
rec_of() {  # seq0 -> "call_id path channels roles reason" of each recording_ready since seq0, one per line
  events_since "$1" | jq -r 'select(.event.type == "zc.call.recording_ready") | .event.data
    | "\(.call_id) \(.path) \(.channels) \((.channel_roles // []) | join(",")) \(.reason)"'
}
rec_verify() {  # label seq0 roles -> sets REC_OK=1 and prints one line
  local lines n cid path ch roles reason row size
  lines=$(rec_of "$2"); n=$(grep -c . <<<"$lines")
  read -r cid path ch roles reason <<<"$(head -1 <<<"$lines")"
  size=$("${DC[@]}" exec -T freeswitch stat -c %s "/var/lib/freeswitch/recordings/$path" </dev/null 2>/dev/null || echo 0)
  row=$(app_tx "$TA" "SELECT status || '|' || length(coalesce(sha256, '')) || '|' || reason FROM rec_recordings WHERE call_id = '$cid'")
  info "$1: recording_ready x$n call $cid channels $ch roles $roles reason $reason, file ${size} bytes, index '$row'"
  if [ "$n" = 1 ] && [ "$ch" = 2 ] && [ "$roles" = "$3" ] && [ "$reason" = policy ] && [ "${size:-0}" -gt 44 ] \
     && [ "$row" = "ready|64|policy" ]; then echo ok; else echo bad; fi
}
check_recording() {
  if [ -z "$("${DC[@]}" ps -q --status running recordings 2>/dev/null)" ]; then
    fail recording "the recordings service is not running"; return
  fi
  admin_sql "DELETE FROM rec_policies WHERE tenant_id = '$TA'" >/dev/null   # default policy
  local r1 r2 r3 s agent q
  stop_registrar
  reg_ready 1001 25081 || { fail recording "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 rec_ext; local u=$!
  s=$(zc last-seq ZC_CALL)
  carrier_call "$DID_EXT" "$IP" 5095 rec_did 4000; wait $u; sleep 3
  r1=$(rec_verify "DID -> extension 1001" "$s" customer,agent | tail -1)

  agent=$(acd_api GET /agents | jq -r '.items[] | select(.extension == "1001") | .id')
  q=$(acd_api GET /queues | jq -r '.items[] | select(.number == "8051") | .id')
  acd_api PUT "/agents/$agent/state" '{"state":"available"}' >/dev/null
  reg_ready 1001 25081 || { fail recording "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 rec_q; u=$!
  s=$(zc last-seq ZC_CALL)
  carrier_call "$DID_QUEUE" "$IP" 5095 rec_queue 5000; wait $u; sleep 3
  acd_api PUT "/agents/$agent/state" '{"state":"logged_out"}' >/dev/null
  r2=$(rec_verify "DID -> queue 8051 -> agent 1001" "$s" customer,agent | tail -1)

  carrier_uas "$IP" 5095 rec_out
  s=$(zc last-seq ZC_CALL)
  uac 1000 "+441632960001" 25062 26000 4000; wait $CAR; sleep 3
  r3=$(rec_verify "1000 -> +441632960001 (default trunk)" "$s" agent,customer | tail -1)

  if [ "$r1" = ok ] && [ "$r2" = ok ] && [ "$r3" = ok ]; then
    pass recording "default policy records a DID call to an extension, a DID call through the ACD and an outbound trunk call: one stereo file, one recording_ready and an indexed row (sha256) each"
  else fail recording "did_extension=$r1 did_queue=$r2 outbound=$r3"; fi
}

echo "ZenConnect Phase 1e tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
teardown
echo
echo "===== PHASE 1e SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
