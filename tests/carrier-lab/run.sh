#!/usr/bin/env bash
# Dedicated carrier interface lab (migration 050, docs/carrier-interface.md). Synthetic only: every
# address is a documentation/shared range, nothing leaves this machine's Docker networks (all --internal),
# no real carrier, no DNS server, no real calls. Needs Docker; runs as a normal user with sudo for docker.
#
#   bash tests/carrier-lab/run.sh            build images if missing, run every check, tear down
#   KEEP=1 bash tests/carrier-lab/run.sh     leave the lab running afterwards (docker ps | grep zcl-)
#
# Topology (one "appliance" network namespace shared by Postgres, Kamailio, RTPEngine and a SIPp stand-in
# for FreeSWITCH on SIP_IP:5070, like network_mode: host on the appliance):
#   phones / private overlay  zcl_lan      10.20.0.0/24     appliance SIP_IP 10.20.0.10, phone 10.20.0.50,
#                                                           default route via 10.20.0.1 ("Internet NAT")
#   carrier link (/30)        zcl_carrier  100.64.50.0/30   appliance 100.64.50.2, provider router 100.64.50.1
#   provider core             zcl_core     198.51.100.0/24  registrar A records .10 and .11 (static peers),
#                                                           a stranger at .66
# The appliance has explicit /32 routes to the two registrars via 100.64.50.1, no default route on the
# carrier link, and a policy table for its carrier address with "unreachable default".
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LAB="$ROOT/tests/carrier-lab"
WORK=$(mktemp -d /tmp/zcl.XXXXXX); chmod 777 "$WORK"
D() { sudo docker "$@"; }
IMG=zc-carrier-lab:dev; PGIMG=zc-lab-pg:dev; KAMIMG=zenconnect/kamailio:dev
SIP_IP=10.20.0.10; CAR=100.64.50.2; ROUTER=100.64.50.1; REG1=198.51.100.10; REG2=198.51.100.11; ROGUE=198.51.100.66
PHONE=10.20.0.50; TID=; TOFF=; TMISS=
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

# Docker drops packets on an --internal bridge whose source is outside its subnet, which would stop the
# provider router (a container) from forwarding the core's traffic onto the /30. Allow bridge-local
# traffic on the lab's own three bridges only (same bridge in and out: nothing reaches the host or beyond).
bridge_rules() {  # -I | -D
  local n br; for n in zcl_lan zcl_carrier zcl_core; do
    br="br-$(D network inspect -f '{{.Id}}' "$n" 2>/dev/null | cut -c1-12)"; [ "$br" = br- ] && continue
    sudo iptables "$1" DOCKER-USER -i "$br" -o "$br" -j ACCEPT 2>/dev/null
  done
}

teardown() {
  bridge_rules -D
  D rm -f zcl-kam zcl-rtpe zcl-pg zcl-reg1 zcl-reg2 zcl-rogue zcl-router zcl-phone zcl-app >/dev/null 2>&1
  D network rm zcl_lan zcl_carrier zcl_core >/dev/null 2>&1
  true
}
[ "${KEEP:-0}" = 1 ] || trap 'teardown' EXIT

images() {
  D image inspect "$KAMIMG" >/dev/null 2>&1 || D build -t "$KAMIMG" "$ROOT/deploy/compose/telephony/kamailio" >/dev/null
  D image inspect "$IMG" >/dev/null 2>&1 || D build -t "$IMG" - >/dev/null <<'EOF'
FROM ubuntu:26.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      sip-tester rtpengine-daemon iproute2 tcpdump python3 python3-psycopg iputils-ping openssl tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
EOF
  D image inspect "$PGIMG" >/dev/null 2>&1 || D build -t "$PGIMG" - >/dev/null <<'EOF'
FROM ubuntu:26.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql \
 && rm -rf /var/lib/apt/lists/*
EOF
}

# ------------------------------------------------------------------------------------------ setup
setup() {
  teardown
  D network create --internal --subnet 10.20.0.0/24 --gateway 10.20.0.1 zcl_lan >/dev/null
  # Docker needs a bridge address: it sits at .6 outside the /30 the appliance and router use
  D network create --internal --subnet 100.64.50.0/29 --gateway 100.64.50.6 zcl_carrier >/dev/null
  D network create --internal --subnet 198.51.100.0/24 --gateway 198.51.100.254 zcl_core >/dev/null
  bridge_rules -I
  local common=(-d --cap-add NET_ADMIN --cap-add NET_RAW -v "$LAB:/lab:ro" -v "$WORK:/work")
  D run "${common[@]}" --name zcl-app --hostname appliance --network zcl_lan --ip $SIP_IP \
    --sysctl net.ipv4.conf.all.rp_filter=0 --sysctl net.ipv4.conf.default.rp_filter=0 \
    -v "$ROOT/services/pbx-provisioner:/provisioner:ro" $IMG sleep infinity >/dev/null
  D network connect --ip $CAR zcl_carrier zcl-app
  D run "${common[@]}" --name zcl-router --network zcl_carrier --ip $ROUTER --sysctl net.ipv4.ip_forward=1 $IMG sleep infinity >/dev/null
  D network connect --ip 198.51.100.2 zcl_core zcl-router
  for c in reg1:$REG1 reg2:$REG2 rogue:$ROGUE; do
    D run "${common[@]}" --name "zcl-${c%%:*}" --network zcl_core --ip "${c#*:}" $IMG sleep infinity >/dev/null
    D exec "zcl-${c%%:*}" ip route add 100.64.50.0/30 via 198.51.100.2
  done
  D run "${common[@]}" --name zcl-phone --network zcl_lan --ip $PHONE $IMG sleep infinity >/dev/null
  # the appliance: carrier link as a /30, carrier-only routes, policy table for the carrier address
  D exec -i zcl-app sh -eu <<EOF
CIF=\$(ip -o -4 addr show | awk '/ $CAR\\// {print \$2}')
LIF=\$(ip -o -4 addr show | awk '/ $SIP_IP\\// {print \$2}')
ip addr del $CAR/29 dev \$CIF
ip addr add $CAR/30 dev \$CIF
ip route add default via 10.20.0.1 dev \$LIF
ip route add $REG1/32 via $ROUTER dev \$CIF
ip route add $REG2/32 via $ROUTER dev \$CIF
ip rule add from $CAR lookup 150 pref 1000
ip route add 100.64.50.0/30 dev \$CIF src $CAR table 150
ip route add $REG1/32 via $ROUTER dev \$CIF table 150
ip route add $REG2/32 via $ROUTER dev \$CIF table 150
ip route add unreachable default table 150
echo "\$CIF" > /work/carrier_if; echo "\$LIF" > /work/lan_if
EOF
  # PostgreSQL in the appliance namespace, with the repository's schema and every migration
  D run -d --name zcl-pg --network container:zcl-app -v "$ROOT/deploy/compose:/compose:ro" $PGIMG sh -c \
    'mkdir -p /run/pg && chown postgres /run/pg && su postgres -c "$(ls -d /usr/lib/postgresql/*/bin)/initdb -D /run/pg/data -U zen_admin --auth=trust >/dev/null" &&
     exec su postgres -c "$(ls -d /usr/lib/postgresql/*/bin)/postgres -D /run/pg/data -c listen_addresses=127.0.0.1 -k /run/pg"' >/dev/null
  local i; for i in $(seq 1 30); do D exec zcl-pg sh -c 'psql -h 127.0.0.1 -U zen_admin -d postgres -qtAc "SELECT 1"' >/dev/null 2>&1 && break; sleep 1; done
  D exec zcl-pg psql -h 127.0.0.1 -U zen_admin -d postgres -qc "CREATE DATABASE zenconnect" >/dev/null
  D exec zcl-pg psql -h 127.0.0.1 -U zen_admin -d zenconnect -v ON_ERROR_STOP=1 -q -v app_user=zen_app -v app_pass=lab \
    -v db_name=zenconnect -f /compose/initdb/sql/001_schema.sql >/dev/null || { echo "schema failed"; exit 1; }
  local f; for f in "$ROOT"/deploy/compose/migrations/*.sql; do
    { echo "BEGIN;"; cat "$f"; echo "COMMIT;"; } | D exec -i zcl-pg psql -h 127.0.0.1 -U zen_admin -d zenconnect -v ON_ERROR_STOP=1 -q >/dev/null 2>"$WORK/mig.err" \
      || { echo "migration $(basename "$f") failed: $(cat "$WORK/mig.err")"; exit 1; }
  done
  echo "     schema + $(ls "$ROOT"/deploy/compose/migrations/*.sql | wc -l) migrations applied (last: $(basename "$f"))"
}

sql() { D exec -i zcl-pg psql -h 127.0.0.1 -U zen_admin -d zenconnect -v ON_ERROR_STOP=1 -qtAX -c "$1"; }

seed() {
  local tenant
  tenant=$(sql "INSERT INTO tenants (slug, name, sip_domain) VALUES ('acme', 'Acme', 'acme.local') RETURNING id")
  TENANT=$tenant
  TID=$(sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode,
               caller_id_number, local_bind, peer_addresses) VALUES ('$tenant', 'carrier-a', 'sip.carrier.example', 5060, 'udp',
               'register', 'acme', true, 'trunk_number', '+97145550000', '$CAR', ARRAY['$REG1', '$REG2']::inet[]) RETURNING id")
  TOFF=$(sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode,
               caller_id_number, local_bind, peer_addresses, enabled) VALUES ('$tenant', 'carrier-b-disabled', 'sip2.carrier.example', 5060,
               'udp', 'register', 'acme2', true, 'trunk_number', '+97145560000', '$CAR', ARRAY['198.51.100.20']::inet[], false) RETURNING id")
  TMISS=$(sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, username, register, caller_id_mode,
               caller_id_number, local_bind, peer_addresses) VALUES ('$tenant', 'carrier-c-other-if', 'sip3.carrier.example', 5060,
               'udp', 'register', 'acme3', true, 'trunk_number', '+97145570000', '100.64.60.2', ARRAY['198.51.100.30']::inet[]) RETURNING id")
  sql "ALTER ROLE zen_pbx_provisioner PASSWORD 'lab'; ALTER ROLE zen_kamailio PASSWORD 'lab'" >/dev/null
}

provision() {  # run the real provisioner trunk code in the appliance namespace -> JSON
  D exec -e ZC_CARRIER_IPS="${1:-}" -e SIP_IP=$SIP_IP -e PGHOST=127.0.0.1 -e PGDATABASE=zenconnect -e PGUSER=zen_pbx_provisioner \
    -e PGPASSWORD=lab -e OUT_DIR=/tmp/zen -e CREDS_FILE=/tmp/creds.json -e SPEC_FILE=/tmp/spec.json zcl-app \
    python3 -I /lab/provision.py
}

start_edge() {  # $1 = ZC_CARRIER_IPS ("" = feature off)
  D rm -f zcl-kam zcl-rtpe >/dev/null 2>&1
  local T="$ROOT/deploy/compose/telephony"
  mkdir -p "$WORK/certs"
  [ -s "$WORK/certs/server.pem" ] || openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$SIP_IP" \
    -keyout "$WORK/certs/server.key" -out "$WORK/certs/server.pem" >/dev/null 2>&1
  chmod 644 "$WORK/certs/"*
  D run -d --name zcl-rtpe --network container:zcl-app -e SIP_IP=$SIP_IP -e ZC_CARRIER_IPS="$1" -e RTPE_LOG_LEVEL=6 \
    -v "$T/rtpengine/entrypoint.sh:/entry.sh:ro" --entrypoint sh $IMG /entry.sh >/dev/null
  D run -d --name zcl-kam --network container:zcl-app -e SIP_IP=$SIP_IP -e ZC_CARRIER_IPS="$1" \
    -e KAM_DB_PASSWORD=lab -e KAM_AUTH_SECRET=labsecret -e KAM_TOPOH_KEY=labtopohkey -e POSTGRES_DB=zenconnect \
    -v "$T/kamailio/kamailio.cfg.tpl:/etc/kamailio/kamailio.cfg.tpl:ro" \
    -v "$T/kamailio/entrypoint.sh:/usr/local/bin/zen-kamailio-entrypoint:ro" \
    -v "$WORK/certs:/etc/kamailio/certs:ro" $KAMIMG >/dev/null
  local i; for i in $(seq 1 30); do
    D exec zcl-kam kamcmd -s unix:/run/kamailio/kamailio_ctl core.uptime >/dev/null 2>&1 && return 0; sleep 0.5
  done
  echo "kamailio did not start:"; D logs --tail 40 zcl-kam; return 1
}
edge_reload() { D exec zcl-kam kamcmd -s unix:/run/kamailio/kamailio_ctl permissions.addressReload >/dev/null; }
listeners() { D exec zcl-app ss -H -lntu 2>/dev/null | awk '{print $1, $5}' | sort -u; }

# sipp <container> <name> <remote|-> <scenario> <local ip> <port> [extra...]; rc in $WORK/<name>.rc
sippr() {
  local c=$1 name=$2 remote=$3 sf=$4 ip=$5 port=$6; shift 6
  local r=(); [ "$remote" != - ] && r=("$remote")
  D exec "$c" sh -c "cd /work && timeout 60 sipp ${r[*]} -sf /work/$sf -i $ip -p $port -m 1 -nostdin -timeout 25s -timeout_error -cid_str zclab-%u-%p \
    -trace_msg -message_file /work/$name.msg -trace_err -error_file /work/$name.err $* >/work/$name.out 2>&1; echo \$? > /work/$name.rc"
}
rc() { cat "$WORK/$1.rc" 2>/dev/null || echo none; }
gen() {  # template output KEY=VALUE...
  local src=$1 dst=$2; shift 2; cp "$LAB/sipp/$src" "$WORK/$dst"
  local kv; for kv in "$@"; do sed -i "s|__${kv%%=*}__|${kv#*=}|g" "$WORK/$dst"; done
}
contact_params() { jq -r --arg n "$1" '.trunks[$n].contact_params' "$WORK/prov.json"; }

# ------------------------------------------------------------------------------------------ checks
check_off_no_listener() {
  start_edge "" || { fail off_no_listener "edge did not start"; return; }
  local l; l=$(listeners)
  info "listeners with the feature off:"; echo "$l" | sed 's/^/       /'
  if ! grep -q "$CAR" <<<"$l" && grep -q "$SIP_IP:5060" <<<"$l"; then
    pass off_no_listener "feature off: no socket on $CAR, edge listens on SIP_IP only"
  else fail off_no_listener "$l"; fi
}

check_off_refuses_bound() {
  provision "" > "$WORK/prov.json"
  local g; g=$(jq -r '[.trunks[] | select(.gateway)] | length' "$WORK/prov.json")
  local rows; rows=$(jq -c '.edge_rows' "$WORK/prov.json")
  edge_reload
  # a gateway rendered while the feature was on would still carry zb=: the edge must refuse, not send from SIP_IP
  gen fs_register.xml fs_reg_off.xml TID="$TID" OPTS="zt=$TID;zb=$CAR;zh=$REG1~5060~udp;zs=off" EXPECT=503
  sippr zcl-app fs_reg_off $SIP_IP:5060 fs_reg_off.xml $SIP_IP 5070
  gen expect_silence.xml silence_off.xml METHOD=OPTIONS TARGET=$CAR
  sippr zcl-reg1 silence_off $CAR:5060 silence_off.xml $REG1 5060
  info "gateways rendered: $g; edge rows: $rows; REGISTER with zb: rc=$(rc fs_reg_off) ($(grep -ho 'SIP/2.0 503[^\r]*' "$WORK/fs_reg_off.msg" | head -1)); peer OPTIONS to $CAR: rc=$(rc silence_off)"
  if [ "$g" = 0 ] && [ "$rows" = "[]" ] && [ "$(rc fs_reg_off)" = 0 ] && [ "$(rc silence_off)" = 0 ]; then
    pass off_refuses_bound "feature off: bound trunks get no gateway and no edge rows; a bound REGISTER is refused 503 (never sent from SIP_IP); nothing answers on $CAR"
  else fail off_refuses_bound "gateways=$g rows=$rows reg=$(rc fs_reg_off) silence=$(rc silence_off)"; fi
}

check_phone_path() {  # $1 = label
  gen phone_uas.xml phone_uas.xml
  gen fs_call_phone.xml fs_call_phone.xml
  sippr zcl-phone "phone_$1" - phone_uas.xml $PHONE 5060 & local p=$!
  sleep 1
  sippr zcl-app "fsph_$1" $SIP_IP:5060 fs_call_phone.xml $SIP_IP 5070
  wait $p
  if [ "$(rc "phone_$1")" = 0 ] && [ "$(rc "fsph_$1")" = 0 ]; then
    pass "phone_path_$1" "call to a phone: Via, Contact (topology hiding) and SDP name SIP_IP, nothing of the carrier side or inside"
  else fail "phone_path_$1" "phone=$(rc "phone_$1") fs=$(rc "fsph_$1") $(tail -n 3 "$WORK/phone_$1.err" 2>/dev/null)"; fi
}

check_on_listener() {
  start_edge "$CAR" || { fail on_listener "edge did not start"; return; }
  D exec -d zcl-app tcpdump -i any -nn -U -w /work/on.pcap 'not port 5432 and not port 2223 and not port 9900' >/dev/null
  sleep 1
  local l; l=$(listeners)
  info "listeners with ZC_CARRIER_IPS=$CAR (udp only):"; echo "$l" | sed 's/^/       /'
  if grep -q "^udp $CAR:5060" <<<"$l" && ! grep -q "^tcp $CAR" <<<"$l" && ! grep -q "0.0.0.0:5060\|\*:5060" <<<"$l"; then
    pass on_listener "feature on: UDP 5060 on $CAR only (no TCP/TLS unless ZC_CARRIER_TRANSPORTS asks), no wildcard socket"
  else fail on_listener "$l"; fi
  grep -q "car-$CAR" <(D logs zcl-rtpe 2>&1) && info "rtpengine: media interface car-$CAR"
}

check_on_provision() {
  provision "$CAR" > "$WORK/prov.json"; edge_reload
  local a b c dns rows
  a=$(jq -c '.trunks["carrier-a"] | [.carrier, .gateway]' "$WORK/prov.json")
  b=$(jq -c '.trunks["carrier-b-disabled"] | [.carrier, .gateway]' "$WORK/prov.json")
  c=$(jq -c '.trunks["carrier-c-other-if"] | [.carrier, .gateway]' "$WORK/prov.json")
  dns=$(jq -c '.dns_lookups' "$WORK/prov.json"); rows=$(jq -c '.edge_rows' "$WORK/prov.json")
  info "carrier-a $a, disabled $b, other interface $c; DNS lookups $dns"
  info "edge rows $rows"; info "carrier-a Contact parameters: $(contact_params carrier-a)"
  if [ "$a" = '["ready",true]' ] && [ "$b" = '["ready",false]' ] && [ "$c" = '["missing",false]' ] && [ "$dns" = "[]" ] \
     && [ "$(jq '[.edge_rows[] | select(.[4] | test("@"))] | length' "$WORK/prov.json")" = 2 ] \
     && ! grep -q "198.51.100.20\|198.51.100.30" <<<"$rows"; then
    pass on_provision "provisioner: bound trunk ready (2 static peers, media = peers), disabled and wrong-interface trunks get no gateway and no edge rows; 0 DNS lookups"
  else fail on_provision "a=$a b=$b c=$c dns=$dns rows=$rows"; fi
}

check_register_out() {
  gen reg_uas.xml reg_uas.xml
  gen fs_register.xml fs_reg.xml TID="$TID" OPTS="$(contact_params carrier-a)" EXPECT=200
  sippr zcl-reg1 reg1 - reg_uas.xml $REG1 5060 & local p=$!
  sleep 1
  sippr zcl-app fs_reg $SIP_IP:5060 fs_reg.xml $SIP_IP 5070
  wait $p
  info "registrar saw: $(grep -m1 '^Via:' "$WORK/reg1.msg" | tr -d '\r') | $(grep -m1 '^Contact:' "$WORK/reg1.msg" | tr -d '\r')"
  if [ "$(rc reg1)" = 0 ] && [ "$(rc fs_reg)" = 0 ]; then
    pass register_out "REGISTER leaves from $CAR to static peer $REG1; Via and Contact name $CAR; no SIP_IP, loopback or z* parameters"
  else fail register_out "registrar=$(rc reg1) fs=$(rc fs_reg) $(tail -n 3 "$WORK/reg1.err" 2>/dev/null)"; fi
}

check_register_failover() {
  gen fs_register.xml fs_reg2.xml TID="$TID" OPTS="$(contact_params carrier-a)" EXPECT=200
  sippr zcl-reg2 reg2 - reg_uas.xml $REG2 5060 & local p=$!
  sleep 1
  local t0=$SECONDS
  sippr zcl-app fs_reg2 $SIP_IP:5060 fs_reg2.xml $SIP_IP 5070
  wait $p
  local took=$((SECONDS - t0))
  if [ "$(rc reg2)" = 0 ] && [ "$(rc fs_reg2)" = 0 ] && D logs zcl-kam 2>&1 | grep -q "ZEN-CARRIER-NEXT REGISTER to $REG2"; then
    pass register_failover "first registrar silent: after the timeout the REGISTER goes to the second static peer $REG2 (${took}s), same source $CAR"
  else fail register_failover "reg2=$(rc reg2) fs=$(rc fs_reg2) took=${took}s"; fi
}

check_call_out() {
  gen carrier_uas.xml carrier_uas.xml
  gen fs_invite.xml fs_invite.xml TID="$TID" OPTS="$(contact_params carrier-a)"
  sippr zcl-reg1 car_uas - carrier_uas.xml $REG1 5060 & local p=$!
  sleep 1
  sippr zcl-app fs_out $SIP_IP:5060 fs_invite.xml $SIP_IP 5070
  wait $p
  info "carrier saw: $(grep -m1 '^Contact:' "$WORK/car_uas.msg" | tr -d '\r') | $(grep -m1 '^Record-Route:' "$WORK/car_uas.msg" | tr -d '\r') | $(grep -m1 '^c=' "$WORK/car_uas.msg" | tr -d '\r')"
  if [ "$(rc car_uas)" = 0 ] && [ "$(rc fs_out)" = 0 ]; then
    pass call_out "outbound call: INVITE from $CAR with Via/Contact/Record-Route/SDP (c= and o=) on $CAR, nothing inside leaks; carrier's BYE comes back in-dialog to FreeSWITCH"
  else fail call_out "carrier=$(rc car_uas) fs=$(rc fs_out) $(tail -n 4 "$WORK/car_uas.err" "$WORK/fs_out.err" 2>/dev/null)"; fi
}

check_call_in() {
  rm -f "$WORK/car_rtp_port" "$WORK/fs_rtp_port"
  gen fs_uas.xml fs_uas.xml TID="$TID"
  gen carrier_uac.xml carrier_uac.xml MEDIA_IP=$REG1 HOLD=9000
  sippr zcl-app fs_uas - fs_uas.xml $SIP_IP 5070 & local p=$!
  sleep 1
  sippr zcl-reg1 car_in $CAR:5060 carrier_uac.xml $REG1 5060 & local q=$!
  local i; for i in $(seq 1 40); do [ -s "$WORK/car_rtp_port" ] && [ -s "$WORK/fs_rtp_port" ] && break; sleep 0.25; done
  local cp fp; cp=$(tr -dc 0-9 < "$WORK/car_rtp_port" 2>/dev/null); fp=$(tr -dc 0-9 < "$WORK/fs_rtp_port" 2>/dev/null)
  info "RTPEngine ports: carrier side $CAR:$cp, inside 127.0.0.1:$fp"
  local in out
  # carrier -> inside
  D exec zcl-app python3 -I /lab/rtp.py recv 127.0.0.1 30002 3 > "$WORK/rtp_in.txt" & local r=$!
  sleep 0.3; D exec zcl-reg1 python3 -I /lab/rtp.py send $REG1 40002 $CAR "${cp:-1}" 50 >/dev/null; wait $r
  # inside -> carrier
  D exec zcl-reg1 python3 -I /lab/rtp.py recv $REG1 40002 3 > "$WORK/rtp_out.txt" & r=$!
  sleep 0.3; D exec zcl-app python3 -I /lab/rtp.py send 127.0.0.1 30002 127.0.0.1 "${fp:-1}" 50 >/dev/null; wait $r
  wait $q; wait $p
  in=$(cat "$WORK/rtp_in.txt"); out=$(cat "$WORK/rtp_out.txt")
  info "RTP carrier->FreeSWITCH: $in; FreeSWITCH->carrier: $out"
  if [ "$(rc car_in)" = 0 ] && [ "$(rc fs_uas)" = 0 ] && [[ "$in" == "received 50 from 127.0.0.1:"* ]] \
     && [[ "$out" == "received 50 from $CAR:$cp" ]]; then
    pass call_in "inbound call from static peer: FreeSWITCH gets X-Zen-Trunk and loopback media, carrier gets Contact/SDP on $CAR; RTP both ways through $CAR:$cp"
  else fail call_in "carrier=$(rc car_in) fs=$(rc fs_uas) in='$in' out='$out' $(tail -n 3 "$WORK/car_in.err" "$WORK/fs_uas.err" 2>/dev/null)"; fi
}

check_media_allowlist() {
  gen carrier_uac_expect.xml media_bad.xml MEDIA_IP=198.51.100.99 EXPECT=488
  sippr zcl-reg1 media_bad $CAR:5060 media_bad.xml $REG1 5060
  if [ "$(rc media_bad)" = 0 ]; then
    pass media_allowlist "a peer offering media from 198.51.100.99 (not a media network of the trunk) is refused 488"
  else fail media_allowlist "rc=$(rc media_bad)"; fi
}

check_strangers_dropped() {
  gen expect_silence.xml s_inv.xml METHOD=INVITE TARGET=$CAR
  gen expect_silence.xml s_opt.xml METHOD=OPTIONS TARGET=$CAR
  gen expect_silence.xml s_reg.xml METHOD=REGISTER TARGET=$CAR
  sippr zcl-rogue s_rogue_inv $CAR:5060 s_inv.xml $ROGUE 5060
  sippr zcl-rogue s_rogue_reg $CAR:5060 s_reg.xml $ROGUE 5061
  sippr zcl-router s_router_opt $CAR:5060 s_opt.xml $ROUTER 5060
  # the peer itself, but from another source port than its trunk's (UDP rows pin the port)
  sippr zcl-reg1 s_peer_port $CAR:5060 s_opt.xml $REG1 5070
  # positive control: the configured peer from its SIP port is answered
  gen options_ok.xml opt_ok.xml TARGET=$CAR
  sippr zcl-reg1 peer_ok $CAR:5060 opt_ok.xml $REG1 5060
  info "stranger INVITE rc=$(rc s_rogue_inv), stranger REGISTER rc=$(rc s_rogue_reg), provider router OPTIONS rc=$(rc s_router_opt), peer from wrong port rc=$(rc s_peer_port) (0 = no answer at all); control: peer OPTIONS answered rc=$(rc peer_ok)"
  if [ "$(rc s_rogue_inv)" = 0 ] && [ "$(rc s_rogue_reg)" = 0 ] && [ "$(rc s_router_opt)" = 0 ] && [ "$(rc s_peer_port)" = 0 ] \
     && [ "$(rc peer_ok)" = 0 ]; then
    pass strangers_dropped "INVITE/REGISTER/OPTIONS on $CAR from non-peers (stranger, provider router, peer from another port) get no answer at all; the configured peer gets 200"
  else fail strangers_dropped "inv=$(rc s_rogue_inv) reg=$(rc s_rogue_reg) router=$(rc s_router_opt) port=$(rc s_peer_port) control=$(rc peer_ok)"; fi
}

check_disabled_trunk() {
  # trunk B (disabled) has peer 198.51.100.20: give the stranger that address for this check
  D exec zcl-rogue ip addr add 198.51.100.20/24 dev eth0 2>/dev/null
  gen expect_silence.xml s_dis.xml METHOD=INVITE TARGET=$CAR
  sippr zcl-rogue s_disabled $CAR:5060 s_dis.xml 198.51.100.20 5060
  # now disable trunk A too: its peers lose their rows, the gateway goes away
  sql "UPDATE sip_trunks SET enabled = false WHERE id = '$TID'" >/dev/null
  provision "$CAR" > "$WORK/prov_dis.json"; edge_reload
  gen expect_silence.xml s_dis2.xml METHOD=INVITE TARGET=$CAR
  sippr zcl-reg1 s_disabled_a $CAR:5060 s_dis2.xml $REG1 5060
  local g; g=$(jq -c '.trunks["carrier-a"].gateway' "$WORK/prov_dis.json")
  local rows; rows=$(jq -c '.edge_rows' "$WORK/prov_dis.json")
  sql "UPDATE sip_trunks SET enabled = true WHERE id = '$TID'" >/dev/null
  provision "$CAR" > /dev/null; edge_reload
  info "disabled trunk B peer INVITE rc=$(rc s_disabled); trunk A disabled: gateway=$g, edge rows=$rows, its peer's INVITE rc=$(rc s_disabled_a)"
  if [ "$(rc s_disabled)" = 0 ] && [ "$(rc s_disabled_a)" = 0 ] && [ "$g" = false ] && [ "$rows" = "[]" ]; then
    pass disabled_trunk "disabled bound trunks: no gateway (no REGISTER), no edge rows, their peers' INVITEs get no answer"
  else fail disabled_trunk "b=$(rc s_disabled) a=$(rc s_disabled_a) gw=$g rows=$rows"; fi
}

check_tcp_listener() {  # ZC_CARRIER_TRANSPORTS opens exactly what it names (listeners only; calls run over UDP here)
  D exec zcl-app pkill tcpdump; sleep 1
  D rm -f zcl-kam >/dev/null
  local T="$ROOT/deploy/compose/telephony"
  D run -d --name zcl-kam --network container:zcl-app -e SIP_IP=$SIP_IP -e ZC_CARRIER_IPS="$CAR" -e ZC_CARRIER_TRANSPORTS=udp,tcp \
    -e KAM_DB_PASSWORD=lab -e KAM_AUTH_SECRET=labsecret -e KAM_TOPOH_KEY=labtopohkey -e POSTGRES_DB=zenconnect \
    -v "$T/kamailio/kamailio.cfg.tpl:/etc/kamailio/kamailio.cfg.tpl:ro" \
    -v "$T/kamailio/entrypoint.sh:/usr/local/bin/zen-kamailio-entrypoint:ro" -v "$WORK/certs:/etc/kamailio/certs:ro" $KAMIMG >/dev/null
  sleep 3
  local l; l=$(listeners | grep "$CAR")
  info "carrier listeners with ZC_CARRIER_TRANSPORTS=udp,tcp: $(tr '\n' ' ' <<<"$l")"
  if grep -q "^udp $CAR:5060" <<<"$l" && grep -q "^tcp $CAR:5060" <<<"$l" && ! grep -q ":5061" <<<"$l"; then
    pass tcp_listener "ZC_CARRIER_TRANSPORTS=udp,tcp: UDP and TCP 5060 on $CAR, no TLS listener"
  else fail tcp_listener "$l"; fi
}

check_missing_interface() {  # an address that is not on the host: no listener, edge still up for phones
  D rm -f zcl-kam >/dev/null
  local T="$ROOT/deploy/compose/telephony"
  D run -d --name zcl-kam --network container:zcl-app -e SIP_IP=$SIP_IP -e ZC_CARRIER_IPS="100.64.60.2" \
    -e KAM_DB_PASSWORD=lab -e KAM_AUTH_SECRET=labsecret -e KAM_TOPOH_KEY=labtopohkey -e POSTGRES_DB=zenconnect \
    -v "$T/kamailio/kamailio.cfg.tpl:/etc/kamailio/kamailio.cfg.tpl:ro" \
    -v "$T/kamailio/entrypoint.sh:/usr/local/bin/zen-kamailio-entrypoint:ro" -v "$WORK/certs:/etc/kamailio/certs:ro" $KAMIMG >/dev/null
  sleep 3
  local l; l=$(listeners); local up; up=$(D exec zcl-kam kamcmd -s unix:/run/kamailio/kamailio_ctl core.uptime 2>/dev/null | grep -c uptime)
  gen fs_register.xml fs_reg_miss.xml TID="$TID" OPTS="$(contact_params carrier-a)" EXPECT=503
  sippr zcl-app fs_reg_miss $SIP_IP:5060 fs_reg_miss.xml $SIP_IP 5070
  info "ZC_CARRIER_IPS=100.64.60.2 (not on this host): $(D logs zcl-kam 2>&1 | grep -m1 'not configured on this host')"
  if [ "$up" = 1 ] && ! grep -q "100.64" <<<"$l" && [ "$(rc fs_reg_miss)" = 0 ]; then
    pass missing_interface "carrier address missing on the host: edge starts for phones with no carrier listener; a bound REGISTER is refused 503, not sent elsewhere"
  else fail missing_interface "up=$up reg=$(rc fs_reg_miss) $l"; fi
}

check_policy_route() {
  local out; out=$(D exec zcl-app python3 -I -c "
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(('$CAR', 0))
for dst in ('203.0.113.5', '$REG1'):
    try:
        s.sendto(b'x', (dst, 9)); print(dst, 'sent')
    except OSError as e:
        print(dst, e.strerror)
" 2>&1)
  info "$(tr '\n' ';' <<<"$out")"
  if grep -qE "203.0.113.5 (Network is unreachable|No route to host)" <<<"$out" && grep -q "$REG1 sent" <<<"$out"; then
    pass policy_route "from $CAR only carrier routes exist: 203.0.113.5 unreachable (never out the default/NAT route), $REG1 reachable"
  else fail policy_route "$out"; fi
}

check_capture() {
  D exec zcl-app pkill tcpdump; sleep 1
  local cif lif; cif=$(cat "$WORK/carrier_if"); lif=$(cat "$WORK/lan_if")
  D exec zcl-app tcpdump -nn -r /work/on.pcap 2>/dev/null > "$WORK/on.txt"
  local dns car_bad lan_bad n_car
  dns=$(grep -cE '\.53: |\.53 >|domain' "$WORK/on.txt")
  n_car=$(grep -c "^[0-9:.]* $cif " "$WORK/on.txt")
  # every packet sent on the carrier link comes from the carrier address and goes to a configured peer
  car_bad=$(grep "^[0-9:.]* $cif  *Out " "$WORK/on.txt" | grep -vE "IP $CAR\.[0-9]+ > ($REG1|$REG2|$ROUTER)\.[0-9]+:" | grep -v ' ARP' | head -3)
  # nothing of the carrier side ever appears on the phone/Internet side
  lan_bad=$(grep "^[0-9:.]* $lif " "$WORK/on.txt" | grep -E "100\.64\.50\.|198\.51\.100\." | head -3)
  local to_strangers; to_strangers=$(grep -E "IP $CAR\.[0-9]+ > ($ROGUE|198\.51\.100\.20|$ROUTER)\.[0-9]+: (UDP|SIP)" "$WORK/on.txt" | head -3)
  info "capture: $(wc -l < "$WORK/on.txt") packets, $n_car on the carrier link, DNS packets: $dns"
  if [ "$dns" = 0 ] && [ -z "$car_bad" ] && [ -z "$lan_bad" ] && [ -z "$to_strangers" ] && [ "$n_car" -gt 0 ]; then
    pass capture "packet capture: 0 DNS packets; everything sent on the carrier link is from $CAR to a configured peer; nothing sent to strangers or disabled peers; no carrier traffic on the phone/NAT side"
  else fail capture "dns=$dns car_bad='$car_bad' lan_bad='$lan_bad' strangers='$to_strangers'"; fi
  cp "$WORK/on.txt" "$WORK/capture.txt"
}

check_db_rules() {
  local t="$TENANT" r ok=1
  try() {  # expect_ok|expect_fail sql label
    if sql "$2" >/dev/null 2>"$WORK/db.err"; then r=ok; else r=fail; fi
    if [ "expect_$r" != "$1" ]; then ok=0; info "unexpected $r: $3 $(head -c 160 "$WORK/db.err")"; fi
  }
  local base="INSERT INTO sip_trunks (tenant_id, name, host, auth_mode, username, caller_id_mode"
  try expect_fail "$base, local_bind) VALUES ('$t', 'x1', 'h.example', 'register', 'u', 'extension', '$CAR')" "bind without peers"
  try expect_fail "$base, peer_addresses) VALUES ('$t', 'x2', 'h.example', 'register', 'u', 'extension', ARRAY['$REG1']::inet[])" "peers without bind"
  try expect_fail "$base, local_bind, peer_addresses) VALUES ('$t', 'x3', 'h.example', 'register', 'u', 'extension', '10.0.0.0/8', ARRAY['$REG1']::inet[])" "bind is a network"
  try expect_fail "$base, local_bind, peer_addresses) VALUES ('$t', 'x4', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['0.0.0.0/0']::inet[])" "wildcard peer"
  try expect_fail "$base, local_bind, peer_addresses, public_address) VALUES ('$t', 'x5', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['$REG1']::inet[], '203.0.113.1')" "bind + public_address"
  try expect_fail "$base, local_bind, peer_addresses, outbound_proxy) VALUES ('$t', 'x6', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['$REG1']::inet[], 'proxy.example')" "bind + outbound proxy (DNS)"
  try expect_fail "INSERT INTO sip_trunks (tenant_id, name, host, auth_mode, inbound_cidrs, register, caller_id_mode, local_bind, peer_addresses) VALUES ('$t', 'x7', 'h.example', 'ip', ARRAY['0.0.0.0/0']::cidr[], false, 'extension', '$CAR', ARRAY['$REG1']::inet[])" "bind + 0.0.0.0/0 inbound"
  try expect_fail "$base, local_bind, peer_addresses, media_cidrs) VALUES ('$t', 'x8', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['$REG1']::inet[], ARRAY['198.51.0.0/16']::cidr[])" "media /16"
  try expect_fail "$base, local_bind, peer_addresses) VALUES ('$t', 'x9', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['$REG1','$REG1']::inet[])" "duplicate peer"
  try expect_ok "$base, local_bind, peer_addresses, media_cidrs) VALUES ('$t', 'x10', 'h.example', 'register', 'u', 'extension', '$CAR', ARRAY['$REG1','$REG2']::inet[], ARRAY['198.51.100.0/24']::cidr[])" "valid bound trunk"
  try expect_ok "$base) VALUES ('$t', 'x11', 'h.example', 'register', 'u', 'extension')" "unbound trunk as before"
  sql "DELETE FROM sip_trunks WHERE name IN ('x10', 'x11')" >/dev/null
  if [ $ok = 1 ]; then
    pass db_rules "migration 050: bind needs static peers, no wildcard/wide/duplicate addresses, no public_address or outbound proxy with a bind; unbound trunks unchanged"
  else fail db_rules "see above"; fi
}

# ------------------------------------------------------------------------------------------ run
images
setup
seed
info "trunks: carrier-a $TID (bound $CAR, peers $REG1 $REG2), carrier-b disabled $TOFF, carrier-c bound to 100.64.60.2 $TMISS"
check_db_rules
check_off_no_listener
check_off_refuses_bound
check_phone_path off
check_on_listener
check_on_provision
check_register_out
D exec zcl-reg1 pkill sipp 2>/dev/null   # registrar 1 silent for the failover check
check_register_failover
check_call_out
check_call_in
check_media_allowlist
check_strangers_dropped
check_disabled_trunk
check_phone_path on
check_policy_route
check_capture
D logs zcl-kam > "$WORK/kamailio.log" 2>&1
check_tcp_listener
check_missing_interface
echo
echo "carrier-interface lab summary:"; printf '  %s\n' "${SUMMARY[@]}"
echo "  work dir: $WORK (SIPp messages *.msg, capture.txt, kamailio.log)"
[ "${KEEP:-0}" = 1 ] && echo "  lab left running (KEEP=1)"
exit $FAILED
