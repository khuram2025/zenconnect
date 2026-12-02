#!/usr/bin/env bash
# ZenConnect Phase 1 (dev-scale telephony core) acceptance tests.
#   tests/phase1_test.sh              run all checks
#   tests/phase1_test.sh echo flood   run only the named checks
# SIPp runs under sudo because playing RTP from a pcap needs raw sockets.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
PCAP=/usr/share/sip-tester/g711a.pcap
SIPP_IMAGE=zenconnect/sipp:test

[ -f "$COMPOSE_DIR/.env" ] || { echo "missing $COMPOSE_DIR/.env - run 'make up' first" >&2; exit 2; }
set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP
PW=$FS_DEFAULT_PASSWORD

ALL=(edge tls register echo ext conf voicemail load flood)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")

declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

fs()    { "${DC[@]}" exec -T freeswitch fs_cli -x "$1"; }
kam()   { "${DC[@]}" exec -T kamailio kamcmd -s unix:/run/kamailio/kamailio_ctl "$@"; }
sipp_() { sudo timeout 120 sipp "$IP:5060" -nostdin -timeout 90s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "${2:-$PW}" -m 1 -p "$3" -recv_timeout 5000; }

cdr_mark() { "${DC[@]}" exec -T freeswitch touch /tmp/zen_cdr_mark; }
# Print "dest|hangup_cause|rtp_in_pkts|rtp_out_pkts|in_mos" for each A-leg CDR written since cdr_mark.
cdr_since_mark() {
  "${DC[@]}" exec -T freeswitch sh -c '
    for f in $(find /var/log/freeswitch/xml_cdr -name "a_*.xml" -newer /tmp/zen_cdr_mark 2>/dev/null); do
      v() { grep -oE "<$1>[^<]*" "$f" | head -1 | cut -d">" -f2; }
      echo "$(v destination_number)|$(v hangup_cause)|$(v rtp_audio_in_packet_count)|$(v rtp_audio_out_packet_count)|$(v rtp_audio_in_mos)"
    done'
}

# --- edge: containers healthy, FreeSWITCH reachable only behind Kamailio ------
check_edge() {
  local bad=() svc cid st listen
  for svc in freeswitch kamailio; do
    cid=$("${DC[@]}" ps -q "$svc"); st=$([ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid")
    [ "$st" = healthy ] || bad+=("$svc=$st")
  done
  listen=$(ss -Hlntu)
  grep -qE "udp .* $IP:5060 " <<<"$listen" || bad+=("kamailio not on udp/5060")
  grep -qE "tcp .* $IP:5060 " <<<"$listen" || bad+=("kamailio not on tcp/5060")
  grep -qE "tcp .* $IP:5061 " <<<"$listen" || bad+=("kamailio not on tls/5061")
  grep -qE ":8021 " <<<"$listen" && ! grep -qE "127\.0\.0\.1:8021 " <<<"$listen" && bad+=("ESL 8021 not loopback-only")
  sudo -n ufw status | grep -qE '^5070' && bad+=("ufw opens FreeSWITCH 5070")
  if [ ${#bad[@]} -eq 0 ]; then
    pass edge "freeswitch+kamailio healthy; edge on udp/tcp 5060 + tls 5061; FS 5070 not opened in ufw; ESL on loopback"
  else fail edge "${bad[*]}"; fi
}

# --- tls: TLS 1.3 handshake on 5061 --------------------------------------------
check_tls() {
  local out
  out=$(echo | timeout 5 openssl s_client -connect "$IP:5061" -tls1_3 2>/dev/null)
  if grep -q 'TLSv1.3' <<<"$out"; then
    pass tls "SIP-TLS 5061 negotiates $(grep -oE 'Cipher is [A-Z0-9_]+' <<<"$out" | head -1 | cut -d' ' -f3) over TLSv1.3"
  else fail tls "no TLSv1.3 handshake on $IP:5061"; fi
}

# --- register: digest auth through the edge, Path recorded ---------------------
check_register() {
  local ok=1 reg
  register 1000 "$PW" 25060 || { ok=0; info "1000 with correct password: not registered"; }
  if register 1009 "wrong-password-$RANDOM" 25069; then ok=0; info "1009 with WRONG password was accepted"; fi
  reg=$(fs "sofia status profile internal reg 1000")
  grep -q 'fs_path=' <<<"$reg" || { ok=0; info "registration has no fs_path (Path via edge missing)"; }
  if [ $ok -eq 1 ]; then pass register "1000 registers via edge with digest auth (Path stored); wrong password rejected"
  else fail register "registration checks failed"; fi
}

# --- echo: authenticated call to 9196, media both ways -------------------------
check_echo() {
  local cdr in out mos
  register 1000 "$PW" 25060
  cdr_mark
  if ! sipp_ -sf "$SC/uac_auth.xml" -s 9196 -au 1000 -ap "$PW" -key from_user 1000 -key pcap "$PCAP" \
        -d 5000 -m 1 -p 25062 -mp 26000; then
    fail echo "call to 9196 failed"; return
  fi
  sleep 1
  cdr=$(cdr_since_mark | grep '^9196|' | head -1)
  IFS='|' read -r _ cause in out mos <<<"$cdr"
  info "9196 CDR: cause=$cause rtp_in=$in rtp_out=$out in_MOS=$mos"
  if [ "$cause" = NORMAL_CLEARING ] && [ "${in:-0}" -gt 50 ] && [ "${out:-0}" -gt 50 ]; then
    pass echo "echo call 9196: answered, ${in} RTP pkts in / ${out} out, MOS ${mos:-n/a}"
  else fail echo "echo call 9196: cdr='$cdr'"; fi
}

# --- ext: extension-to-extension calls 1000 -> 1001 through the edge -----------
check_ext() {
  local n=5 ok=0 i uas cdrs
  register 1000 "$PW" 25060
  register 1001 "$PW" 25070 || { fail ext "1001 could not register"; return; }
  # FreeSWITCH sends an MWI NOTIFY after each REGISTER; answer it before the callee scenario starts.
  sudo timeout 15 sipp "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p 25070 -timeout 8s >/dev/null 2>&1
  cdr_mark
  for ((i = 1; i <= n; i++)); do
    sudo timeout 60 sipp "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -m 1 -p 25070 -mp 27000 -rtp_echo -aa \
      -timeout 45s -timeout_error >/dev/null 2>&1 & uas=$!
    sleep 0.5
    if sipp_ -sf "$SC/uac_auth.xml" -s 1001 -au 1000 -ap "$PW" -key from_user 1000 -key pcap "$PCAP" \
         -d 3000 -m 1 -p 25062 -mp 26000 && wait $uas; then ok=$((ok + 1)); else wait $uas 2>/dev/null; fi
  done
  sleep 1
  cdrs=$(cdr_since_mark | grep -c '^1001|NORMAL_CLEARING|')
  info "1000->1001: $ok/$n calls completed on both ends, $cdrs NORMAL_CLEARING CDRs"
  if [ $ok -eq $n ] && [ "$cdrs" -eq $n ]; then pass ext "$n/$n extension calls 1000->1001 via edge (FS reaches callee through Path)"
  else fail ext "$ok/$n extension calls completed, $cdrs clean CDRs"; fi
}

# --- conf: 5 parties in conference 3000 ----------------------------------------
check_conf() {
  local members
  register 1000 "$PW" 25060
  sipp_ -sf "$SC/uac_auth.xml" -s 3000 -au 1000 -ap "$PW" -key from_user 1000 -key pcap "$PCAP" \
     -d 8000 -m 5 -l 5 -r 5 -p 25064 -mp 28000 & local p=$!
  sleep 5
  members=$(fs "conference 3000-$IP list count" | tr -dc '0-9')
  wait $p; local rc=$?
  info "conference 3000 members during call: ${members:-0}; sipp rc=$rc"
  if [ "${members:-0}" -eq 5 ] && [ $rc -eq 0 ]; then pass conf "5 callers joined conference 3000 together and hung up cleanly"
  else fail conf "conference members=${members:-0} sipp_rc=$rc"; fi
}

# --- voicemail: unregistered extension goes to voicemail, message stored ------
check_voicemail() {
  local before after
  before=$(fs "vm_boxcount 1005@$IP" | cut -d: -f1 | tr -dc '0-9'); before=${before:-0}
  # Same call flow, but start the ~7 s audio clip after the voicemail greeting + beep (~11 s)
  # so it lands in the recording (FreeSWITCH discards messages under 3 s).
  local vm_xml=/tmp/zen_uac_voicemail.xml
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_auth.xml" > "$vm_xml"
  sipp_ -sf "$vm_xml" -s 1005 -au 1000 -ap "$PW" -key from_user 1000 -key pcap "$PCAP" \
     -d 12000 -m 1 -p 25066 -mp 29000
  local rc=$?
  sleep 2
  after=$(fs "vm_boxcount 1005@$IP" | cut -d: -f1 | tr -dc '0-9'); after=${after:-0}
  info "voicemail box 1005: new messages before=$before after=$after (sipp rc=$rc)"
  if [ $rc -eq 0 ] && [ "$after" -gt "$before" ]; then pass voicemail "call to unregistered 1005 answered by voicemail; message stored"
  else fail voicemail "voicemail: sipp rc=$rc, new messages $before -> $after"; fi
}

# --- load: 200 calls, 10 CPS, up to 40 concurrent, media on every call --------
check_load() {
  local total=200 rate=10 conc=40 rc stats failed ok peak cdr_ok
  register 1000 "$PW" 25060
  cdr_mark
  sudo rm -f /tmp/zen_load_*.csv
  sudo timeout 300 sipp "$IP:5060" -nostdin -sf "$SC/uac_auth.xml" -s 9196 -au 1000 -ap "$PW" \
      -key from_user 1000 -key pcap "$PCAP" -d 4000 -m $total -r $rate -l $conc -p 25068 -mp 30000 \
      -timeout 240s -trace_stat -stf /tmp/zen_load_stats.csv -fd 1 >/dev/null 2>&1 & local p=$!
  peak=0
  while kill -0 $p 2>/dev/null; do
    local c; c=$(fs "show calls count" | grep -oE '^[0-9]+' | head -1)
    [ "${c:-0}" -gt "$peak" ] && peak=$c
    sleep 2
  done
  wait $p; rc=$?
  stats=$(sudo tail -1 /tmp/zen_load_stats.csv)
  ok=$(sudo awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}' /tmp/zen_load_stats.csv)
  failed=$(sudo awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="FailedCall(C)") c=i} END{print $c}' /tmp/zen_load_stats.csv)
  sleep 2
  cdr_ok=$(cdr_since_mark | awk -F'|' '$1=="9196" && $2=="NORMAL_CLEARING" && $3>50 && $4>50' | wc -l)
  info "load: $total calls @ ${rate} CPS, limit $conc concurrent: successful=$ok failed=$failed peak concurrent calls=$peak; CDRs with 2-way media=$cdr_ok"
  if [ "$ok" = "$total" ] && [ "$failed" = 0 ] && [ "$cdr_ok" -eq "$total" ]; then
    pass load "$total/$total calls ok at ${rate} CPS (peak $peak concurrent), 0 failed, all with 2-way RTP"
  else fail load "load: ok=$ok failed=$failed media_ok=$cdr_ok of $total (sipp rc=$rc)"; fi
}

# --- flood: attacker IP banned within 2 s, legitimate IP unaffected -------------
check_flood() {
  local attacker=zen-flood-attacker legit=zen-flood-legit t0 ban_ts ban_ms legit_ok attacker_after aip
  docker build -q -t "$SIPP_IMAGE" "$SC" >/dev/null || { fail flood "could not build $SIPP_IMAGE"; return; }
  kam htable.flush ipban >/dev/null 2>&1
  docker rm -f "$attacker" "$legit" >/dev/null 2>&1

  # Legitimate client: 1 OPTIONS per second for 8 s from its own container IP.
  docker run -d --name "$legit" "$SIPP_IMAGE" "$IP:5060" -sf options.xml -m 8 -r 1 -nostdin \
     -trace_stat -stf /tmp/legit.csv -fd 1 >/dev/null
  # Attacker container stays up so the post-ban probe comes from the same IP.
  docker run -d --name "$attacker" --entrypoint sleep "$SIPP_IMAGE" 120 >/dev/null
  aip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$attacker")
  sleep 1
  t0=$(date +%s%3N)
  # Attacker: 600 OPTIONS at 300/s. Answers stop at the ban, so answered/300 s = time to ban.
  docker exec "$attacker" sipp "$IP:5060" -sf options.xml -m 600 -r 300 -nostdin -timeout 15s \
     -trace_stat -stf /tmp/att.csv -fd 1 >/dev/null 2>&1
  local answered
  answered=$(docker exec "$attacker" cat /tmp/att.csv 2>/dev/null \
     | awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}')
  answered=${answered:-0}
  ban_ms=$(( answered * 1000 / 300 ))
  docker wait "$legit" >/dev/null
  legit_ok=$(docker cp "$legit:/tmp/legit.csv" - 2>/dev/null | tar -xO 2>/dev/null \
     | awk -F';' 'NR==1{for(i=1;i<=NF;i++) if($i=="SuccessfulCall(C)") c=i} END{print $c}')

  ban_ts=$(docker logs --timestamps zenconnect-kamailio-1 2>&1 | grep "ZEN-BAN flood from $aip:" | tail -1 | awk '{print $1}')
  local banned; banned=$(kam htable.get ipban "$aip" 2>/dev/null | grep -c 'value')
  [ -n "$ban_ts" ] || ban_ms=-1
  info "attacker got $answered of 600 OPTIONS answered before the ban (edge log ban at $ban_ts)"

  # After the ban, the attacker IP gets no answer at all.
  docker exec "$attacker" sipp "$IP:5060" -sf options.xml -m 3 -r 1 -nostdin -timeout 10s >/dev/null 2>&1
  attacker_after=$?
  docker rm -f "$attacker" "$legit" >/dev/null 2>&1
  kam htable.flush ipban >/dev/null 2>&1

  info "attacker $aip banned after ${ban_ms} ms (in ban table: $banned); legit client 200 OK: ${legit_ok:-0}/8; attacker after ban: sipp rc=$attacker_after (non-zero = no answers)"
  if [ "$ban_ms" -ge 0 ] && [ "$ban_ms" -lt 2000 ] && [ "${legit_ok:-0}" = 8 ] && [ "$attacker_after" -ne 0 ]; then
    pass flood "OPTIONS flood banned in ${ban_ms} ms (<2 s); legitimate client 8/8 answered during attack; banned IP gets no replies"
  else fail flood "ban_ms=$ban_ms legit_ok=${legit_ok:-0}/8 attacker_after_rc=$attacker_after"; fi
}

echo "ZenConnect Phase 1 tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
[ -f "$PCAP" ] || { echo "missing $PCAP (apt install sip-tester)"; exit 2; }
sudo -n true || { echo "passwordless sudo required for SIPp RTP"; exit 2; }
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done

echo
echo "===== PHASE 1 SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILURES"
exit $FAILED
