#!/usr/bin/env bash
# ZenConnect Phase 1 (dev-scale telephony core) acceptance tests.
#   tests/phase1_test.sh                 run all checks
#   tests/phase1_test.sh echo flood      run only the named checks
# SIPp runs under sudo because playing RTP from a pcap needs raw sockets.
# Credentials come from deploy/compose/secrets/sip-credentials.json (generated, 600) and are never printed.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
PCAP=/usr/share/sip-tester/g711a.pcap
SIPP_IMAGE=zenconnect/sipp:test
WEBRTC_IMAGE=zenconnect/webrtc-test:dev
WORK=$(mktemp -d /tmp/zen_p1.XXXXXX); chmod 700 "$WORK"
# SIPP_DEBUG=1: keep SIPp stderr, error traces and screens, plus the message logs, in
# tests/output/phase1-sipp (git-ignored). For a test server only, not for CI.
SIPP_DEBUG=${SIPP_DEBUG:-0}
DBG="$ROOT/tests/output/phase1-sipp"
[ "$SIPP_DEBUG" = 1 ] && mkdir -p "$DBG"
save_debug() {
  [ "$SIPP_DEBUG" = 1 ] || return 0
  sudo cp -r "$WORK"/. "$DBG"/ 2>/dev/null
  sudo chown -R "$(id -u):$(id -g)" "$DBG" 2>/dev/null
  return 0
}
trap 'save_debug; sudo rm -rf "$WORK"' EXIT

[ -f "$COMPOSE_DIR/.env" ] || { echo "missing $COMPOSE_DIR/.env - run 'make up' first" >&2; exit 2; }
[ -f "$CREDS" ] || { echo "missing $CREDS - run 'make provision'" >&2; exit 2; }
set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP
A=acme.local
G=globex.local

ALL=(edge tls tenant xtenant register echo rtpengine topo srtp webrtc webrtc_console console_phone multi_call ext blindxfer attxfer park pickup
     ringgroup hunt timecond recording pay_record pay_voicemail conf voicemail mwi cdr two_phones queue_phones cdr_recovery load flood)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")

declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
# What fail says is kept where the messages and logs are not: say it with key=value results (numbers, short words),
# never with a line of a SIP message. deploy/appliance/test/real-stack.sh prints only these.

pw()    { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs()    { "${DC[@]}" exec -T freeswitch fs_cli -x "$1"; }
kam()   { "${DC[@]}" exec -T kamailio kamcmd -s unix:/run/kamailio/kamailio_ctl "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1"; }
app_sql() {  # tenant_uuid sql
  "${DC[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres psql -h 127.0.0.1 -U "$APP_DB_USER" -d "$POSTGRES_DB" \
    -qtAX -c "SET app.tenant_id = '$1'" -c "$2"
}
tenant_id() { admin_sql "SELECT id FROM tenants WHERE sip_domain = '$1'"; }

# sipp wrappers (sudo for raw-socket RTP). Remaining args are passed through.
sipp_() {
  if [ "$SIPP_DEBUG" = 1 ]; then
    (cd "$DBG" && sudo timeout 150 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 120s -timeout_error -trace_err -trace_screen "$@" >>"$DBG/sipp.out" 2>&1)
  else
    sudo timeout 150 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 120s -timeout_error "$@" >/dev/null 2>&1
  fi
}
register() {  # ext port [domain] [password]
  local d=${3:-$A} p=${4:-}
  [ -n "$p" ] || p=$(pw "$d" "$1")
  sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$p" -key domain "$d" -m 1 -p "$2" -recv_timeout 5000
}
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
# register, then answer the MWI NOTIFY FreeSWITCH may send right after (if any) so it does not
# land in the next scenario on that port
reg_ready() { register "$1" "$2" "${3:-$A}" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name [extra...]  -> background; pid in $! ; message log in $WORK/<name>.msg
  local sf=$1 port=$2 mport=$3 name=$4; shift 4
  if [ "$SIPP_DEBUG" = 1 ]; then
    (cd "$DBG" && exec sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -m 1 -p "$port" -mp "$mport" -rtp_echo -aa \
      -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$name.msg" -trace_err "$@" >>"$DBG/sipp-uas-$name.out" 2>&1) &
  else
    sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -m 1 -p "$port" -mp "$mport" -rtp_echo -aa \
      -key domain "$A" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$name.msg" "$@" >/dev/null 2>&1 &
  fi
}
uac() {  # from_ext dest port mport hold_ms [extra...]
  local from=$1 dest=$2 port=$3 mport=$4 hold=$5; shift 5
  sipp_ -sf "$SC/uac_auth.xml" -s "$dest" -au "$from" -ap "$(pw $A "$from")" -key from_user "$from" -key domain "$A" \
    -key pcap "$PCAP" -d "$hold" -m 1 -p "$port" -mp "$mport" "$@"
}
# epoch seconds (float) of the first <METHOD> request in a sipp message log
msg_time() {
  sudo awk -v m="$2" '
    /^-+ [0-9]{4}-[0-9]{2}-[0-9]{2}T/ { split($2, dt, "T"); sub(/Z$/, "", dt[2]); split(dt[2], t, ":"); ts = t[1] * 3600 + t[2] * 60 + t[3] }
    $1 == m && $3 ~ /^SIP\/2\.0/ { print ts; exit }' "$1" 2>/dev/null
}

cdr_mark() { "${DC[@]}" exec -T freeswitch touch /tmp/zen_cdr_mark; }
cdr_since_mark() {  # "dest|cause|rtp_in|rtp_out|mos" per A-leg XML CDR since cdr_mark
  "${DC[@]}" exec -T freeswitch sh -c '
    for f in $(find /var/log/freeswitch/xml_cdr -name "a_*.xml" -newer /tmp/zen_cdr_mark 2>/dev/null); do
      v() { grep -oE "<$1>[^<]*" "$f" | head -1 | cut -d">" -f2; }
      echo "$(v destination_number)|$(v hangup_cause)|$(v rtp_audio_in_packet_count)|$(v rtp_audio_out_packet_count)|$(v rtp_audio_in_mos)"
    done'
}

# ---------------------------------------------------------------------------------------------
check_edge() {
  local bad=() svc cid st listen
  for svc in freeswitch kamailio rtpengine webphone; do
    cid=$("${DC[@]}" ps -q "$svc"); st=$([ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid")
    [ "$st" = healthy ] || bad+=("$svc=${st:-missing}")
  done
  listen=$(ss -Hlntu)
  for p in udp:5060 tcp:5060 tcp:5061 tcp:8443 tcp:8080; do
    grep -qE "${p%:*} .* $IP:${p#*:} " <<<"$listen" || bad+=("listener_${p/:/_}=missing")
  done
  grep -qE ":8021 " <<<"$listen" && ! grep -qE "127\.0\.0\.1:8021 " <<<"$listen" && bad+=("esl_8021=exposed")
  grep -qE ":2223 " <<<"$listen" && ! grep -qE "127\.0\.0\.1:2223 " <<<"$listen" && bad+=("rtpengine_control=exposed")
  sudo -n ufw status | grep -qE '^(5070|2223|8021)' && bad+=("ufw_internal_port=open")
  local prof; prof=$(fs "sofia status profile internal")
  grep -qE '^RTP-IP\s+127\.0\.0\.1' <<<"$prof" || bad+=("freeswitch_rtp_on_loopback=no")
  if [ ${#bad[@]} -eq 0 ]; then
    pass edge "freeswitch/kamailio/rtpengine/webphone healthy; edge udp/tcp 5060, tls 5061, wss 8443; web 8080; FS media + control ports on loopback"
  else fail edge "${bad[*]}"; fi
}

check_tls() {
  local out ca="$COMPOSE_DIR/certs/ca.crt" v5061 v8443 p i
  # Kamailio needs a moment after a (re)start (certs.sh restarts it) before 5061/8443 accept connections
  for p in 5061 8443; do
    for i in $(seq 1 30); do timeout 1 bash -c "</dev/tcp/$IP/$p" 2>/dev/null && break; sleep 0.5; done
  done
  out=$(echo | timeout 5 openssl s_client -connect "$IP:5061" -tls1_3 2>/dev/null)
  # strict verification against this install's CA, including the IP SAN. TLS 1.3 servers send session
  # tickets after the handshake and s_client prints the session block (with "Verify return code") again
  # for each ticket it reads before closing, so keep only the first one.
  v5061=$(echo | timeout 5 openssl s_client -connect "$IP:5061" -CAfile "$ca" -verify_ip "$IP" -verify_return_error 2>/dev/null \
          | grep -m1 -oE 'Verify return code: [0-9]+ \([^)]*\)')
  v8443=$(echo | timeout 5 openssl s_client -connect "$IP:8443" -CAfile "$ca" -verify_ip "$IP" -verify_return_error 2>/dev/null \
          | grep -m1 -oE 'Verify return code: [0-9]+ \([^)]*\)')
  info "5061: $v5061; 8443: $v8443 (CA $(openssl x509 -in "$ca" -noout -subject 2>/dev/null | sed 's/^subject=//'))"
  local t5061=no t8443=no
  grep -q 'TLSv1.3' <<<"$out" && t5061=yes
  echo | timeout 5 openssl s_client -connect "$IP:8443" -tls1_3 2>/dev/null | grep -q TLSv1.3 && t8443=yes
  if [ $t5061 = yes ] && [ $t8443 = yes ] && [ "$v5061" = "Verify return code: 0 (ok)" ] && [ "$v8443" = "Verify return code: 0 (ok)" ]; then
    pass tls "SIP-TLS 5061 and WSS 8443 negotiate TLSv1.3 ($(grep -oE 'Cipher is [A-Z0-9_]+' <<<"$out" | head -1 | cut -d' ' -f3)); certificate verifies against the install CA (certs/ca.crt)"
  else
    v5061=$(grep -oE '[0-9]+' <<<"$v5061" | head -1); v8443=$(grep -oE '[0-9]+' <<<"$v8443" | head -1)
    fail tls "TLS 1.3 / CA verification failed: tls13_5061=$t5061 tls13_8443=$t8443 verify_5061=${v5061:-none} verify_8443=${v8443:-none}"
  fi
}

check_tenant() {
  local ok=1 note=()
  register 1000 25060 "$A" || { ok=0; note+=("acme_own_password=rejected"); }
  register 1000 25061 "$G" || { ok=0; note+=("globex_own_password=rejected"); }
  if register 1000 25061 "$G" "$(pw $A 1000)"; then ok=0; note+=("other_tenant_password=accepted"); fi
  if [ -n "${FS_DEFAULT_PASSWORD:-}" ]; then
    if register 1000 25061 "$A" "$FS_DEFAULT_PASSWORD"; then ok=0; note+=("old_lab_password_acme=accepted"); fi
    if register 1000 25061 "$IP" "$FS_DEFAULT_PASSWORD"; then ok=0; note+=("old_lab_password_address=accepted"); fi
  else note+=("(no FS_DEFAULT_PASSWORD in .env to try)"); fi
  local n; n=$(admin_sql "SELECT count(*) FROM sip_subscribers WHERE length(ha1) = 32")
  info "subscribers with HA1 only: $n; plaintext password column: $(admin_sql "SELECT count(*) FROM information_schema.columns WHERE table_name='sip_subscribers' AND column_name='password'")"
  if [ $ok -eq 1 ]; then pass tenant "per-tenant digest auth from PostgreSQL (HA1); other tenant's password and old shared lab password rejected ${note[*]}"
  else fail tenant "${note[*]}"; fi
}

check_xtenant() {
  local rc
  sipp_ -sf "$SC/uac_expect_reject.xml" -s 1001 -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 -key domain "$A" \
       -key to_domain "$G" -m 1 -p 25063 -mp 26100; rc=$?
  if [ $rc -eq 0 ]; then
    pass xtenant "acme 1000 -> 1001@globex.local refused with 403 by the edge"
  else fail xtenant "cross-tenant INVITE was not refused with 403: sipp_rc=$rc"; fi
}

check_register() {
  local reg valid_rc=0 invalid_rc=0 path_status=stored later=not-checked all
  register 1000 25060 || { valid_rc=$?; info "1000@acme with correct password: not registered"; }
  if register 1004 25069 "$A" "wrong-password-$RANDOM"; then info "1004 with WRONG password was accepted"; else invalid_rc=$?; fi
  lookup() { local rc; fs "sofia status profile internal reg 1000" 2>&1; rc=$?; [ $rc -eq 0 ] || echo "(exit $rc)"; }
  all=$(lookup)
  reg=$(grep -A1 "^User:.*1000@$A" <<<"$all")
  if ! grep -q 'fs_path=' <<<"$reg"; then
    # One lookup decides. The second only tells a list that is late from a phone that is not there.
    path_status=missing
    sleep 1
    later=missing
    if lookup | grep -A1 "^User:.*1000@$A" | grep -q 'fs_path='; then later=stored; fi
  fi
  if [ -z "$reg" ]; then path_status=no-entry; fi
  # The restore job retains only the summary. Report numeric outcomes, never SIP messages.
  local result="initial_rc=$initial_register_rc valid_rc=$valid_rc invalid_rc=$invalid_rc edge_path=$path_status later=$later"
  echo "Registration: $result"
  # The script registers 1000 before its first check: that is the first phone after a restore, so it counts too.
  if [ "$initial_register_rc" -eq 0 ] && [ "$valid_rc" -eq 0 ] && [ "$invalid_rc" -ne 0 ] && [ "$path_status" = stored ]; then pass register "1000@acme registers via edge (Path stored); wrong password rejected ($result)"
  else fail register "registration checks failed ($result)"; fi
}

check_echo() {
  local cdr in out mos rc
  cdr_mark
  uac 1000 9196 25062 26000 5000; rc=$?
  if [ $rc -ne 0 ]; then fail echo "call to 9196 failed: sipp_rc=$rc"; return; fi
  sleep 1
  cdr=$(cdr_since_mark | grep '^9196|' | head -1)
  IFS='|' read -r _ cause in out mos <<<"$cdr"
  info "9196 CDR: cause=$cause rtp_in=$in rtp_out=$out in_MOS=$mos"
  if [ "$cause" = NORMAL_CLEARING ] && [ "${in:-0}" -gt 50 ] && [ "${out:-0}" -gt 50 ]; then
    pass echo "echo call 9196: answered, ${in} RTP pkts in / ${out} out at the PBX, MOS ${mos:-n/a}"
  else fail echo "echo call 9196: cause=${cause:-none} rtp_in=${in:-none} rtp_out=${out:-none} mos=${mos:-none}"; fi
}

check_rtpengine() {
  uac 1000 9196 25062 26000 5000 & local p=$!
  sleep 3.5
  local cid st pub_in priv_in pub_ep priv_ep
  # the phone call (SIPp Call-IDs are N-pid@IP); other sessions may linger (rtpengine --final-timeout)
  cid=$(python3 "$TOOLS/rtpengine_ng.py" list | grep "@$IP" | tail -1)
  st=$(python3 "$TOOLS/rtpengine_ng.py" stats "$cid")
  wait $p; local rc=$?
  pub_in=$(jq '[.legs[] | select(.rtcp|not) | select(.endpoint != "127.0.0.1") | .packets] | add // 0' <<<"$st")
  priv_in=$(jq '[.legs[] | select(.rtcp|not) | select(.endpoint == "127.0.0.1") | .packets] | add // 0' <<<"$st")
  info "rtpengine call $cid: phone->relay $pub_in pkts, PBX(127.0.0.1)->relay $priv_in pkts, sipp rc=$rc"
  if [ "$rc" -eq 0 ] && [ "$pub_in" -gt 50 ] && [ "$priv_in" -gt 50 ]; then
    pass rtpengine "RTPEngine relays both directions: $pub_in pkts from phone, $priv_in from PBX (PBX media only on loopback)"
  else fail rtpengine "relay counters phone=${pub_in:-none} pbx=${priv_in:-none} rc=$rc"; fi
}

check_topo() {
  local log="$WORK/topo.msg" leaks="" vias
  sudo "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uac_auth.xml" -s 9196 -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 \
    -key domain "$A" -key pcap "$PCAP" -d 1500 -m 1 -p 25062 -mp 26000 -timeout 30s -timeout_error \
    -trace_msg -message_file "$log" >/dev/null 2>&1
  # Only what the phone RECEIVED (responses), not what it sent.
  # The result names what was seen, not the lines it was in.
  seen() { sudo awk '/message received/ {r=1; next} /message sent/ {r=0} r' "$log" | grep -cE "$1"; }
  local what n masked=no
  for what in 'product:FreeSWITCH|mod_sofia' 'loopback_address:127\.0\.0\.1' 'inside_port::5070' 'inside_path:fs_path'; do
    n=$(seen "${what#*:}"); [ "$n" -eq 0 ] || leaks+="${leaks:+ }${what%%:*}=$n"
  done
  sudo grep -q '^Contact: <sip:'"$IP"';line=sr-' "$log" && masked=yes
  vias=$(sudo awk '/message received/ {r=1; next} /message sent/ {r=0} r' "$log" | grep -c '^Via:.*:5070')
  info "phone saw $(sudo grep -c 'message received' "$log") messages; lines with inside details: ${leaks:-none}"
  if [ -z "$leaks" ] && [ "$vias" -eq 0 ] && [ $masked = yes ]; then
    pass topo "topology hiding: no PBX address/port/product in headers or SDP; PBX Contact masked by the edge"
  else fail topo "lines with inside details: ${leaks:-leaks=0} inner_vias=$vias contact_masked=$masked"; fi
}

check_srtp() {
  [ -x "$VENV/bin/python" ] || { python3 -m venv "$VENV" && "$VENV/bin/pip" install -q pylibsrtp >/dev/null; }
  local pwf="$WORK/pw" out
  ( umask 077; pw $A 1000 > "$pwf" )
  out=$("$VENV/bin/python" "$TOOLS/srtp_call.py" --host "$IP" --user 1000 --domain "$A" --password-file "$pwf" --dest 9196 2>&1 | tail -1)
  rm -f "$pwf"   # WORK is copied into the CI debug output on exit
  info "$out"
  if jq -e '.tls == "TLSv1.3" and .final_response == 200 and .answer_protocol == "RTP/SAVP"
            and .srtp_received_decrypted > 100 and .srtp_received_bad == 0 and .bye_response == 200' <<<"$out" >/dev/null 2>&1; then
    pass srtp "SIP over TLS 1.3 + SDES-SRTP ($(jq -r .answer_crypto <<<"$out")): $(jq -r .srtp_sent <<<"$out") sent, $(jq -r .srtp_received_decrypted <<<"$out") echoed back and decrypted"
  else
    out=$(jq -r '"tls13=\(if .tls == "TLSv1.3" then "yes" else "no" end) response=\(.final_response) savp=\(if .answer_protocol == "RTP/SAVP" then "yes" else "no" end) crypto=\(if .answer_crypto then "yes" else "no" end) sent=\(.srtp_sent) decrypted=\(.srtp_received_decrypted) bad=\(.srtp_received_bad) bye=\(.bye_response)"' <<<"$out" 2>/dev/null)
    fail srtp "SRTP call: ${out:-tool_result=none}"
  fi
}

check_webrtc() {
  docker image inspect "$WEBRTC_IMAGE" >/dev/null 2>&1 || docker build -q -t "$WEBRTC_IMAGE" "$ROOT/tests/webrtc" >/dev/null
  local out
  out=$(docker run --rm --network host --shm-size=256m -e URL="https://$IP:8080/" -e EXT=1002 -e DOMAIN="$A" \
          -e PASSWORD="$(pw $A 1002)" -e DEST=9196 -e HOLD_MS=6000 "$WEBRTC_IMAGE" 2>&1 | tail -1)
  info "$out"
  if jq -e '.registered and .callState == "confirmed" and .stats.dtlsState == "connected"
            and .stats.inboundPackets > 100 and .stats.outboundPackets > 100' <<<"$out" >/dev/null 2>&1; then
    pass webrtc "Chromium web phone: WSS register + call to 9196 in $(jq -r .setupMs <<<"$out") ms, DTLS $(jq -r .stats.dtlsState <<<"$out") ($(jq -r '.stats.srtpCipher // "SRTP"' <<<"$out")), $(jq -r .stats.codec <<<"$out"), packets in $(jq -r .stats.inboundPackets <<<"$out") / out $(jq -r .stats.outboundPackets <<<"$out")"
  else fail webrtc "web phone: $out"; fi
}

# the web console's browser softphone: SIP over wss://SIP_IP:9443/sip/ws (nginx -> Kamailio 127.0.0.1:8088)
check_webrtc_console() {
  docker image inspect "$WEBRTC_IMAGE" >/dev/null 2>&1 || docker build -q -t "$WEBRTC_IMAGE" "$ROOT/tests/webrtc" >/dev/null
  local out
  out=$(docker run --rm --network host --shm-size=256m -e URL="https://$IP:8080/" -e WSS="wss://$IP:9443/sip/ws" -e EXT=1003 \
          -e DOMAIN="$A" -e PASSWORD="$(pw $A 1003)" -e DEST=9196 -e HOLD_MS=4000 "$WEBRTC_IMAGE" 2>&1 | tail -1)
  info "$out"
  if jq -e '.registered and .callState == "confirmed" and .stats.dtlsState == "connected"
            and .stats.inboundPackets > 80 and .stats.outboundPackets > 80' <<<"$out" >/dev/null 2>&1; then
    pass webrtc_console "browser softphone through the console: wss://$IP:9443/sip/ws register + call to 9196 in $(jq -r .setupMs <<<"$out") ms, DTLS $(jq -r .stats.dtlsState <<<"$out"), packets in $(jq -r .stats.inboundPackets <<<"$out") / out $(jq -r .stats.outboundPackets <<<"$out")"
  else fail webrtc_console "console softphone: $out"; fi
}

# The web console's own softphone (agent desktop, JsSIP with HA1) in headless Chromium: sign in as the agent
# linked to 1001, call 9196 from the browser, then extension 1000 calls 1001 and the browser answers.
check_console_phone() {
  local logins="$COMPOSE_DIR/secrets/web-admin-logins.txt" out
  [ -s "$logins" ] || { fail console_phone "no web console logins (web-admin-seed.sh)"; return; }
  docker build -q -t "$WEBRTC_IMAGE" "$ROOT/tests/webrtc" >/dev/null
  local apw; apw=$(awk '$0 ~ " alice@acme.local " {for (i=1;i<=NF;i++) if ($i=="alice@acme.local") print $(i+1)}' "$logins")
  local tid; tid=$(tenant_id "$A")
  docker run --rm --network host --shm-size=256m --entrypoint node -e BASE="https://$IP:9443" -e TID="$tid" \
    -e EMAIL=alice@acme.local -e PASSWORD="$apw" -e DEST=9196 -e HOLD_MS=4000 -e WAIT_INCOMING_MS=20000 \
    "$WEBRTC_IMAGE" console_phone.mjs > "$WORK/console_phone.out" 2>&1 &
  local b=$! i
  for i in $(seq 1 90); do grep -q ready_for_queue "$WORK/console_phone.out" && break; sleep 1; done
  cdr_mark
  uac 1000 1001 25062 26000 8000 >/dev/null 2>&1   # extension 1000 (SIPp) calls 1001, rings the browser
  local rc=$?
  wait $b
  out=$(tail -1 "$WORK/console_phone.out")
  local cdr; cdr=$(cdr_since_mark | head -3 | tr '\n' ' ')
  info "$out"
  info "CDRs: $cdr; caller 1000 rc=$rc"
  if jq -e '.signedIn and .phoneReady and .outbound.ended and .incoming.rang and .incoming.ended' <<<"$out" >/dev/null 2>&1; then
    pass console_phone "console softphone (wss://$IP:9443/sip/ws, HA1 login): calls 9196 and answers a call from 1000"
  else fail console_phone "console softphone: $out"; fi
}

# Several calls at once on the console's phone (1001) with 1002 and 1003 as plain web phones: call waiting, a page
# refresh during calls, conference, transfer after asking and without, park and pick-up, and a closed page.
check_multi_call() {
  local logins="$COMPOSE_DIR/secrets/web-admin-logins.txt" out
  [ -s "$logins" ] || { fail multi_call "no web console logins (web-admin-seed.sh)"; return; }
  docker build -q -t "$WEBRTC_IMAGE" "$ROOT/tests/webrtc" >/dev/null
  local apw; apw=$(awk '$0 ~ " alice@acme.local " {for (i=1;i<=NF;i++) if ($i=="alice@acme.local") print $(i+1)}' "$logins")
  docker run --rm --network host --shm-size=512m --entrypoint node -e BASE="https://$IP:9443" -e PHONE="https://$IP:8080/" \
    -e WSS="wss://$IP:9443/sip/ws" -e TID="$(tenant_id "$A")" -e DOMAIN="$A" -e EMAIL=alice@acme.local -e PASSWORD="$apw" \
    -e PW2="$(pw $A 1002)" -e PW3="$(pw $A 1003)" "$WEBRTC_IMAGE" multi_call.mjs > "$WORK/multi_call.out" 2>&1
  sed 's/^/     /' "$WORK/multi_call.out"
  out=$(tail -1 "$WORK/multi_call.out")
  if jq -e '.passed > 0 and (.failed | length) == 0' <<<"$out" >/dev/null 2>&1; then
    pass multi_call "several calls on the console phone: waiting, refresh, conference, both transfers, park, closed page ($(jq -r .passed <<<"$out") checks)"
  else fail multi_call "console phone: $out"; fi
}

check_ext() {
  local n=5 ok=0 i u cdrs
  reg_ready 1001 25071 || { fail ext "1001 could not register: registered=no"; return; }
  cdr_mark
  for ((i = 1; i <= n; i++)); do
    uas uas_answer.xml 25071 27010 "ext$i"; u=$!
    sleep 0.5
    if uac 1000 1001 25062 26000 3000 && wait $u; then ok=$((ok + 1)); else wait $u 2>/dev/null; fi
  done
  sleep 1
  cdrs=$(cdr_since_mark | grep -c '^1001|NORMAL_CLEARING|')
  info "1000->1001: $ok/$n calls completed on both ends, $cdrs NORMAL_CLEARING CDRs"
  if [ $ok -eq $n ] && [ "$cdrs" -eq $n ]; then pass ext "$n/$n extension calls 1000->1001 via edge + RTPEngine (PBX reaches callee through Path)"
  else fail ext "extension calls: completed=$ok/$n clean_cdrs=$cdrs"; fi
}

check_blindxfer() {
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail blindxfer "registration failed"; return; }
  uas uas_refer.xml 25071 27010 bx_1001 -key refer_to 1002; local b=$!
  uas uas_answer.xml 25072 27020 bx_1002; local c=$!
  sleep 0.5
  uac 1000 1001 25062 26000 8000; local ra=$?
  wait $b; local rb=$?; wait $c; local rc=$?
  info "caller rc=$ra, transferor 1001 (REFER->202, NOTIFY, BYE) rc=$rb, target 1002 answered+BYE rc=$rc"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ]; then pass blindxfer "blind transfer: 1001 REFERs caller to 1002; caller ends up talking to 1002"
  else fail blindxfer "rc caller=$ra transferor=$rb target=$rc"; fi
}

check_attxfer() {
  # Target 1023: SIPp replays identical DTMF pcaps, so a repeated digit (the 00 in 1002) would look
  # like one RFC 2833 event to the PBX. Four distinct digits avoid that test-tool artefact.
  reg_ready 1001 25071 && reg_ready 1023 25072 || { fail attxfer "registration failed"; return; }
  local t0 tb tc
  t0=$(date +%s.%N)
  local D; D=$(dirname "$PCAP")/dtmf_2833_
  uas uas_attxfer.xml 25071 27010 ax_1001 -key pcap "$PCAP" -key p_star "${D}star.pcap" -key p_4 "${D}4.pcap" \
    -key p_d1 "${D}1.pcap" -key p_d2 "${D}0.pcap" -key p_d3 "${D}2.pcap" -key p_d4 "${D}3.pcap"; local b=$!
  uas uas_answer.xml 25072 27020 ax_1023; local c=$!
  sleep 0.5
  uac 1000 1001 25062 26000 15000 & local a=$!
  wait $b; local rb=$?; tb=$(date +%s.%N)
  wait $c; local rc=$?; tc=$(date +%s.%N)
  wait $a; local ra=$?
  local db dc; db=$(awk -v a="$t0" -v b="$tb" 'BEGIN{printf "%.1f", b-a}'); dc=$(awk -v a="$t0" -v b="$tc" 'BEGIN{printf "%.1f", b-a}')
  info "transferor 1001 hung up at +${db}s (rc=$rb); target 1023 call ended at +${dc}s (rc=$rc); caller rc=$ra"
  # target must outlive the transferor: it was bridged to the caller, who hangs up at ~+16 s
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ] && awk -v b="$db" -v c="$dc" 'BEGIN{exit !(c > b + 3)}'; then
    pass attxfer "attended transfer (*4 + 1023 as RFC 2833 DTMF): consult call to 1023, transferor hangs up, caller bridged to 1023"
  else fail attxfer "rc caller=$ra transferor=$rb target=$rc; transferor end +${db}s, target end +${dc}s"; fi
}

check_park() {
  local lot="zen_$A" parked after
  uac 1000 '*70' 25062 26000 12000 & local a=$!
  sleep 4
  parked=$(fs "valet_info $lot" | grep -oE '<extension[^>]*>70[0-9]{2}' | grep -oE '70[0-9]{2}$' | head -1)
  sipp_ -sf "$SC/uac_wait_bye.xml" -s "${parked:-7001}" -au 1004 -ap "$(pw $A 1004)" -key from_user 1004 -key domain "$A" \
     -key pcap "$PCAP" -m 1 -p 25064 -mp 28000 & local c=$!
  sleep 3
  after=$(fs "valet_info $lot" | grep -cE '<extension')
  wait $a; local ra=$?; wait $c; local rc=$?
  info "caller parked in slot ${parked:-none}; slots in use after retrieval: $after; caller rc=$ra; retriever (1004 dials ${parked:-?}, gets caller's BYE) rc=$rc"
  if [ -n "$parked" ] && [ "$after" -eq 0 ] && [ $ra -eq 0 ] && [ $rc -eq 0 ]; then
    pass park "park *70 -> slot $parked; 1004 dials $parked and is bridged to the parked caller"
  else fail park "slot='${parked}' after=$after rc caller=$ra retriever=$rc"; fi
}

check_pickup() {
  reg_ready 1001 25071 || { fail pickup "1001 could not register"; return; }
  uas uas_ring.xml 25071 27010 pk_1001; local b=$!
  sleep 0.5
  uac 1000 1001 25062 26000 9000 & local a=$!
  sleep 2.5
  sipp_ -sf "$SC/uac_wait_bye.xml" -s '**1001' -au 1004 -ap "$(pw $A 1004)" -key from_user 1004 -key domain "$A" \
     -key pcap "$PCAP" -m 1 -p 25064 -mp 28000; local rc=$?
  wait $a; local ra=$?; wait $b; local rb=$?
  info "1001 ringing then CANCEL rc=$rb; 1004 dials **1001 and gets the caller (until caller's BYE) rc=$rc; caller rc=$ra"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ]; then pass pickup "directed pickup **1001: 1004 answers the call ringing at 1001; 1001 gets CANCEL"
  else fail pickup "rc caller=$ra ringing=$rb picker=$rc"; fi
}

group_test() {  # name number
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail "$1" "registration failed"; return 1; }
  uas uas_ring.xml 25071 27010 "${1}_1001"; local b=$!
  uas uas_answer.xml 25072 27020 "${1}_1002"; local c=$!
  sleep 0.5
  uac 1000 "$2" 25062 26000 3000; GR_A=$?
  wait $b; GR_B=$?; wait $c; GR_C=$?
  GR_I1=$(msg_time "$WORK/${1}_1001.msg" INVITE); GR_C1=$(msg_time "$WORK/${1}_1001.msg" CANCEL)
  GR_I2=$(msg_time "$WORK/${1}_1002.msg" INVITE)
}

check_ringgroup() {
  group_test ringgroup 6000 || return
  local gap; gap=$(awk -v a="${GR_I1:-0}" -v b="${GR_I2:-99}" 'BEGIN{d=b-a; if(d<0)d=-d; printf "%.2f", d}')
  info "6000: INVITE to 1001 and 1002 ${gap}s apart; 1002 answered (rc=$GR_C), 1001 cancelled (rc=$GR_B), caller rc=$GR_A"
  if [ $GR_A -eq 0 ] && [ $GR_B -eq 0 ] && [ $GR_C -eq 0 ] && awk -v g="$gap" 'BEGIN{exit !(g < 1)}'; then
    pass ringgroup "ring group 6000 rings 1001+1002 together (${gap}s apart); 1002 answers, 1001 is cancelled"
  else fail ringgroup "rc caller=$GR_A 1001=$GR_B 1002=$GR_C gap=${gap}s"; fi
}

check_hunt() {
  group_test hunt 6001 || return
  local ring seq
  ring=$(awk -v a="${GR_I1:-0}" -v b="${GR_C1:-0}" 'BEGIN{printf "%.1f", b-a}')
  seq=$(awk -v c="${GR_C1:-99}" -v i="${GR_I2:-0}" 'BEGIN{exit !(i >= c)}' && echo yes || echo no)
  info "6001: 1001 rang ${ring}s then CANCEL; 1002 offered only after that: $seq; rc caller=$GR_A 1001=$GR_B 1002=$GR_C"
  if [ $GR_A -eq 0 ] && [ $GR_B -eq 0 ] && [ $GR_C -eq 0 ] && [ "$seq" = yes ] && awk -v r="$ring" 'BEGIN{exit !(r >= 4)}'; then
    pass hunt "hunt group 6001: 1001 rings ${ring}s, then 1002 rings and answers (sequential)"
  else fail hunt "rc caller=$GR_A 1001=$GR_B 1002=$GR_C ring=${ring}s sequential=$seq"; fi
}

check_timecond() {
  local mark tags
  mark=$(admin_sql "SELECT now()")
  fs "global_setvar zen_fake_hour=10" >/dev/null
  uac 1000 6100 25062 26000 1500; local r1=$?
  fs "global_setvar zen_fake_hour=22" >/dev/null
  uac 1000 6100 25062 26000 1500; local r2=$?
  fs "global_setvar zen_fake_hour=" >/dev/null
  sleep 2
  tags=$(admin_sql "SELECT string_agg(route_tag || ':' || destination_number, ',' ORDER BY start_stamp) FROM cdrs
                    WHERE inserted_at >= '$mark' AND route_tag IN ('open','closed')")
  info "fake hour 10 then 22 -> CDR route:destination = $tags (sipp rc $r1/$r2)"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [ "$tags" = "open:9196,closed:*991005" ]; then
    pass timecond "time condition 6100: 10:00 -> open (echo), 22:00 -> closed (voicemail); clock faked via global var zen_fake_hour"
  else fail timecond "route tags '$tags' rc=$r1/$r2"; fi
}

check_recording() {
  reg_ready 1003 25073 || { fail recording "1003 could not register"; return; }
  local mark path size
  mark=$(admin_sql "SELECT now()")
  uas uas_answer.xml 25073 27030 rec_1003; local b=$!
  sleep 0.5
  uac 1000 1003 25062 26000 5000; local ra=$?
  wait $b; local rb=$?
  sleep 2
  path=$(admin_sql "SELECT recording_path FROM cdrs WHERE inserted_at >= '$mark' AND destination_number = '1003' ORDER BY id DESC LIMIT 1")
  size=$([ -n "$path" ] && "${DC[@]}" exec -T freeswitch stat -c %s "$path" 2>/dev/null)
  info "recording for 1000->1003: ${path:-none} (${size:-0} bytes); rc $ra/$rb"
  if [ -n "$path" ] && [ "${size:-0}" -gt 20000 ]; then pass recording "calls to 1003 are recorded: WAV ${size} bytes, path stored in the CDR"
  else fail recording "path='${path}' size=${size:-0}"; fi
}

check_conf() {
  local members
  uac 1000 3000 25064 28000 8000 -m 5 -l 5 -r 5 & local p=$!
  sleep 5
  members=$(fs "conference 3000-$A list count" | grep -v 'not found' | tr -dc '0-9')
  wait $p; local rc=$?
  info "conference 3000 members during call: ${members:-0}; sipp rc=$rc"
  if [ "${members:-0}" -eq 5 ] && [ $rc -eq 0 ]; then pass conf "5 callers joined conference 3000 (tenant-scoped room 3000-$A) and hung up cleanly"
  else fail conf "conference members=${members:-0} sipp_rc=$rc"; fi
}

vm_deposit() {  # target ext, via *99<ext>, audio after the greeting
  local vm_xml="$WORK/uac_vm.xml"
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_auth.xml" > "$vm_xml"
  sipp_ -sf "$vm_xml" -s "*99$1" -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 -key domain "$A" \
     -key pcap "$PCAP" -d 12000 -m 1 -p 25066 -mp 29000
}

check_voicemail() {
  local before after
  before=$(fs "vm_boxcount 1005@$A" | cut -d: -f1 | tr -dc '0-9'); before=${before:-0}
  local vm_xml="$WORK/uac_vm2.xml"
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_auth.xml" > "$vm_xml"
  sipp_ -sf "$vm_xml" -s 1005 -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 -key domain "$A" \
     -key pcap "$PCAP" -d 12000 -m 1 -p 25066 -mp 29000
  local rc=$?
  sleep 2
  after=$(fs "vm_boxcount 1005@$A" | cut -d: -f1 | tr -dc '0-9'); after=${after:-0}
  info "voicemail box 1005@acme: new messages before=$before after=$after (sipp rc=$rc)"
  if [ $rc -eq 0 ] && [ "$after" -gt "$before" ]; then pass voicemail "call to unregistered 1005 answered by voicemail; message stored"
  else fail voicemail "voicemail: sipp_rc=$rc new_before=$before new_after=$after"; fi
}

check_mwi() {
  reg_ready 1004 25074 || { fail mwi "1004 could not register"; return; }
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p 25074 -timeout 45s \
     -trace_msg -message_file "$WORK/mwi.msg" >/dev/null 2>&1 & local n=$!
  vm_deposit 1004; local rc=$?
  wait $n; local rn=$?
  local waiting; waiting=$(sudo grep -m1 -E '^Messages-Waiting:' "$WORK/mwi.msg" 2>/dev/null | tr -d '\r')
  local voice; voice=$(sudo grep -m1 -E '^Voice-Message:' "$WORK/mwi.msg" 2>/dev/null | tr -d '\r')
  info "after voicemail to 1004 (rc=$rc): NOTIFY received rc=$rn -> '$waiting' '$voice'"
  if [ $rn -eq 0 ] && [ "$waiting" = "Messages-Waiting: yes" ]; then pass mwi "MWI: 1004 gets NOTIFY message-summary 'Messages-Waiting: yes' ($voice) after a new voicemail"
  else fail mwi "NOTIFY rc=$rn header='$waiting'"; fi
}

check_cdr() {
  local mark ta tg ok=0 i a_count g_view cdr_sel
  ta=$(tenant_id "$A"); tg=$(tenant_id "$G")
  mark=$(admin_sql "SELECT now()")
  for i in 1 2 3; do uac 1000 9196 25062 26000 1500 && ok=$((ok + 1)); done
  sleep 2
  a_count=$(app_sql "$ta" "SELECT count(*) FROM cdrs WHERE inserted_at >= '$mark' AND destination_number = '9196'")
  g_view=$(app_sql "$tg" "SELECT count(*) FROM cdrs WHERE tenant_id = '$ta'")
  local g_total; g_total=$(app_sql "$tg" "SELECT count(*) FROM cdrs WHERE tenant_id <> '$tg'")
  cdr_sel=$("${DC[@]}" exec -T -e PGPASSWORD="$FS_CDR_DB_PASSWORD" postgres psql -h 127.0.0.1 -U zen_cdr -d "$POSTGRES_DB" \
             -qtAX -c "SELECT count(*) FROM cdrs" 2>&1 | grep -c 'permission denied')
  info "completed calls=$ok; acme sees $a_count new CDRs; globex sees $g_view acme CDRs ($g_total non-globex); CDR writer SELECT denied=$cdr_sel"
  if [ "$ok" -eq 3 ] && [ "$a_count" -eq 3 ] && [ "$g_view" -eq 0 ] && [ "$g_total" -eq 0 ] && [ "$cdr_sel" -eq 1 ]; then
    pass cdr "CDRs in PostgreSQL: 3 completed calls = 3 rows for acme; globex (RLS) sees 0 acme rows; writer role is insert-only"
  else fail cdr "calls=$ok acme_rows=$a_count globex_sees=$g_view/$g_total writer_select_denied=$cdr_sel"; fi
}

# A recording that begins during a payment while pbx-control is stopped: the dial plan mutes it by the marker alone. Also
# what pbx-control relies on in the FreeSWITCH we ship: uuid_buglist names the file, and one eval starts and mutes.
check_pay_record() {
  local marker u i path b c reply oneshot_ms="" clear_ms="" bad="" listed="" clear_peak="" muted_peak="" muted_ms="" oneshot_ok="" oneshot_peak="" got
  local wav=/tmp/zen_pay_oneshot.wav
  peak() {  # file in the freeswitch container -> "<ms of sound, both channels> <highest sample>"
    "${DC[@]}" exec -T freeswitch cat "$1" 2>/dev/null | python3 -c '
import array, struct, sys
b = sys.stdin.buffer.read(); f = b.find(b"fmt "); d = b.find(b"data")
if f < 0 or d < 0: sys.exit("no wav")
ch, rate = struct.unpack("<HI", b[f + 10:f + 16]); x = b[d + 8:]
a = array.array("h", x[:len(x) // 2 * 2])
print(len(a) * 1000 // (ch * rate), max(map(abs, a), default=0))' 2>/dev/null
  }
  reg_ready 1003 25073 || { fail pay_record "1003 could not register"; return; }
  if ! "${DC[@]}" stop pbx-control >/dev/null 2>&1 || [ -n "$("${DC[@]}" ps -q --status running pbx-control 2>/dev/null || echo unknown)" ]; then
    "${DC[@]}" up -d --no-deps --wait pbx-control >/dev/null 2>&1
    fail pay_record "controller_stopped=no"
    return
  fi
  for marker in true false; do
    uas uas_answer.xml 25073 27030 "pr_$marker"; b=$!
    sleep 0.5
    uac 1000 9196 25062 26000 9000 & c=$!
    u=""
    for i in $(seq 20); do
      u=$(fs "show channels as json" | jq -r '[.rows[]? | select(.dest == "9196") | .uuid][0] // empty' 2>/dev/null)
      [ -n "$u" ] && break; sleep 0.25
    done
    [ -n "$u" ] || { bad=no_call; sudo kill "$b" 2>/dev/null; wait $b $c; break; }
    fs "uuid_setvar $u zc_pci_paused $marker" >/dev/null
    if [ $marker = true ]; then
      reply=$(fs "eval \${uuid_record($u start $wav)}\${uuid_record($u mask $wav)}")
      oneshot_ok=$(grep -o '+OK' <<<"$reply" | wc -l)
      sleep 1; fs "uuid_record $u stop $wav" >/dev/null
      got=$(peak $wav); oneshot_ms=${got% *}; oneshot_peak=${got#* }
    fi
    fs "uuid_transfer $u 1003 XML $A" >/dev/null
    sleep 3
    path=$(fs "uuid_getvar $u zen_recording")
    [ $marker = true ] && listed=$(fs "uuid_buglist $u" | grep -cF "<target>$path</target>")
    wait $b $c
    sleep 1; got=$(peak "$path")
    if [ $marker = true ]; then muted_ms=${got% *}; muted_peak=${got#* }; else clear_ms=${got% *}; clear_peak=${got#* }; fi
  done
  "${DC[@]}" exec -T freeswitch rm -f $wav
  "${DC[@]}" up -d --no-deps --wait pbx-control >/dev/null 2>&1 || bad=controller_restart
  if [ -z "$bad" ] && [ "$listed" = 1 ] && [ "$muted_peak" = 0 ] && [ "${muted_ms:-0}" -gt 1000 ] && [ "${clear_peak:-0}" -gt 500 ] \
     && [ "${clear_ms:-0}" -gt 1000 ] && [ "${oneshot_ms:-0}" -ge 500 ] && [ "$oneshot_ok" = 2 ] && [ "$oneshot_peak" = 0 ]; then
    pass pay_record "with pbx-control stopped, a call transferred during a payment is recorded as silence, and with sound without one (muted_ms=$muted_ms muted_peak=$muted_peak clear_ms=$clear_ms clear_peak=$clear_peak oneshot_ms=$oneshot_ms oneshot_peak=$oneshot_peak)"
  else fail pay_record "call=${bad:-ok} listed=${listed:-none} muted_ms=${muted_ms:-none} muted_peak=${muted_peak:-none} clear_ms=${clear_ms:-none} clear_peak=${clear_peak:-none} oneshot_ok=${oneshot_ok:-none} oneshot_ms=${oneshot_ms:-none} oneshot_peak=${oneshot_peak:-none}"; fi
}

# A caller whom a payment holds and who is sent to a mailbox leaves no message; the same caller without a payment does.
check_pay_voicemail() {
  local marker u i c before after held_new="" clear_new="" bad="" vm_xml="$WORK/uac_payvm.xml"
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_auth.xml" > "$vm_xml"
  for marker in true false; do
    before=$(fs "vm_boxcount 1005@$A" | tr -d '\r' | awk -F: '$1 ~ /^[0-9]+$/ {print $1}')
    [[ $before =~ ^[0-9]+$ ]] || { bad=mailbox; break; }
    sipp_ -sf "$vm_xml" -s 9196 -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 -key domain "$A" \
      -key pcap "$PCAP" -d 13000 -m 1 -p 25066 -mp 29000 & c=$!
    u=""
    for i in $(seq 20); do
      u=$(fs "show channels as json" | jq -r '[.rows[]? | select(.dest == "9196") | .uuid][0] // empty' 2>/dev/null)
      [ -n "$u" ] && break; sleep 0.25
    done
    [ -n "$u" ] || { bad=no_call; wait $c; break; }
    # Read the full fs_cli response. With pipefail, grep -q can close the pipe
    # after +OK and turn a successful command into a SIGPIPE failure (141).
    if ! fs "uuid_setvar $u zc_pci_paused $marker" | grep '^+OK' >/dev/null ||
       [ "$(fs "uuid_getvar $u zc_pci_paused" | tr -d '\r')" != "$marker" ]; then
      bad=marker
      wait "$c"
      break
    fi
    if ! fs "uuid_transfer $u *991005 XML $A" | grep '^+OK' >/dev/null; then
      bad=transfer
      wait "$c"
      break
    fi
    wait $c; sleep 2     # with a payment FreeSWITCH hangs up first, so the exit code says nothing
    after=$(fs "vm_boxcount 1005@$A" | tr -d '\r' | awk -F: '$1 ~ /^[0-9]+$/ {print $1}')
    [[ $after =~ ^[0-9]+$ ]] || { bad=mailbox; break; }
    i=$((10#$after - 10#$before))
    if [ $marker = true ]; then held_new=$i; else clear_new=$i; fi
  done
  if [ -z "$bad" ] && [ "$held_new" = 0 ] && [ "$clear_new" = 1 ]; then
    pass pay_voicemail "a caller sent to a mailbox during a payment leaves no message, and one without a payment does"
  else fail pay_voicemail "call=${bad:-ok} held_new=${held_new:-none} clear_new=${clear_new:-none}"; fi
}

# Call records in PostgreSQL when a callback or click-to-call rings two phones of one extension: one row for the phone
# that answered, also when both answer together, the call is cancelled, or pbx-control is gone (about 6 minutes).
phones_test() {  # check part text
  local out
  [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
  "$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
  IP=$IP DOMAIN=$A TID=$(tenant_id "$A") CREDS=$CREDS COMPOSE="$COMPOSE_DIR/docker-compose.yml" \
    timeout 1200 "$VENV/bin/python" "$TOOLS/two_phones.py" "$2" 2>&1 | tee "$WORK/$1.out" | sed 's/^/     /'
  out=$(tail -1 "$WORK/$1.out")
  if jq -e '.passed > 0 and (.failed | length) == 0' <<<"$out" >/dev/null 2>&1; then pass "$1" "$3 ($(jq -r .passed <<<"$out") checks)"
  else fail "$1" "$out"; fi
}
check_two_phones() {
  phones_test two_phones agent-first "callback and click-to-call to two phones: one cdrs row per answered call, for the phone that got it"
}
# The same for a queue call offered to an agent with three phones. Stops the ACD while it runs.
check_queue_phones() {
  phones_test queue_phones queue "queue call to an agent with three phones: one cdrs row, on the caller's leg"
}
# A call whose record PostgreSQL refuses is loaded later, once, also when the FreeSWITCH container is created again.
check_cdr_recovery() {
  local ta mark spool rc held kept rows i
  ta=$(tenant_id "$A"); mark=$(admin_sql "SELECT now()"); spool=/var/log/freeswitch/cdr-pg-csv
  # this company's rows only: the queue checks before may have left rows without one
  held="cat $spool/cdr-spool.sql* 2>/dev/null | grep -c \"VALUES (.$ta.,\""
  "${DC[@]}" stop cdr-recovery >/dev/null 2>&1
  admin_sql "REVOKE INSERT ON cdrs FROM zen_cdr"
  uac 1000 9196 25062 26000 1500; rc=$?
  sleep 2
  admin_sql "GRANT INSERT ON cdrs TO zen_cdr"
  kept=$("${DC[@]}" exec -T freeswitch sh -c "$held")
  "${DC[@]}" up -d --no-deps --force-recreate --wait freeswitch >/dev/null 2>&1
  "${DC[@]}" up -d --no-deps --wait cdr-recovery >/dev/null 2>&1
  for i in $(seq 45); do
    rows=$(app_sql "$ta" "SELECT count(*) FROM cdrs WHERE inserted_at >= '$mark' AND destination_number = '9196'")
    [ "$rows" -gt 0 ] && break; sleep 2
  done
  "${DC[@]}" restart cdr-recovery >/dev/null 2>&1; sleep 65    # reads the folder again from the start
  rows=$(app_sql "$ta" "SELECT count(*) FROM cdrs WHERE inserted_at >= '$mark' AND destination_number = '9196'")
  local left; left=$("${DC[@]}" exec -T freeswitch sh -c "$held")
  info "call rc=$rc; rows in the file while refused=$kept, afterwards=$left; rows in cdrs=$rows"
  if [ $rc -eq 0 ] && [ "$kept" = 1 ] && [ "$left" = 0 ] && [ "$rows" = 1 ]; then
    pass cdr_recovery "a refused call record outlives the FreeSWITCH container, is loaded once and leaves the file"
  else fail cdr_recovery "rc=$rc kept=$kept left=$left rows=$rows"; fi
}

check_load() {
  local total=200 rate=10 conc=40 rc failed ok peak cdr_ok
  cdr_mark
  sudo rm -f "$WORK/load.csv"
  sudo timeout 300 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uac_auth.xml" -s 9196 -au 1000 -ap "$(pw $A 1000)" \
      -key from_user 1000 -key domain "$A" -key pcap "$PCAP" -d 4000 -m $total -r $rate -l $conc -p 25068 -mp 30000 \
      -timeout 240s -trace_stat -stf "$WORK/load.csv" -fd 1 >/dev/null 2>&1 & local p=$!
  peak=0; local peak_mem=0 swap_used
  while kill -0 $p 2>/dev/null; do
    local c m; c=$(fs "show calls count" | grep -oE '^[0-9]+' | head -1)
    [ "${c:-0}" -gt "$peak" ] && peak=$c
    m=$(free -m | awk '/^Mem:/ {print $3}'); [ "$m" -gt "$peak_mem" ] && peak_mem=$m
    sleep 2
  done
  wait $p; rc=$?
  swap_used=$(free -m | awk '/^Swap:/ {print $3}')
  ok=$(sudo awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}' "$WORK/load.csv")
  failed=$(sudo awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="FailedCall(C)") c=i} END{print $c}' "$WORK/load.csv")
  sleep 2
  cdr_ok=$(cdr_since_mark | awk -F'|' '$1=="9196" && $2=="NORMAL_CLEARING" && $3>50 && $4>50' | wc -l)
  info "load: $total calls @ ${rate} CPS, limit $conc: ok=$ok failed=$failed peak calls=$peak; 2-way media CDRs=$cdr_ok; host RAM used peak ${peak_mem} MiB, swap used ${swap_used} MiB"
  if [ "$ok" = "$total" ] && [ "$failed" = 0 ] && [ "$cdr_ok" -eq "$total" ]; then
    pass load "$total/$total calls at ${rate} CPS through edge + RTPEngine (peak $peak concurrent), 0 failed, all 2-way RTP"
  else fail load "load: ok=$ok failed=$failed media_ok=$cdr_ok of $total (sipp rc=$rc)"; fi
}

check_flood() {
  local attacker=zen-flood-attacker legit=zen-flood-legit ban_ts ban_ms legit_ok attacker_after aip answered
  docker build -q -t "$SIPP_IMAGE" "$SC" >/dev/null || { fail flood "could not build $SIPP_IMAGE"; return; }
  kam htable.flush ipban >/dev/null 2>&1
  docker rm -f "$attacker" "$legit" >/dev/null 2>&1
  docker run -d --name "$legit" "$SIPP_IMAGE" "$IP:5060" -sf options.xml -m 8 -r 1 -nostdin \
     -trace_stat -stf /tmp/legit.csv -fd 1 >/dev/null
  docker run -d --name "$attacker" --entrypoint sleep "$SIPP_IMAGE" 120 >/dev/null
  aip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$attacker")
  sleep 1
  docker exec "$attacker" sipp "$IP:5060" -sf options.xml -m 600 -r 300 -nostdin -timeout 15s \
     -trace_stat -stf /tmp/att.csv -fd 1 >/dev/null 2>&1
  answered=$(docker exec "$attacker" cat /tmp/att.csv 2>/dev/null \
     | awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}')
  answered=${answered:-0}; ban_ms=$(( answered * 1000 / 300 ))
  docker wait "$legit" >/dev/null
  legit_ok=$(docker cp "$legit:/tmp/legit.csv" - 2>/dev/null | tar -xO 2>/dev/null \
     | awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}')
  ban_ts=$(docker logs --timestamps zenconnect-kamailio-1 2>&1 | grep "ZEN-BAN flood from $aip:" | tail -1 | awk '{print $1}')
  [ -n "$ban_ts" ] || ban_ms=-1
  docker exec "$attacker" sipp "$IP:5060" -sf options.xml -m 3 -r 1 -nostdin -timeout 10s >/dev/null 2>&1
  attacker_after=$?
  docker rm -f "$attacker" "$legit" >/dev/null 2>&1
  kam htable.flush ipban >/dev/null 2>&1
  info "attacker $aip: $answered of 600 OPTIONS answered before ban (~${ban_ms} ms); legit client 200 OK: ${legit_ok:-0}/8; attacker after ban rc=$attacker_after"
  if [ "$ban_ms" -ge 0 ] && [ "$ban_ms" -lt 2000 ] && [ "${legit_ok:-0}" = 8 ] && [ "$attacker_after" -ne 0 ]; then
    pass flood "OPTIONS flood banned in ~${ban_ms} ms (<2 s); legitimate client 8/8 answered during attack; banned IP gets no replies"
  else fail flood "ban_ms=$ban_ms legit_ok=${legit_ok:-0}/8 attacker_after_rc=$attacker_after"; fi
}

echo "ZenConnect Phase 1 tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
[ -f "$PCAP" ] || { echo "missing $PCAP (apt install sip-tester)"; exit 2; }
sudo -n true || { echo "passwordless sudo required for SIPp RTP"; exit 2; }
initial_register_rc=0
register 1000 25060 >/dev/null 2>&1 || initial_register_rc=$?   # caller identity used by most checks
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done

echo
echo "===== PHASE 1 SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
