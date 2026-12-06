#!/usr/bin/env bash
# ZenConnect Phase 1j: trunk model v2 (027) and trunk health (028), against SIPp acting as the carrier.
#   tests/phase1j_test.sh              all checks
#   tests/phase1j_test.sh limits cps   selected checks (setup and cleanup always run)
# Trunks (tenant acme, created here and removed at the end):
#   j1-ip      ip mode, inbound_cidrs 127.0.0.3/32, carrier UAS on 127.0.0.3:5087, dial prefix 8, caller ID extension,
#              DID +97145552001 -> extension 1000
#   j1-tls     TLS register trunk, carrier registrar on SIP_IP:5089 with a self-signed certificate (tls_verify)
#   j1-tcp     TCP register trunk, carrier registrar on SIP_IP:5088, SIP domain carrier.example (next hop = host)
#   j1-nohost  ip trunk on nohost.invalid (trunk_check DNS failure)
# Needs extension 1000 and 1003 credentials (phones are SIPp on 25062/25063/25064/25070).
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
WORK=$(mktemp -d /tmp/zen_p1j.XXXXXX); chmod 755 "$WORK"
trap 'sudo pkill -f "^sipp .*-p 50(8[6-9]) " 2>/dev/null; sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local; CAR_IP=127.0.0.3
DID=+97145552001

ALL=(edge_opts cdr_outbound usage limit_outbound limit_inbound cdr_inbound cdr_internal cps call_failed noinbound
     srtp_offer tls_verify tcp_sip_domain trunk_check)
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
trunk_set() { app_tx "$TA" "UPDATE sip_trunks SET $2 WHERE id = '$1'" >/dev/null; pub trunk.updated "{\"trunk_id\":\"$1\"}"; sleep 3; }

sipp_() { sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
uas() {  # scenario port mport name [extra] (a tenant phone, background, sets PH)
  local sf=$1 port=$2 mport=$3 name=$4; shift 4
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -m 1 -p "$port" -mp "$mport" -rtp_echo -aa \
    -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$name.msg" "$@" >/dev/null 2>&1 &
  PH=$!
}
uac() {  # from dest port mport hold_ms name (a tenant phone calling through the edge); final code in $WORK/<name>.code
  sipp_ -sf "$SC/uac_auth.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" -key from_user "$1" -key domain "$A" \
    -key pcap "$PCAP" -d "$5" -m 1 -p "$3" -mp "$4" -trace_msg -message_file "$WORK/$6.msg"
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$6.msg" 2>/dev/null | grep -v ' 407' | tail -1 | awk '{print $2}' > "$WORK/$6.code"
  return $rc
}
code_of() { cat "$WORK/$1.code" 2>/dev/null; }
# the carrier answering calls: scenario port name [calls] (background on CAR_IP, sets CAR)
carrier_uas() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -i "$CAR_IP" -p "$2" -mp $(( $2 + 22000 )) -rtp_echo \
    -m "${4:-1}" -timeout 45s -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1 &
  CAR=$!
  sleep 0.5
}
# the carrier calling in from CAR_IP: from_port name hold_ms -> rc; final code in $WORK/<name>.code
carrier_call() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac.xml" -s "$DID" -i "$CAR_IP" -p "$1" -mp $(( $1 + 21000 )) \
    -key pcap "$PCAP" -d "${3:-4000}" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$2.msg" >/dev/null 2>&1
  local rc=$?
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$2.msg" 2>/dev/null | tail -1 | awk '{print $2}' > "$WORK/$2.code"
  return $rc
}
invites() { sudo grep -ac '^INVITE sip:' "$WORK/$1.msg" 2>/dev/null; }
status_of() { admin_sql "SELECT state || '|' || coalesce(last_error, '') FROM sip_trunk_status WHERE trunk_id = '$1'"; }
wait_status() {  # trunk state seconds
  local i st; for i in $(seq 1 "$3"); do st=$(status_of "$1"); [ "${st%%|*}" = "$2" ] && break; sleep 1; done; echo "$st"
}
events_of() {  # trunk kind -> "count|last detail"
  admin_sql "SELECT count(*) || '|' || coalesce(max(detail), '') FROM trunk_events WHERE trunk_id = '$1' AND kind = '$2' AND at > now() - interval '10 minutes'"
}
# the newest CDR matching a condition, as JSON (the quality columns)
cdr() {
  admin_sql "SELECT row_to_json(c) FROM (SELECT trunk_id, direction, sip_code, pdd_ms, mos, jitter_ms, loss_pct, destination_number
             FROM cdrs WHERE tenant_id = '$TA' AND start_stamp > now() - interval '5 minutes' AND $1 ORDER BY start_stamp DESC LIMIT 1) c"
}
reset_limits() { trunk_set "$J1" "max_outbound = NULL, max_inbound = NULL, max_cps = NULL, allow_inbound = true, srtp = 'off'"; }

# ---------------------------------------------------------------------------------------------- setup
PASS1=$(head -c 15 /dev/urandom | base64 | tr -d '/+=')   # never printed
setup() {
  local old; for old in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name LIKE 'j1-%'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  app_tx "$TA" "INSERT INTO tenant_dialing (tenant_id, country_code) VALUES ('$TA', '971') ON CONFLICT (tenant_id) DO NOTHING" >/dev/null
  J1=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode,
        outbound_prefix) VALUES ('$TA', 'j1-ip', '$CAR_IP', 5087, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension', '8') RETURNING id")
  app_tx "$TA" "INSERT INTO did_numbers (tenant_id, e164, target_type, target_value, trunk_id) VALUES ('$TA', '$DID', 'extension', '1000', '$J1')" >/dev/null
  pub trunk.created "{\"trunk_id\":\"$J1\"}"; pub did.created "{\"did_id\":null,\"e164\":\"$DID\"}"
  local i; for i in $(seq 1 30); do
    [ "$(admin_sql "SELECT count(*) FROM kamailio_trunk_address WHERE tag = '$J1'")" -ge 1 ] && \
      fs "sofia status gateway zt_$J1" | grep -q "^Name" && break
    sleep 1
  done
  info "trunk j1-ip=$J1; edge rows: $(admin_sql "SELECT count(*) FROM kamailio_trunk_address WHERE tag LIKE '$J1%'")"
}
teardown() {
  sudo pkill -f "^sipp .*-p 50(8[6-9]) " 2>/dev/null
  app_tx "$TA" "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  local t; for t in $(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name LIKE 'j1-%'"); do
    app_tx "$TA" "DELETE FROM sip_trunks WHERE id = '$t'" >/dev/null; pub trunk.deleted "{\"trunk_id\":\"$t\"}"
  done
  fs "sofia profile internal flush_inbound_reg 1000@$A" >/dev/null
}

# ---------------------------------------------------------------------------------------------- checks
check_edge_opts() {
  carrier_uas uas_answer.xml 5087 out_opts
  uac 1003 "800441632960101" 25063 26100 3000 out_opts_uac; local ra=$?
  wait $CAR
  local ct; ct=$(sudo awk '/^INVITE sip:/{f=1} f && /^Contact:/{print; exit}' "$WORK/out_opts.msg")
  info "1003 -> 8 00441632960101 over j1-ip: caller rc=$ra; carrier's INVITE $ct"
  if [ $ra -eq 0 ] && [ "$(invites out_opts)" = 1 ] && [ -n "$ct" ] && [[ "$ct" != *"zt="* && "$ct" != *"zs="* ]]; then
    pass edge_opts "a call out the trunk carries the edge's per-trunk options in FreeSWITCH's Contact; the edge reads and removes them (the carrier's Contact has no zt=/zs=)"
  else fail edge_opts "caller=$ra contact=$ct"; fi
}

check_cdr_outbound() {
  sleep 2
  local c; c=$(cdr "trunk_id = '$J1' AND direction = 'outbound' AND sip_code = 200")
  info "CDR: $c"
  if jq -e '.sip_code == 200 and .pdd_ms != null and .pdd_ms >= 0 and .mos >= 1 and .jitter_ms != null and .loss_pct != null' <<<"$c" >/dev/null; then
    pass cdr_outbound "outbound CDR: trunk_id, direction outbound, sip_code 200, pdd_ms, mos, jitter_ms, loss_pct filled (zc_cdr.lua hook on the carrier leg)"
  else fail cdr_outbound "cdr=$c"; fi
}

check_usage() {
  carrier_uas uas_answer.xml 5087 out_usage
  ( "$VENV/bin/python" - "$TA" > "$WORK/usage.json" <<'PY'
import asyncio, json, os, sys
import nats
async def main():
    nc = await nats.connect(os.environ.get("NATS_TEST_URL", "nats://127.0.0.1:4222"), user=os.environ["NATS_APP_USER"],
                            password=os.environ["NATS_APP_PASSWORD"])
    sub = await nc.subscribe(f"zc.{sys.argv[1]}.pbx.trunk.usage")
    out = []
    end = asyncio.get_running_loop().time() + 15  # usage comes every 10 s: at least one during the call
    while (left := end - asyncio.get_running_loop().time()) > 0:
        try:
            m = await sub.next_msg(timeout=left)
        except Exception:
            break
        out.append(json.loads(m.data)["data"])
    print(json.dumps(out))
    await nc.close()
asyncio.run(main())
PY
  ) & local sub=$!
  sleep 1
  uac 1003 "800441632960102" 25063 26100 12000 out_usage_uac; local ra=$?
  wait $CAR; wait $sub
  local seen; seen=$(jq -c --arg t "$J1" '[.[] | .trunks[] | select(.trunk_id == $t)]' "$WORK/usage.json")
  info "call rc=$ra; trunk.usage for j1-ip: $seen"
  if [ $ra -eq 0 ] && jq -e 'any(.[]; .out == 1 and .in == 0)' <<<"$seen" >/dev/null; then
    pass usage "zc.<tid>.pbx.trunk.usage every 10 s shows the trunk's live calls (out 1 during an outgoing call)"
  else fail usage "rc=$ra usage=$seen"; fi
}

check_limit_outbound() {
  trunk_set "$J1" "max_outbound = 1"
  carrier_uas uas_answer.xml 5087 out_lim 2
  uac 1003 "800441632960103" 25063 26100 6000 lim_a & local a=$!
  sleep 1.5
  uac 1000 "800441632960104" 25062 26000 2000 lim_b; local rb=$?
  wait $a; local ra=$?
  sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  sleep 1
  local ev; ev=$(events_of "$J1" limit_hit)
  info "max_outbound 1: first rc=$ra, second rc=$rb ($(code_of lim_b)); carrier INVITEs $(invites out_lim); limit_hit events: $ev"
  reset_limits
  if [ $ra -eq 0 ] && [[ "$(code_of lim_b)" =~ ^50[03]$ ]] && [ "$(invites out_lim)" = 1 ] && [ "${ev%%|*}" -ge 1 ] && [[ "$ev" == *outgoing* ]]; then
    pass limit_outbound "max_outbound 1: the second concurrent outgoing call is refused (503, 500 after the edge) without reaching the carrier; trunk_events limit_hit written"
  else fail limit_outbound "first=$ra second=$rb code=$(code_of lim_b) invites=$(invites out_lim) ev=$ev"; fi
}

check_limit_inbound() {
  trunk_set "$J1" "max_inbound = 1"
  register 1000 25062 && absorb_mwi 25062
  uas uas_answer.xml 25062 26000 in_ph
  carrier_call 5087 in_a 6000 & local a=$!
  sleep 1.5
  carrier_call 5086 in_b 1000; local rb=$?
  wait $a; local ra=$?
  wait $PH 2>/dev/null
  sleep 1
  local ev; ev=$(admin_sql "SELECT count(*) || '|' || coalesce(max(detail), '') FROM trunk_events WHERE trunk_id = '$J1' AND kind = 'limit_hit' AND detail LIKE 'incoming%' AND at > now() - interval '10 minutes'")
  info "max_inbound 1: first carrier call rc=$ra ($(code_of in_a)), second $(code_of in_b); limit_hit events: $ev"
  reset_limits
  if [ $ra -eq 0 ] && [[ "$(code_of in_b)" =~ ^50[03]$ ]] && [[ "$ev" == *incoming* ]]; then
    pass limit_inbound "max_inbound 1: a second concurrent incoming call from the carrier is refused (503, 500 after the edge); trunk_events limit_hit (incoming) written"
  else fail limit_inbound "first=$ra/$(code_of in_a) second=$(code_of in_b) ev=$ev"; fi
}

check_cdr_inbound() {
  sleep 1
  local c; c=$(cdr "trunk_id = '$J1' AND direction = 'inbound' AND sip_code = 200")
  info "CDR: $c"
  if jq -e '.sip_code == 200 and .pdd_ms == null and .mos >= 1 and .jitter_ms != null and .loss_pct != null' <<<"$c" >/dev/null; then
    pass cdr_inbound "inbound CDR: trunk_id, direction inbound, sip_code 200, mos/jitter/loss of the carrier's leg (no pdd: outbound only)"
  else fail cdr_inbound "cdr=$c"; fi
}

check_cdr_internal() {
  register 1000 25062 && absorb_mwi 25062
  uas uas_answer.xml 25062 26000 int_ph
  uac 1003 1000 25063 26100 1500 int_uac; local ra=$?
  wait $PH 2>/dev/null
  sleep 2
  local c; c=$(cdr "destination_number = '1000' AND direction IS NOT NULL")
  info "1003 -> 1000: rc=$ra; CDR $c"
  if [ $ra -eq 0 ] && jq -e '.direction == "internal" and .trunk_id == null and .sip_code == null and .mos == null' <<<"$c" >/dev/null; then
    pass cdr_internal "internal call CDR: direction internal, trunk and quality columns NULL"
  else fail cdr_internal "rc=$ra cdr=$c"; fi
  fs "sofia profile internal flush_inbound_reg 1000@$A" >/dev/null
}

check_cps() {
  # Three calls in a burst just after a second boundary: with max_cps 1 at least one must be refused
  # (503, 500 after the edge) without reaching the carrier, whatever second the rate window starts in.
  trunk_set "$J1" "max_cps = 1"
  carrier_uas uas_answer.xml 5087 out_cps 3
  # the carrier sipp must be listening before the first call (a just-started one answers nothing)
  local i; for i in $(seq 1 50); do sudo ss -lun "sport = :5087" | grep -q "$CAR_IP:5087" && break; sleep 0.1; done
  sleep "0.$(printf %09d $(( 1000000000 - 10#$(date +%N) )))"
  uac 1003 "800441632960105" 25063 26100 2500 cps_a & local a=$!
  uac 1000 "800441632960106" 25062 26000 2500 cps_b & local b=$!
  uac 1000 "800441632960107" 25064 26200 2500 cps_c & local c=$!
  wait $a $b $c
  sudo kill $CAR 2>/dev/null; wait $CAR 2>/dev/null
  sleep 1
  local codes="$(code_of cps_a) $(code_of cps_b) $(code_of cps_c)" n_ok=0 n_ref=0 x
  for x in $codes; do case "$x" in 200) n_ok=$((n_ok + 1));; 500|503) n_ref=$((n_ref + 1));; esac; done
  local inv; inv=$(invites out_cps)
  local ev; ev=$(events_of "$J1" cps_hit)
  info "max_cps 1, three calls in a burst: codes $codes; carrier INVITEs $inv; cps_hit events: $ev"
  reset_limits
  if [ $n_ok -ge 1 ] && [ $n_ref -ge 1 ] && [ $((n_ok + n_ref)) -eq 3 ] && [ "$inv" = "$n_ok" ] && [ "${ev%%|*}" -ge 1 ]; then
    pass cps "max_cps 1: of three calls in one burst at least one is refused (503, 500 after the edge) without reaching the carrier; trunk_events cps_hit written"
  else fail cps "codes=$codes invites=$inv ev=$ev"; fi
}

check_call_failed() {
  carrier_uas carrier_uas_503.xml 5087 out_503
  uac 1003 "800441632960107" 25063 26100 1000 f503; local ra=$?
  wait $CAR 2>/dev/null
  sleep 2
  local ev c; ev=$(events_of "$J1" call_failed); c=$(cdr "trunk_id = '$J1' AND direction = 'outbound' AND sip_code IN (500, 503)")
  info "carrier answers 503: caller rc=$ra ($(code_of f503)); call_failed events: $ev; CDR $c"
  if [ $ra -ne 0 ] && [ "${ev%%|*}" -ge 1 ] && [[ "$ev" =~ 50[03] ]] && jq -e '(.sip_code == 503 or .sip_code == 500) and .mos == null' <<<"$c" >/dev/null; then
    pass call_failed "a carrier 503 is recorded (the edge passes it on as 500): trunk_events call_failed and the CDR sip_code"
  else fail call_failed "rc=$ra ev=$ev cdr=$c"; fi
}

check_noinbound() {
  trunk_set "$J1" "allow_inbound = false"
  local tag; tag=$(admin_sql "SELECT DISTINCT tag FROM kamailio_trunk_address WHERE tag LIKE '%$J1'")
  carrier_call 5087 noin 500
  info "allow_inbound false: edge tag $tag; carrier call answered $(code_of noin)"
  reset_limits
  if [ "$tag" = "noinbound:$J1" ] && [ "$(code_of noin)" = 403 ]; then
    pass noinbound "allow_inbound false: the edge refuses the carrier's calls (403) without involving FreeSWITCH"
  else fail noinbound "tag=$tag code=$(code_of noin)"; fi
}

check_srtp_offer() {
  trunk_set "$J1" "srtp = 'offer'"
  carrier_uas uas_answer.xml 5087 out_srtp
  uac 1003 "800441632960108" 25063 26100 2000 srtp_uac; local ra=$?
  wait $CAR
  local m c; m=$(sudo grep -a '^m=audio' "$WORK/out_srtp.msg" | head -1); c=$(sudo grep -ac '^a=crypto:' "$WORK/out_srtp.msg")
  info "srtp offer: caller rc=$ra; carrier's offer '$m', a=crypto lines $c"
  reset_limits
  if [ $ra -eq 0 ] && [[ "$m" == *"RTP/AVP"* ]] && [ "$c" -ge 1 ]; then
    pass srtp_offer "srtp offer: the carrier is offered SRTP keys on RTP/AVP (OSRTP) and a plain-RTP answer still connects"
  else fail srtp_offer "rc=$ra m=$m crypto=$c"; fi
}

tls_cert() {
  [ -f "$WORK/cacert.pem" ] || sudo openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=carrier.test" \
    -keyout "$WORK/cakey.pem" -out "$WORK/cacert.pem" >/dev/null 2>&1
}
check_tls_verify() {
  J2=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode)
        VALUES ('$TA', 'j1-tls', '$IP', 5089, 'tls', 'register', 'j1tls', true, 'extension') RETURNING id")
  app_tx "$TA" "SELECT set_trunk_secret('$J2', '$PASS1', NULL)" >/dev/null
  tls_cert
  # a TLS server with the self-signed certificate (SIPp ends at the first failed handshake): the edge must refuse it
  sudo timeout 90 openssl s_server -quiet -accept "$IP:5089" -cert "$WORK/cacert.pem" -key "$WORK/cakey.pem" \
    >"$WORK/s_server.log" 2>&1 & local srv=$!
  sleep 1; pub trunk.created "{\"trunk_id\":\"$J2\"}"
  local s1; s1=$(wait_status "$J2" failed 40)
  local seen1; seen1=$(sudo grep -ac 'REGISTER ' "$WORK/s_server.log" 2>/dev/null)
  local t0 r el; t0=$(date +%s)
  r=$(zc request "zc.$TA.pbx.cmd.trunk_check" "{\"trunk_id\":\"$J2\"}" "$TA" 13)
  el=$(( $(date +%s) - t0 ))
  local ev; ev=$(events_of "$J2" register_failed)
  sudo kill $srv 2>/dev/null; wait $srv 2>/dev/null; sleep 0.5
  (cd "$WORK" && sudo timeout 150 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -t l1 -i "$IP" -p 5089 \
    -tls_cert "$WORK/cacert.pem" -tls_key "$WORK/cakey.pem" \
    -key user j1tls -key pass "$PASS1" -m 20 -timeout 140s -trace_msg -message_file "$WORK/reg_tlsv.msg" >/dev/null 2>&1) & local p=$!
  sleep 1
  trunk_set "$J2" "tls_verify = false"
  local s2; s2=$(wait_status "$J2" up 60)
  sudo kill $p 2>/dev/null; wait $p 2>/dev/null
  info "tls_verify true: status '$s1', REGISTERs at the carrier ${seen1:-0}, register_failed events $ev"
  info "  trunk_check (${el}s): $(jq -c '{ok, options_rtt_ms, register, message}' <<<"$r")"
  info "tls_verify false (lab certificate): status '$s2'"
  if [[ "$s1" == failed\|*TLS* ]] && [ "${seen1:-0}" = 0 ] && [ "${ev%%|*}" -ge 1 ] && [ "${s2%%|*}" = up ] \
     && jq -e '.ok == false and .options_rtt_ms == null and (.message | test("certificate"))' <<<"$r" >/dev/null; then
    pass tls_verify "TLS trunk with tls_verify: a self-signed carrier certificate is refused (status failed, TLS error, trunk_events register_failed, Check now says certificate not accepted); tls_verify false registers"
  else fail tls_verify "verify=$s1 seen=$seen1 ev=$ev noverify=$s2 check=$r"; fi
}

check_tcp_sip_domain() {
  J3=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode, sip_domain,
        register_expiry_s) VALUES ('$TA', 'j1-tcp', '$IP', 5088, 'tcp', 'register', 'j1tcp', true, 'extension', 'carrier.example', 120) RETURNING id")
  app_tx "$TA" "SELECT set_trunk_secret('$J3', '$PASS1', NULL)" >/dev/null
  sudo timeout 150 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_registrar.xml" -t t1 -i "$IP" -p 5088 \
    -key user j1tcp -key pass "$PASS1" -m 20 -timeout 140s -trace_msg -message_file "$WORK/reg_tcpd.msg" >/dev/null 2>&1 & TCPREG=$!
  sleep 1; pub trunk.created "{\"trunk_id\":\"$J3\"}"
  local s; s=$(wait_status "$J3" up 60)
  local rl ex; rl=$(sudo grep -a '^REGISTER ' "$WORK/reg_tcpd.msg" | tail -1); ex=$(sudo grep -aiE '^(Expires|Contact):' "$WORK/reg_tcpd.msg" | grep -oE 'expires=?[: ]*[0-9]+' | head -1)
  local ev; ev=$(events_of "$J3" up)
  info "j1-tcp (SIP domain carrier.example, host $IP:5088): status '$s'; carrier got '$rl' $ex; up events $ev"
  if [ "${s%%|*}" = up ] && [[ "$rl" == "REGISTER sip:carrier.example;transport=tcp"* ]] && [[ "$ex" == *120 ]] && [ "${ev%%|*}" -ge 1 ]; then
    pass tcp_sip_domain "TCP trunk with a SIP domain: REGISTER for carrier.example goes to the trunk's host over TCP (edge next hop), expiry 120 s, trunk_events up"
  else fail tcp_sip_domain "status=$s rl=$rl ex=$ex ev=$ev"; fi
}

check_trunk_check() {
  local J4; J4=$(app_tx "$TA" "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode)
        VALUES ('$TA', 'j1-nohost', 'nohost.invalid', 5060, 'udp', 'ip', false, '{127.0.0.9/32}', 'extension') RETURNING id")
  pub trunk.created "{\"trunk_id\":\"$J4\"}"; sleep 3
  local t0 r1 r2 r3 e1 e2; t0=$(date +%s)
  r1=$(zc request "zc.$TA.pbx.cmd.trunk_check" "{\"trunk_id\":\"$J4\"}" "$TA" 13); e1=$(( $(date +%s) - t0 ))
  [ -z "${J3:-}" ] && J3=$(app_tx "$TA" "SELECT id FROM sip_trunks WHERE name = 'j1-tcp'")
  t0=$(date +%s)
  r2=$( [ -n "$J3" ] && zc request "zc.$TA.pbx.cmd.trunk_check" "{\"trunk_id\":\"$J3\"}" "$TA" 13); e2=$(( $(date +%s) - t0 ))
  r3=$(zc request "zc.$TA.pbx.cmd.trunk_check" "{\"trunk_id\":\"00000000-0000-4000-8000-000000000000\"}" "$TA" 13)
  [ -n "${TCPREG:-}" ] && { sudo kill $TCPREG 2>/dev/null; wait $TCPREG 2>/dev/null; }
  info "nohost (${e1}s): $(jq -c . <<<"$r1")"
  info "j1-tcp (${e2}s): $(jq -c . <<<"$r2")"
  info "unknown trunk: $r3"
  if jq -e '.ok == false and .dns.ok == false and (.dns.addresses | length) == 0 and (.dns.error | length) > 0 and .register == null' <<<"$r1" >/dev/null \
     && jq -e '.ok == true and .dns.ok == true and (.dns.addresses | length) >= 1 and .register.ok == true and .register.code == 200 and has("options_rtt_ms")' <<<"$r2" >/dev/null \
     && [ $e1 -le 12 ] && [ $e2 -le 12 ] && [ "$(jq -r .code <<<"$r3")" = not_found ]; then
    pass trunk_check "pbx.cmd.trunk_check answers within 12 s: DNS failure (nohost.invalid), a live register (200) with DNS addresses and the OPTIONS result; unknown trunk not_found"
  else fail trunk_check "nohost=$r1 tcp=$r2 unknown=$r3 e=$e1/$e2"; fi
}

echo "ZenConnect Phase 1j tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
teardown
echo
echo "===== PHASE 1j SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
