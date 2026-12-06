#!/usr/bin/env bash
# ZenConnect Phase 1e: SIP trunks and DID numbers (ADR 0014), against SIPp acting as the carrier.
#   tests/phase1e_test.sh              all checks
#   tests/phase1e_test.sh register     selected checks (setup and cleanup always run)
# Trunks (tenant acme, created here and removed at the end; a dev "lab-carrier" trunk is removed too):
#   e1-default  register mode, carrier registrar/UAS on SIP_IP:5095, default outbound, caller ID trunk_number
#   e1-ip       ip mode, inbound_cidrs 127.0.0.2/32, carrier UAS on 127.0.0.2:5097, dial prefix 9,
#               caller ID extension, max_channels 1
#   e1-tcp, e1-tls, e1-bad, e1-silent, e1-tlsbad: transport and status checks (created by those checks)
# Dialling rules: acme's tenant_dialing (country 971, national 0, international 00, migration 020).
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

ALL=(register edge_contact wrong_password did_extension did_forms did_ring_group did_queue did_voicemail did_refused outbound_default
     outbound_forms caller_id outbound_dial outbound_prefix max_channels emergency emergency_no_trunk failover ip_cidr
     transport status_errors recording)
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
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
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
uac() {  # from dest port mport hold_ms (a tenant phone calling through the edge); final code in $WORK/uac-<dest>.code
  sipp_ -sf "$SC/uac_auth.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" -key from_user "$1" -key domain "$A" \
    -key pcap "$PCAP" -d "$5" -m 1 -p "$3" -mp "$4" -trace_msg -message_file "$WORK/uac-$2.msg"
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/uac-$2.msg" 2>/dev/null | grep -v ' 407' | tail -1 | awk '{print $2}' > "$WORK/uac-$2.code"
  return $rc
}
# the carrier calling in: did from_ip from_port name [hold_ms] -> rc; final code in $WORK/<name>.code
carrier_call() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac.xml" -s "$1" -i "$2" -p "$3" -mp $(( $3 + 21000 )) \
    -key pcap "$PCAP" -d "${5:-4000}" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$4.msg" 2>/dev/null | tail -1 | awk '{print $2}' > "$WORK/$4.code"
  return $rc
}
# the carrier calling in with chosen headers: ruri to_user div_user from_user name [hold_ms] -> rc (code in <name>.code)
carrier_hdr() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac_hdr.xml" -s x -i "$IP" -p 5095 -mp 26095 \
    -key ruri "$1" -key to_user "$2" -key div_user "$3" -key from_user "$4" \
    -key pcap "$PCAP" -d "${6:-2000}" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$5.msg" >/dev/null 2>&1
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$5.msg" 2>/dev/null | tail -1 | awk '{print $2}' > "$WORK/$5.code"
  return $rc
}
dialing() { app_tx "$TA" "UPDATE tenant_dialing SET $1 WHERE tenant_id = '$TA'" >/dev/null; pub dialing.updated "{\"tenant_id\":\"$TA\"}"; }
trunk_set() { app_tx "$TA" "UPDATE sip_trunks SET $2 WHERE id = '$1'" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$1\"}"; }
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
  # 1001 has two DIDs: DID_EXT (label "Sales line") is the one it shows on outgoing calls
  app_tx "$TA" "UPDATE did_numbers SET description = 'Sales line', use_as_caller_id = true WHERE e164 = '$DID_EXT'" >/dev/null
  app_tx "$TA" "INSERT INTO tenant_dialing (tenant_id, country_code) VALUES ('$TA', '971') ON CONFLICT (tenant_id) DO UPDATE
        SET country_code = '971', national_prefix = '0', international_prefix = '00', emergency_numbers = NULL,
            emergency_trunk_id = NULL, emergency_caller_id = NULL" >/dev/null
  # the carrier's registrar (it also checks the digest), until the outbound checks need 5095 for calls
  sudo timeout 600 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -i "$IP" -p 5095 \
    -key user e1user -key pass "$PASS1" -m 100000 -l 50 -timeout 600s -trace_msg -message_file "$WORK/registrar.msg" >/dev/null 2>&1 &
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
  dialing "emergency_trunk_id = NULL, emergency_caller_id = NULL, emergency_numbers = NULL"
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
  local evs ev st an; evs=$(events_since "$seq0")
  ev=$(jq -c 'select(.event.type == "zc.call.ended") | .event.data | {direction, destination_number, extensions, hangup_cause}' <<<"$evs" | tail -1)
  st=$(jq -c 'select(.event.type == "zc.call.started") | .event.data | {direction, did}' <<<"$evs" | tail -1)
  an=$(jq -c 'select(.event.type == "zc.call.answered") | .event.data | {did, answered_by_extension}' <<<"$evs" | tail -1)
  local hdr; hdr=$(sudo grep -aE '^(From|X-Zen-DID|P-Called-Party-ID):' "$WORK/e_1001.msg" | head -3 | tr '\n' ' ')
  info "carrier -> $DID_EXT: carrier rc=$rc ($(cat "$WORK/did_ext.code")), 1001 answered rc=$ru; call.started $st; call.answered $an; call.ended $ev"
  info "1001's phone got: $hdr"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && jq -e '.direction == "inbound" and (.extensions | index("1001"))' <<<"$ev" >/dev/null \
     && jq -e --arg d "$DID_EXT" '.did == $d and .direction == "inbound"' <<<"$st" >/dev/null \
     && jq -e --arg d "$DID_EXT" '.did == $d and .answered_by_extension == "1001"' <<<"$an" >/dev/null \
     && [[ "$hdr" == *"X-Zen-DID: $DID_EXT"* ]] && [[ "$hdr" == *"P-Called-Party-ID: <sip:$DID_EXT@$A>"* ]] \
     && [[ "$hdr" == *'"+441632960100 (Sales line)"'* ]]; then
    pass did_extension "carrier call to DID $DID_EXT (no credentials) rings extension 1001; the phone sees the DID (X-Zen-DID, P-Called-Party-ID, name '+441632960100 (Sales line)'); events: direction inbound, did, answered_by_extension 1001"
  else fail did_extension "carrier=$rc 1001=$ru started=$st answered=$an ev=$ev hdr=$hdr"; fi
}

check_did_ring_group() {
  stop_registrar   # port 5095 is the carrier sending calls now
  local did=+97145551005
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, target_type, target_value) VALUES ('$TA', '$did', 'extension', '6000')" >/dev/null
  pub did.created "{\"did_id\":null,\"e164\":\"$did\"}"; sleep 4
  reg_ready 1001 25081 || { fail did_ring_group "1001 could not register"; return; }
  uas uas_answer.xml 25081 27030 rg_1001; local u=$!
  local seq0; seq0=$(zc last-seq ZC_CALL)
  carrier_call "$did" "$IP" 5095 did_rg 2000; local rc=$?
  wait $u; local ru=$?
  sleep 1
  local an; an=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.answered") | .event.data | {direction, did, answered_by_extension}' | tail -1)
  info "carrier -> $did (ring group 6000: 1001, 1002): carrier rc=$rc, 1001 rc=$ru; call.answered $an"
  if [ $rc -eq 0 ] && [ $ru -eq 0 ] && jq -e --arg d "$did" '.direction == "inbound" and .did == $d and .answered_by_extension == "1001"' <<<"$an" >/dev/null; then
    pass did_ring_group "DID to ring group 6000: answered by 1001, call.answered says answered_by_extension 1001"
  else fail did_ring_group "carrier=$rc 1001=$ru answered=$an"; fi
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
  local seq0; seq0=$(zc last-seq ZC_CALL)
  uac 1000 "+441632960001" 25062 26000 3000; local ra=$?
  wait $CAR; local rc=$?
  sleep 1
  local inv; inv=$(invites out_default | tr '\n' ' ')
  local an; an=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.answered") | .event.data | {direction, answered_by_extension}' | tail -1)
  info "1000 -> +441632960001: caller rc=$ra, carrier rc=$rc; carrier got: $inv; call.answered $an"
  if [ $ra -eq 0 ] && [[ "$inv" == *"sip:+441632960001@"* ]] && [[ "$inv" == *"<sip:$TRUNK_NUMBER@"* ]] \
     && jq -e '.direction == "outbound" and .answered_by_extension == "1000"' <<<"$an" >/dev/null; then
    pass outbound_default "extension 1000 dials +441632960001: out through the default trunk, caller ID $TRUNK_NUMBER (trunk_number); events: direction outbound, answered_by_extension 1000"
  else fail outbound_default "caller=$ra carrier=$rc inv=$inv answered=$an"; fi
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
  uac 1000 "900441632960003" 25062 26000 3000; local ra=$?
  wait $CAR
  local inv; inv=$(invites out_prefix | tr '\n' ' ')
  info "1000 -> 9 00441632960003: caller rc=$ra; carrier (127.0.0.2:5097) got: $inv"
  if [ $ra -eq 0 ] && [[ "$inv" == *"sip:+441632960003@"* ]] && [[ "$inv" != *"<sip:1000@"* ]]; then
    pass outbound_prefix "dial prefix 9 + 00441632960003 picks trunk e1-ip (not the default trunk), strips the prefix, sends +441632960003; caller ID is never the bare extension"
  else fail outbound_prefix "caller=$ra inv=$inv"; fi
}

check_max_channels() {
  carrier_uas 127.0.0.2 5097 out_max 2
  uac 1000 "900441632960005" 25062 26000 6000 & local a=$!
  sleep 1.5
  uac 1003 "900441632960006" 25063 26100 2000; local rb=$?
  wait $a; local ra=$?
  sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  local n; n=$(invites out_max | grep -c '^sip:')
  info "max_channels 1 on e1-ip: first call rc=$ra, second call rc=$rb; INVITEs the carrier saw: $n"
  if [ $ra -eq 0 ] && [ $rb -ne 0 ] && [ "$n" = 1 ]; then
    pass max_channels "max_channels 1: the second concurrent call on the trunk is refused (503) and never reaches the carrier"
  else fail max_channels "first=$ra second=$rb invites=$n"; fi
}

check_edge_contact() {
  local c v; c=$(sudo grep -a '^Contact:' "$WORK/registrar.msg" | grep -v expires | tail -1)
  v=$(sudo grep -a '^Via:' "$WORK/registrar.msg" | head -1)
  info "carrier registrar saw: $v / $c"
  if [[ "$c" == *"<sip:e1user@$IP:5060;transport=udp;gw=zt_$T1>"* ]] && [[ "$v" == "Via: SIP/2.0/UDP $IP;"* ]]; then
    pass edge_contact "REGISTER reaches the carrier through the edge (top Via = edge) and the Contact the carrier stores is the edge $IP:5060, not FreeSWITCH :5070"
  else fail edge_contact "via=$v contact=$c"; fi
}

check_did_forms() {
  stop_registrar   # port 5095 is the carrier sending calls now
  reg_ready 1001 25081 || { fail did_forms "1001 could not register"; return; }
  sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -m 7 -p 25081 -mp 27030 -rtp_echo -aa \
    -key domain "$A" -timeout 110s -trace_msg -message_file "$WORK/forms_1001.msg" >/dev/null 2>&1 & local u=$!
  sleep 0.5
  local n=${DID_EXT#+971} rcs=() f
  for f in "0$n" "971$n" "00971$n" "$n"; do carrier_call "$f" "$IP" 5095 "form_$f" 1500; rcs+=("$f:$?/$(cat "$WORK/form_$f.code")"); done
  # a call to the trunk's registered Contact: the request URI is the trunk's username, the DID is in To
  carrier_hdr "sip:e1user@$IP:5060;gw=zt_$T1" "$DID_EXT" "+441632960999" "0501234567" form_to; rcs+=("to:$?/$(cat "$WORK/form_to.code")")
  # forwarded to us: only the Diversion holds the DID (national form)
  carrier_hdr "sip:+441632960999@$IP:5060" "+441632960999" "0$n" "+441632960100" form_div; rcs+=("div:$?/$(cat "$WORK/form_div.code")")
  # neither holds a DID: 404
  carrier_hdr "sip:+441632960999@$IP:5060" "+441632960998" "+441632960997" "+441632960100" form_none; local none; none=$(cat "$WORK/form_none.code")
  sudo kill $u 2>/dev/null; wait $u 2>/dev/null
  local got from; got=$(sudo grep -ac '^INVITE sip:' "$WORK/forms_1001.msg")
  from=$(sudo grep -a '^From:' "$WORK/forms_1001.msg" | grep -c '<sip:+971501234567@')
  info "carrier calls (form:rc/code): ${rcs[*]}; no DID anywhere: $none; INVITEs at 1001: $got; caller 0501234567 shown as +971501234567: $from"
  if [ "${rcs[*]}" = "0$n:0/200 971$n:0/200 00971$n:0/200 $n:0/200 to:0/200 div:0/200" ] && [ "$none" = 404 ] && [ "$got" = 6 ] && [ "$from" -ge 1 ]; then
    pass did_forms "DID found in national (0...), cc..., 00cc... and bare national forms, in To (call to the trunk's Contact) and in Diversion; caller number normalised to E.164; no DID -> 404"
  else fail did_forms "calls=${rcs[*]} none=$none invites=$got from=$from"; fi
}

check_outbound_forms() {
  stop_registrar
  carrier_uas "$IP" 5095 out_forms 2
  uac 1000 "00441632960007" 25062 26000 1000; local r1=$?
  uac 1000 "045559010" 25062 26000 1000; local r2=$?
  wait $CAR
  uac 1000 "5559010" 25062 26000 1000; local c3; c3=$(cat "$WORK/uac-5559010.code")
  local inv; inv=$(invites out_forms | tr '\n' ' ')
  info "1000 dials 00441632960007 rc=$r1, 045559010 rc=$r2 (carrier got: $inv); 5559010 -> $c3"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [[ "$inv" == *"sip:+441632960007@"* ]] && [[ "$inv" == *"sip:+97145559010@"* ]] && [ "$c3" = 484 ]; then
    pass outbound_forms "00 -> +, national 0 -> +971 (E.164 at the carrier); a local number without the area code -> 484 Address Incomplete"
  else fail outbound_forms "r1=$r1 r2=$r2 inv=$inv local=$c3"; fi
}

check_caller_id() {
  stop_registrar
  trunk_set "$T1" "caller_id_mode = 'extension', caller_id_name = 'Acme Sales'"; sleep 4
  carrier_uas "$IP" 5095 out_cid 2
  uac 1001 "+441632960011" 25064 26200 1000; local r1=$?
  uac 1000 "+441632960012" 25062 26000 1000; local r2=$?
  wait $CAR
  trunk_set "$T1" "caller_id_mode = 'trunk_number', caller_id_name = NULL"
  local f1 f2; f1=$(sudo awk '/^INVITE sip:\+441632960011/{f=1} f&&/^From:/{print; exit}' "$WORK/out_cid.msg")
  f2=$(sudo awk '/^INVITE sip:\+441632960012/{f=1} f&&/^From:/{print; exit}' "$WORK/out_cid.msg")
  info "caller ID mode extension, name 'Acme Sales': 1001 -> $f1; 1000 (no DID) -> $f2"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [[ "$f1" == *'"Acme Sales" <sip:'"$DID_EXT"'@'* ]] && [[ "$f2" == *'"Acme Sales" <sip:'"$TRUNK_NUMBER"'@'* ]]; then
    pass caller_id "extension mode: 1001 shows its DID $DID_EXT, 1000 (no DID) the trunk number; display = the trunk's caller ID name, never the extension"
  else fail caller_id "r1=$r1 r2=$r2 f1=$f1 f2=$f2"; fi
  sleep 3
}

check_emergency() {
  stop_registrar
  # emergency trunk = e1-ip (max_channels 1), already busy with a normal call
  dialing "emergency_trunk_id = '$T2'"; sleep 4
  carrier_uas 127.0.0.2 5097 out_em 3
  local seq0; seq0=$(zc last-seq ZC_CALL)
  uac 1000 "900441632960013" 25062 26000 9000 & local a=$!
  sleep 2
  uac 1001 "999" 25064 26200 1500; local r1=$?
  uac 1001 "112" 25064 26200 1500; local r2=$?
  wait $a; local ra=$?
  sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  dialing "emergency_trunk_id = NULL"
  local inv em; inv=$(invites out_em | tr '\n' ' ')
  em=$(events_since "$seq0" | jq -c 'select(.event.type == "zc.call.emergency") | .event.data | {extension, number, trunk_id}' | tr '\n' ' ')
  info "e1-ip busy (rc=$ra); 1001 -> 999 rc=$r1, 112 rc=$r2; carrier got: $inv; call.emergency: $em"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [[ "$inv" == *"sip:999@"*"from From: <sip:$DID_EXT@"* ]] && [[ "$inv" == *"sip:112@"* ]] \
     && [[ "$em" == *"{\"extension\":\"1001\",\"number\":\"999\",\"trunk_id\":\"$T2\"}"* ]] && [[ "$em" == *'"number":"112"'* ]]; then
    pass emergency "999 and 112 reach the emergency trunk although it is at max_channels; caller ID = the extension's DID; zc.<tid>.call.emergency published"
  else fail emergency "r1=$r1 r2=$r2 inv=$inv em=$em"; fi
  sleep 2
}

check_emergency_no_trunk() {
  # globex has no trunk: the caller hears a message, an error is logged; no silent 404
  local gd; gd=$(admin_sql "SELECT sip_domain FROM tenants WHERE id = '$TG'")
  [ -z "$(admin_sql "SELECT 1 FROM sip_trunks WHERE tenant_id = '$TG' AND enabled")" ] || { info "globex has a trunk: skipped"; return; }
  local mark; mark=$("${DC[@]}" exec -T freeswitch sh -c 'wc -l < /var/log/freeswitch/freeswitch.log' </dev/null)
  local r; r=$(fs "originate {origination_caller_id_number=2001,originate_timeout=10}loopback/112/$gd &park")
  sleep 4
  fs "hupall NORMAL_CLEARING zc_emergency true" >/dev/null
  local log; log=$("${DC[@]}" exec -T freeswitch sh -c "tail -n +$((mark + 1)) /var/log/freeswitch/freeswitch.log" </dev/null \
    | grep -aoE "ZEN-EMERGENCY tenant [^ ]+: no enabled trunk for emergency call|playback\(ivr/ivr-call_cannot_be_completed_as_dialed.wav\)" | sort -u | tr '\n' ' ')
  info "globex 112 without a trunk: originate '$r'; log: $log"
  if [[ "$r" == +OK* ]] && [[ "$log" == *"no enabled trunk for emergency call"* ]] && [[ "$log" == *"playback(ivr/ivr-call_cannot_be_completed"* ]]; then
    pass emergency_no_trunk "tenant without a trunk: 112 is answered with a message and an error is logged (no silent 404)"
  else fail emergency_no_trunk "originate=$r log=$log"; fi
}

check_failover() {
  # primary = e1-ip (prefix 9, carrier 127.0.0.2:5097), failover = e1-fo (ip mode, carrier 127.0.0.4:5097):
  # ip-mode trunks are never "down", so the primary is really tried
  local tf; tf=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode,
        failover_order) VALUES ('$TA', 'e1-fo', '127.0.0.4', 5097, 'udp', 'ip', false, '{127.0.0.4/32}', 'extension', 1) RETURNING id")
  pub trunk.created "{\"trunk_id\":\"$tf\"}"; sleep 5
  sudo timeout 40 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uas_503.xml" -i 127.0.0.2 -p 5097 -mp 27100 -m 1 -timeout 30s \
    -trace_msg -message_file "$WORK/fo_a.msg" >/dev/null 2>&1 & local ca=$!
  carrier_uas 127.0.0.4 5097 fo_b
  uac 1000 "900441632960014" 25062 26000 1500; local r1=$?
  wait $ca; wait $CAR
  # busy (486) is final: no failover
  sudo timeout 40 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uas_486.xml" -i 127.0.0.2 -p 5097 -mp 27100 -m 1 -timeout 30s \
    >/dev/null 2>&1 & ca=$!
  sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -i 127.0.0.4 -p 5097 -mp 27097 -rtp_echo \
    -m 1 -timeout 12s -trace_msg -message_file "$WORK/fo_busy.msg" >/dev/null 2>&1 & CAR=$!
  sleep 0.5
  uac 1000 "900441632960015" 25062 26000 1500; local r2=$?; local c2; c2=$(cat "$WORK/uac-900441632960015.code")
  wait $ca; sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$tf'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$tf\"}"
  local a b busy; a=$(sudo grep -ac '^INVITE sip:+441632960014' "$WORK/fo_a.msg"); b=$(invites fo_b | tr '\n' ' '); busy=$(invites fo_busy | grep -c '^sip:')
  info "trunk e1-ip answered 503 ($a INVITE), caller rc=$r1, failover trunk e1-fo got: $b; e1-ip busy 486 -> caller $c2, e1-fo INVITEs: $busy"
  if [ "$a" = 1 ] && [ $r1 -eq 0 ] && [[ "$b" == *"sip:+441632960014@127.0.0.4"* ]] && [ "$c2" = 486 ] && [ "$busy" = 0 ]; then
    pass failover "primary trunk answers 503 -> the call goes out the failover trunk; 486 busy is not retried elsewhere"
  else fail failover "a=$a r1=$r1 b=$b busy=$c2/$busy"; fi
  sleep 2
}

# a lab carrier registrar over TCP or TLS: transport port name user (background)
tls_cert() {
  [ -f "$WORK/cacert.pem" ] || sudo openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=carrier.test" \
    -keyout "$WORK/cakey.pem" -out "$WORK/cacert.pem" >/dev/null 2>&1
}
check_transport() {
  local tt tl
  tt=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode)
        VALUES ('$TA', 'e1-tcp', '$IP', 5098, 'tcp', 'register', 'e1tcp', true, 'extension') RETURNING id")
  tl=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode, tls_verify)
        VALUES ('$TA', 'e1-tls', '$IP', 5093, 'tls', 'register', 'e1tls', true, 'extension', false) RETURNING id")
  app_tx "$TA" "SELECT set_trunk_secret('$tt', '$PASS1', NULL)" >/dev/null; app_tx "$TA" "SELECT set_trunk_secret('$tl', '$PASS1', NULL)" >/dev/null
  tls_cert
  sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -t t1 -i "$IP" -p 5098 \
    -key user e1tcp -key pass "$PASS1" -m 20 -timeout 110s -trace_msg -message_file "$WORK/reg_tcp.msg" >/dev/null 2>&1 & local p1=$!
  (cd "$WORK" && sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -t l1 -i "$IP" -p 5093 \
    -tls_cert "$WORK/cacert.pem" -tls_key "$WORK/cakey.pem" \
    -key user e1tls -key pass "$PASS1" -m 20 -timeout 110s -trace_msg -message_file "$WORK/reg_tls.msg" >/dev/null 2>&1) & local p2=$!
  sleep 1; pub trunk.created "{\"trunk_id\":\"$tt\"}"
  local s1 s2; s1=$(wait_status "$tt" up 60); s2=$(wait_status "$tl" up 75)
  sudo kill $p1 $p2 2>/dev/null; wait $p1 $p2 2>/dev/null
  local c1 c2; c1=$(sudo grep -a '^Contact:' "$WORK/reg_tcp.msg" | grep -v expires | tail -1); c2=$(sudo grep -a '^Contact:' "$WORK/reg_tls.msg" | grep -v expires | tail -1)
  local v1 v2; v1=$(sudo grep -a '^Via:' "$WORK/reg_tcp.msg" | head -1 | cut -c1-40); v2=$(sudo grep -a '^Via:' "$WORK/reg_tls.msg" | head -1 | cut -c1-40)
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id IN ('$tt', '$tl')" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$tt\"}"
  info "TCP trunk: '$s1', carrier saw $v1 / $c1"
  info "TLS trunk: '$s2', carrier saw $v2 / $c2"
  if [ "${s1%%|*}" = up ] && [ "${s2%%|*}" = up ] && [[ "$v1" == "Via: SIP/2.0/TCP $IP"* ]] && [[ "$v2" == "Via: SIP/2.0/TLS $IP"* ]] \
     && [[ "$c1" == *"@$IP:5060;transport=tcp;gw=zt_$tt>"* ]] && [[ "$c2" == *"@$IP:5061;transport=tls;gw=zt_$tl>"* ]]; then
    pass transport "TCP and TLS trunks: the edge registers with the carrier over TCP / TLS (test certificate); Contact = edge :5060 tcp / :5061 tls"
  else fail transport "tcp=$s1 $v1 $c1 tls=$s2 $v2 $c2"; fi
}

check_status_errors() {
  local tb ts tx
  tb=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode)
        VALUES ('$TA', 'e1-bad', 'nohost.invalid', 5060, 'udp', 'register', 'e1bad', true, 'extension') RETURNING id")
  ts=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode)
        VALUES ('$TA', 'e1-silent', '$IP', 5092, 'udp', 'register', 'e1silent', true, 'extension') RETURNING id")
  tx=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode)
        VALUES ('$TA', 'e1-tlsbad', '$IP', 5091, 'tls', 'register', 'e1tlsbad', true, 'extension') RETURNING id")
  local t; for t in $tb $ts $tx; do app_tx "$TA" "SELECT set_trunk_secret('$t', 'x-$RANDOM', NULL)" >/dev/null; done
  pub trunk.created "{\"trunk_id\":\"$tb\"}"
  local sb ss sx; sb=$(wait_status "$tb" failed 60); ss=$(wait_status "$ts" failed 60); sx=$(wait_status "$tx" failed 40)
  # disabled, then enabled again: "registering" until the carrier answers
  trunk_set "$ts" "enabled = false"; sleep 4
  trunk_set "$ts" "enabled = true"
  local i re=; for i in $(seq 1 20); do re=$(status_of "$ts"); [ "${re%%|*}" = registering ] && break; sleep 0.5; done
  app_tx "$TA" "DELETE FROM sip_trunks WHERE id IN ('$tb', '$ts', '$tx')" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$tb\"}"
  info "unresolvable host: '$sb'; no answer: '$ss'; TLS port with nothing listening: '$sx'; re-enabled: '$re'"
  if [ "$sb" = "failed|cannot resolve host nohost.invalid" ] && [ "$ss" = "failed|no response from carrier (timeout)" ] \
     && [[ "$sx" == "failed|TLS connection failed: "* ]] && [ "${re%%|*}" = registering ]; then
    pass status_errors "trunk status: unresolvable host, no response (timeout), TLS failure each give a readable reason; a re-enabled trunk shows registering"
  else fail status_errors "bad=$sb silent=$ss tls=$sx reenabled=$re"; fi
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
rec_verify() {  # label seq0 roles -> one info line on stderr; prints ok or bad
  # recording_ready comes when the call ends and the index row (sha256) a moment later: wait up to 20 s for both
  local i lines n=0 cid= path= ch= roles= reason= row= size
  for i in $(seq 1 20); do
    lines=$(rec_of "$2"); n=$(grep -c . <<<"$lines")
    read -r cid path ch roles reason <<<"$(head -1 <<<"$lines")"
    [ -n "$cid" ] && row=$(app_tx "$TA" "SELECT status || '|' || length(coalesce(sha256, '')) || '|' || reason FROM rec_recordings WHERE call_id = '$cid'")
    [ "${row%%|*}" = ready ] && break
    sleep 1
  done
  sleep 1; lines=$(rec_of "$2"); n=$(grep -c . <<<"$lines")   # a second recording_ready would show up by now
  size=$("${DC[@]}" exec -T freeswitch stat -c %s "/var/lib/freeswitch/recordings/$path" </dev/null 2>/dev/null || echo 0)
  info "$1: recording_ready x$n call ${cid:-none} channels $ch roles $roles reason $reason, file ${size} bytes, index '$row'" >&2
  if [ "$n" = 1 ] && [ "$ch" = 2 ] && [ "$roles" = "$3" ] && [ "$reason" = policy ] && [ "${size:-0}" -gt 44 ] \
     && [ "$row" = "ready|64|policy" ]; then echo ok; else echo bad; fi
}
rec_register() {  # ext port: register with a few tries (earlier checks reload trunks); says why on failure
  local i
  sudo pkill -f "^sipp .*-p $2( |$)" 2>/dev/null; sleep 0.3   # a phone left over from an earlier check
  for i in 1 2 3 4; do
    sudo rm -f "$WORK/rec_reg.msg"
    if sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000 \
         -trace_msg -message_file "$WORK/rec_reg.msg"; then
      absorb_mwi "$2"; return 0
    fi
    info "register $1 from port $2, try $i failed; answers: $(sudo grep -aoE '^SIP/2\.0 [0-9]{3}[^\r]*' "$WORK/rec_reg.msg" 2>/dev/null | tr '\n' ' ')"
    sleep 3
  done
  return 1
}
rec_available() {  # agent id -> waits until the ACD shows the agent available (after wrap-up of an earlier call)
  local i st=
  for i in $(seq 1 15); do
    acd_api PUT "/agents/$1/state" '{"state":"available"}' >/dev/null
    st=$(acd_api GET /agents | jq -r --arg a "$1" '.items[] | select(.id == $a) | .state')
    [ "$st" = available ] && return 0
    sleep 1
  done
  info "agent $1 is '$st', not available"; return 1
}
check_recording() {
  if [ -z "$("${DC[@]}" ps -q --status running recordings 2>/dev/null)" ]; then
    fail recording "the recordings service is not running"; return
  fi
  admin_sql "DELETE FROM rec_policies WHERE tenant_id = '$TA'" >/dev/null   # default policy
  local r1=bad r2=bad r3=bad s u rc ru agent q
  stop_registrar
  sleep 3   # let trunk changes from earlier checks settle in the edge and FreeSWITCH

  # 1. carrier -> DID -> extension 1001
  if rec_register 1001 25081; then
    uas uas_answer.xml 25081 27030 rec_ext; u=$!
    s=$(zc last-seq ZC_CALL)
    carrier_call "$DID_EXT" "$IP" 5095 rec_did 4000; rc=$?; wait $u; ru=$?
    info "DID -> 1001: carrier rc=$rc ($(cat "$WORK/rec_did.code" 2>/dev/null)), 1001 rc=$ru"
    r1=$(rec_verify "DID -> extension 1001" "$s" customer,agent)
  else info "DID -> 1001: 1001 could not register"; fi

  # 2. carrier -> DID -> queue 8051 -> agent 1001
  agent=$(acd_api GET /agents | jq -r '.items[] | select(.extension == "1001") | .id')
  q=$(acd_api GET /queues | jq -r '.items[] | select(.number == "8051") | .id')
  if [ -z "$agent" ] || [ -z "$q" ]; then
    info "DID -> queue: ACD agent 1001 / queue 8051 missing (run phase1d first)"
  elif rec_register 1001 25081 && rec_available "$agent"; then
    uas uas_answer.xml 25081 27030 rec_q; u=$!
    s=$(zc last-seq ZC_CALL)
    carrier_call "$DID_QUEUE" "$IP" 5095 rec_queue 5000; rc=$?; wait $u; ru=$?
    info "DID -> queue 8051: carrier rc=$rc ($(cat "$WORK/rec_queue.code" 2>/dev/null)), agent 1001 rc=$ru"
    r2=$(rec_verify "DID -> queue 8051 -> agent 1001" "$s" customer,agent)
  fi
  [ -n "$agent" ] && acd_api PUT "/agents/$agent/state" '{"state":"logged_out"}' >/dev/null

  # 3. extension 1000 -> default trunk
  carrier_uas "$IP" 5095 rec_out
  s=$(zc last-seq ZC_CALL)
  uac 1000 "+441632960001" 25062 26000 4000; rc=$?; wait $CAR
  info "1000 -> trunk: caller rc=$rc ($(cat "$WORK/uac-+441632960001.code" 2>/dev/null))"
  r3=$(rec_verify "1000 -> +441632960001 (default trunk)" "$s" agent,customer)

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
