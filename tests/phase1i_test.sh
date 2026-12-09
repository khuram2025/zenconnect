#!/usr/bin/env bash
# ZenConnect Phase 1i: calls follow each extension's settings (services/web-admin/docs/user-settings.md,
# migrations 023-025, 036). pbx-provisioner renders the rules into the dial plan; pbx-control keeps each
# extension's status (manual, team chat, office hours) in FreeSWITCH globals the dial plan reads at call time.
#   tests/phase1i_test.sh              all checks
#   tests/phase1i_test.sh dnd_manual   selected checks (setup and cleanup always run)
# Callee: extension 1000 (linked to admin@acme.local). Callers 1003 (internal) and the carrier (trunk g1-ip,
# 127.0.0.3:5099, DID +97145553001 -> 1000). Forward target 1005. Settings are written in PostgreSQL the way
# web-admin stores them, then announced with zc.<tid>.pbx.extension.updated; the row is removed at the end.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1i.XXXXXX); chmod 755 "$WORK"
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CALLEE=1000; CALLER=1003; TARGET=1005
CAR_IP=127.0.0.3; CAR_PORT=5099; DID=+97145553001
OUT_NUM=+441632960001

ALL=(no_row ring_seconds dnd_manual status_hashes status_until chat_presence internal_override offline_forward call_waiting
     voicemail_off external_calls office_hours company_hours greeting vm_pin vm_email preview)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
skip() { SUMMARY+=("SKIP ($1) $2"); echo "SKIP ($1) $2"; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$TOOLS/zc_nats.py" "$@"; }
pw() { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs() { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -v ON_ERROR_STOP=1 -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
SID=$(admin_sql "SELECT id FROM sip_subscribers WHERE tenant_id = '$TA' AND username = '$CALLEE'")
UID_=$(admin_sql "SELECT id FROM web_users WHERE sip_subscriber_id = $SID")
pub() { zc publish "zc.$TA.$1" "$2" >/dev/null; }
gvar() { fs "global_getvar $1" | tr -d '\r\n'; }

sipp_() { sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 60s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$(pw $A "$1")" -key domain "$A" -m 1 -p "$2" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$2" || return 1; absorb_mwi "$2"; return 0; }
unregister() { fs "sofia profile internal flush_inbound_reg $1@$A" >/dev/null; }
uas() {  # scenario port mport name -> background (a registered phone of the tenant)
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$1" -m 1 -p "$2" -mp "$3" -rtp_echo -aa \
    -key domain "$A" -timeout 45s -timeout_error -trace_msg -message_file "$WORK/$4.msg" >/dev/null 2>&1 &
}
got_invite() { sudo grep -aq '^INVITE ' "$WORK/$1.msg" 2>/dev/null; }
# from dest name hold_ms [port] -> final code of the INVITE in $WORK/<name>.code, seconds to it in <name>.secs
call() {
  local port=${5:-25070}
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "${SF:-$SC/uac_outcome.xml}" -s "$2" -au "$1" -ap "$(pw $A "$1")" \
    -key from_user "$1" -key domain "$A" -key pcap "$PCAP" -d "$4" -m 1 -p "$port" -mp $((port + 1000)) \
    -timeout 50s -timeout_error -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1
  sudo awk '
    /^-+ [0-9]{4}-[0-9]{2}-[0-9]{2}T/ { split($2, dt, "T"); sub(/Z$/, "", dt[2]); split(dt[2], t, ":"); ts = t[1] * 3600 + t[2] * 60 + t[3] }
    $1 == "INVITE" && !inv { inv = ts }
    $1 == "SIP/2.0" && $2 ~ /^[2-6][0-9][0-9]$/ && $2 != "407" && !code { code = $2; at = ts }
    END { print code > "/dev/stderr"; if (code) printf "%.1f\n", at - inv }' "$WORK/$3.msg" 2>"$WORK/$3.code" >"$WORK/$3.secs"
}
carrier_call() {  # did name hold_ms -> final code in $WORK/<name>.code
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac.xml" -s "$1" -i $CAR_IP -p $CAR_PORT \
    -mp 27099 -key pcap "$PCAP" -d "$3" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$2.msg" >/dev/null 2>&1
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$2.msg" 2>/dev/null | head -1 | awk '{print $2}' > "$WORK/$2.code"
}
code() { cat "$WORK/$1.code" 2>/dev/null; }
secs() { cat "$WORK/$1.secs" 2>/dev/null; }

# settings: one UPDATE of the row (created with the defaults first), version bumped like web-admin does,
# then the event; waits until the dial plan shows that version
VER=0
xset() {
  admin_sql "INSERT INTO extension_settings (subscriber_id, tenant_id) VALUES ($SID, '$TA') ON CONFLICT DO NOTHING" >/dev/null
  VER=$(admin_sql "UPDATE extension_settings SET $1, version = version + 1, updated_at = now() WHERE subscriber_id = $SID RETURNING version")
  pub pbx.extension.updated "{\"extension\":\"$CALLEE\",\"domain\":\"$A\",\"settings_version\":$VER}"
  local i; for i in $(seq 1 30); do
    sudo grep -q "$CALLEE: call handling from its settings (version $VER)" "$GEN/dialplan/$A.xml" 2>/dev/null && { sleep 1; return 0; }
    sleep 0.5
  done
  info "dial plan for version $VER not rendered"; return 1
}
xreset() {
  admin_sql "DELETE FROM voicemail_greetings WHERE subscriber_id = $SID; DELETE FROM extension_settings WHERE subscriber_id = $SID" >/dev/null
  pub pbx.extension.updated "{\"extension\":\"$CALLEE\",\"domain\":\"$A\",\"settings_version\":0}"
  local i; for i in $(seq 1 30); do
    sudo grep -q "name=\"zx_$CALLEE\"" "$GEN/dialplan/$A.xml" || { sleep 1; return 0; }; sleep 0.5
  done; return 1
}
fwd() { echo "forwarding = '$1'::jsonb"; }
wait_var() {  # name value seconds
  local i; for i in $(seq 1 "$3"); do [ "$(gvar "$1")" = "$2" ] && return 0; sleep 1; done; return 1
}
presence() {  # status [until]
  zc publish "zc.$TA.collab.presence.changed" "{\"user_id\":\"$UID_\",\"status\":\"$1\",\"status_until\":${2:-null},\"availability\":\"available\"}" >/dev/null
}
last_cdr_route() {  # zen_route of the newest A-leg CDR to <dest>
  "${DC[@]}" exec -T freeswitch sh -c "f=\$(ls -t /var/log/freeswitch/xml_cdr/a_*.xml 2>/dev/null | head -20 | xargs grep -l '<destination_number>$1</destination_number>' 2>/dev/null | head -1); [ -n \"\$f\" ] && grep -oE '<zen_route>[^<]*' \"\$f\" | tail -1 | cut -d'>' -f2" </dev/null
}
wav() {  # seconds -> a 8 kHz 16-bit mono WAV (a 440 Hz tone) on stdout
  python3 - "$1" <<'PY'
import math, struct, sys
n = int(8000 * float(sys.argv[1]))
pcm = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 8000))) for i in range(n))
sys.stdout.buffer.write(b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 8000, 16000, 2, 16)
                        + b"data" + struct.pack("<I", len(pcm)) + pcm)
PY
}

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local old
  for old in $(admin_sql "SELECT id FROM sip_trunks WHERE tenant_id = '$TA' AND name = 'g1-ip'"); do
    admin_sql "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub pbx.trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
  admin_sql "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  TR=$(admin_sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode, is_default_outbound)
        VALUES ('$TA', 'g1-ip', '$CAR_IP', $CAR_PORT, 'udp', 'ip', false, '{$CAR_IP/32}', 'extension',
                NOT EXISTS (SELECT 1 FROM sip_trunks WHERE tenant_id = '$TA' AND is_default_outbound)) RETURNING id")
  admin_sql "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description)
             VALUES ('$TA', '$DID', '$TR', 'extension', '$CALLEE', 'g1 settings')" >/dev/null
  pub pbx.trunk.created "{\"trunk_id\":\"$TR\"}"; pub pbx.did.created "{\"did_id\":null,\"e164\":\"$DID\"}"
  xreset
  presence auto
  unregister $CALLEE; unregister $TARGET
  sleep 2
}

teardown() {
  xreset
  presence auto
  unregister $CALLEE; unregister $TARGET
  [ -n "${SCHED:-}" ] && ivr_api DELETE "/schedules/$SCHED" >/dev/null
  admin_sql "DELETE FROM did_numbers WHERE e164 = '$DID'" >/dev/null
  admin_sql "DELETE FROM sip_trunks WHERE id = '$TR'" >/dev/null
  pub pbx.trunk.deleted "{\"trunk_id\":\"$TR\"}"
}

IVR=http://127.0.0.1:8092/api/v1/tenants
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
ivr_api() {
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin -aud ivr-studio)
  curl -s -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    ${3:+--data-binary "$3"} "$IVR/$TA/ivr$2"
}

# ---------------------------------------------------------------------------------------------- checks
check_no_row() {
  xreset
  local rule; rule=$(sudo grep -c "name=\"zx_$CALLEE\"" "$GEN/dialplan/$A.xml")
  call $CALLER $CALLEE nr 2500
  info "no settings row: zx rule present $rule; offline $CALLEE -> $(code nr) after $(secs nr) s; route $(last_cdr_route $CALLEE)"
  if [ "$rule" = 0 ] && [ "$(code nr)" = 200 ]; then
    pass no_row "no settings row: today's rule (ring, then voicemail)"
  else fail no_row "rule=$rule code=$(code nr)"; fi
}

check_ring_seconds() {
  xset "ring_seconds = 6"
  reg_ready $CALLEE 25080 || { fail ring_seconds "$CALLEE could not register"; return; }
  uas uas_ring.xml 25080 26080 rs_callee
  call $CALLER $CALLEE rs 2500
  wait
  local s; s=$(secs rs)
  info "ring_seconds 6: $(code rs) after $s s; callee rang: $(got_invite rs_callee && echo yes || echo no); route $(last_cdr_route $CALLEE)"
  unregister $CALLEE
  if [ "$(code rs)" = 200 ] && got_invite rs_callee && awk -v s="$s" 'BEGIN { exit !(s >= 4.5 && s <= 9.5) }'; then
    pass ring_seconds "rings ring_seconds (6 s, not the default 30), then the no_answer rule (voicemail): answered after $s s"
  else fail ring_seconds "code=$(code rs) secs=$s"; fi
}

hget() { fs "hash select/$1/$CALLEE@$A" | tr -d '\r\n' | sed 's/^-ERR.*//'; }  # missing key: "-ERR no reply"
# the zc_status / zc_rg hashes other dial-plan rules (ring groups) read, keyed <ext>@<domain>
check_status_hashes() {
  xset "manual_status = 'dnd', status_until = NULL, $(fwd '{"dnd": {"ring": false, "ring_groups": false}, "available": {"ring_groups": true}}')"
  wait_var "zc_xs_$SID" dnd 15; sleep 1
  local s1 r1 s2 r2 s3 r3 i
  s1=$(hget zc_status); r1=$(hget zc_rg)
  xset "manual_status = 'auto'"
  wait_var "zc_xs_$SID" available 15; sleep 1
  s2=$(hget zc_status); r2=$(hget zc_rg)
  xreset
  for i in $(seq 1 15); do s3=$(hget zc_status); r3=$(hget zc_rg); [ -z "$s3$r3" ] && break; sleep 1; done
  info "dnd: zc_status=$s1 zc_rg=$r1; auto: zc_status=$s2 zc_rg=$r2; no settings row: zc_status='$s3' zc_rg='$r3'"
  if [ "$s1" = dnd ] && [ "$r1" = 0 ] && [ "$s2" = available ] && [ "$r2" = 1 ] && [ -z "$s3$r3" ]; then
    pass status_hashes "hashes zc_status / zc_rg ($CALLEE@$A) follow the status and its ring_groups; removed with the settings row"
  else fail status_hashes "dnd $s1/$r1, auto $s2/$r2, removed '$s3'/'$r3'"; fi
}

check_dnd_manual() {
  xset "manual_status = 'dnd', status_until = NULL, $(fwd '{"dnd": {"ring": false, "no_answer": {"type": "busy"}}}')"
  wait_var "zc_xs_$SID" dnd 15; local st=$(gvar "zc_xs_$SID")
  reg_ready $CALLEE 25080 || { fail dnd_manual "$CALLEE could not register"; return; }
  uas uas_ring.xml 25080 26080 dnd_callee
  call $CALLER $CALLEE dnd 2000
  sleep 1; sudo pkill -f "message_file $WORK/dnd_callee.msg" 2>/dev/null; wait
  info "status $st; caller got $(code dnd) after $(secs dnd) s; phone rang: $(got_invite dnd_callee && echo yes || echo no)"
  unregister $CALLEE
  if [ "$st" = dnd ] && [ "$(code dnd)" = 486 ] && ! got_invite dnd_callee; then
    pass dnd_manual "manual DND: phones don't ring, dnd.no_answer = busy -> 486 in $(secs dnd) s"
  else fail dnd_manual "status=$st code=$(code dnd) rang=$(got_invite dnd_callee && echo yes || echo no)"; fi
}

check_status_until() {
  local until; until=$(date -u -d '+12 seconds' +%Y-%m-%dT%H:%M:%SZ)
  xset "manual_status = 'away', status_until = '$until'"
  wait_var "zc_xs_$SID" away 15; local s1=$(gvar "zc_xs_$SID")
  wait_var "zc_xs_$SID" available 30; local s2=$(gvar "zc_xs_$SID")
  info "manual away until $until: $s1, after it: $s2 (no re-render in between)"
  if [ "$s1" = away ] && [ "$s2" = available ]; then
    pass status_until "manual status until a time: away, then back to auto (available) when it passes"
  else fail status_until "before=$s1 after=$s2"; fi
}

check_chat_presence() {
  xset "manual_status = 'auto', status_until = NULL, $(fwd '{"dnd": {"ring": false, "no_answer": {"type": "busy"}}}')"
  wait_var "zc_xs_$SID" available 15
  presence dnd
  wait_var "zc_xs_$SID" dnd 5; local st=$(gvar "zc_xs_$SID")
  call $CALLER $CALLEE cp 2000
  presence auto
  wait_var "zc_xs_$SID" available 5; local back=$(gvar "zc_xs_$SID")
  info "team chat dnd -> status $st, call $(code cp); chat auto -> $back"
  if [ "$st" = dnd ] && [ "$(code cp)" = 486 ] && [ "$back" = available ]; then
    pass chat_presence "team-chat DND (collab.presence.changed) is DND for calls at once, without a re-render; auto -> available"
  else fail chat_presence "status=$st code=$(code cp) back=$back"; fi
}

check_internal_override() {
  xset "ring_seconds = 5, manual_status = 'auto', $(fwd '{"available": {"no_answer": {"type": "extension", "value": "'$TARGET'", "internal": {"type": "voicemail"}}}}')"
  reg_ready $CALLEE 25080 && reg_ready $TARGET 25090 || { fail internal_override "registration failed"; return; }
  uas uas_ring.xml 25080 26080 io_callee1; uas uas_answer.xml 25090 26090 io_target1
  carrier_call "$DID" io_ext 2500
  sleep 1; sudo pkill -f "message_file $WORK/io_target1.msg" 2>/dev/null; wait
  uas uas_ring.xml 25080 26080 io_callee2; uas uas_answer.xml 25090 26090 io_target2
  call $CALLER $CALLEE io_int 2500
  sleep 1; sudo pkill -f "message_file $WORK/io_target2.msg" 2>/dev/null; wait
  info "outside caller: $(code io_ext), $TARGET rang: $(got_invite io_target1 && echo yes || echo no); internal caller: $(code io_int), $TARGET rang: $(got_invite io_target2 && echo yes || echo no), route $(last_cdr_route $CALLEE)"
  unregister $CALLEE; unregister $TARGET
  if [ "$(code io_ext)" = 200 ] && got_invite io_target1 && [ "$(code io_int)" = 200 ] && ! got_invite io_target2; then
    pass internal_override "no answer: outside callers -> extension $TARGET, internal callers -> voicemail (internal override)"
  else fail internal_override "ext=$(code io_ext) int=$(code io_int)"; fi
}

check_offline_forward() {
  xset "$(fwd '{"available": {"offline": {"type": "extension", "value": "'$TARGET'"}}}')"
  unregister $CALLEE
  reg_ready $TARGET 25090 || { fail offline_forward "$TARGET could not register"; return; }
  uas uas_answer.xml 25090 26090 of_target
  call $CALLER $CALLEE of 2000
  sleep 1; sudo pkill -f "message_file $WORK/of_target.msg" 2>/dev/null; wait
  info "$CALLEE not signed in: $(code of) after $(secs of) s, $TARGET rang: $(got_invite of_target && echo yes || echo no)"
  unregister $TARGET
  if [ "$(code of)" = 200 ] && got_invite of_target && awk -v s="$(secs of)" 'BEGIN { exit !(s < 4) }'; then
    pass offline_forward "no phone signed in: the offline rule (extension $TARGET) at once ($(secs of) s)"
  else fail offline_forward "code=$(code of) secs=$(secs of)"; fi
}

check_call_waiting() {
  xset "call_waiting = false, $(fwd '{"available": {"busy": {"type": "busy"}, "offline": {"type": "voicemail"}}}')"
  call $CALLEE 9196 cw_first 9000 25100 &
  local first=$!
  sleep 3
  call $CALLER $CALLEE cw 2000
  wait $first
  call $CALLER $CALLEE cw_after 1500
  info "$CALLEE on a call: second caller $(code cw) after $(secs cw) s; after it ended: $(code cw_after)"
  if [ "$(code cw_first)" = 200 ] && [ "$(code cw)" = 486 ] && [ "$(code cw_after)" = 200 ]; then
    pass call_waiting "call waiting off: while $CALLEE is on a call the busy rule applies (486); free again afterwards"
  else fail call_waiting "first=$(code cw_first) second=$(code cw) after=$(code cw_after)"; fi
}

check_voicemail_off() {
  xset "call_waiting = true, voicemail_enabled = false, $(fwd '{"available": {"offline": {"type": "voicemail"}}}')"
  unregister $CALLEE
  call $CALLER $CALLEE vo 2000
  info "voicemail off, $CALLEE offline: $(code vo)"
  if [ "$(code vo)" = 486 ]; then
    pass voicemail_off "voicemail off: a call that would reach voicemail gets a busy tone (486)"
  else fail voicemail_off "code=$(code vo)"; fi
  xset "voicemail_enabled = true"
}

check_external_calls() {
  xset "external_calls = false"
  call $CALLEE "$OUT_NUM" ec_out 1500 25100
  call $CALLEE 9196 ec_in 1500 25100
  info "external_calls off: $CALLEE -> $OUT_NUM $(code ec_out); -> 9196 $(code ec_in)"
  if [ "$(code ec_out)" = 403 ] && [ "$(code ec_in)" = 200 ]; then
    pass external_calls "external calls off: outside number refused (403), internal calls work"
  else fail external_calls "out=$(code ec_out) internal=$(code ec_in)"; fi
  xset "external_calls = true"
}

check_office_hours() {
  local other; other=$(date -u -d '+3 days' +%a | tr 'A-Z' 'a-z')
  xset "hours_mode = 'own', own_timezone = 'UTC', own_hours = '[{\"days\": [\"$other\"], \"open\": \"09:00\", \"close\": \"10:00\"}]'::jsonb, after_hours_status = 'away', block_outbound_after_hours = true, external_calls = true, manual_status = 'auto'" \
    || { skip office_hours "no office-hours columns (migration 025 not applied)"; return; }
  wait_var "zc_xh_$SID" closed 15; local h=$(gvar "zc_xh_$SID") st=$(gvar "zc_xs_$SID")
  call $CALLEE "$OUT_NUM" oh_out 1500 25100
  info "own hours only on $other: hours $h, status $st; outgoing $OUT_NUM -> $(code oh_out)"
  if [ "$h" = closed ] && [ "$st" = away ] && [ "$(code oh_out)" = 403 ]; then
    pass office_hours "outside own office hours: after_hours_status (away) applies; outgoing calls blocked (403)"
  else fail office_hours "hours=$h status=$st out=$(code oh_out)"; fi
}

check_company_hours() {
  SCHED=$(ivr_api POST /schedules '{"name":"g1 hours","timezone":"Asia/Dubai","weekly":[{"days":["mon","tue","wed","thu","fri","sat","sun"],"open":"00:00","close":"23:59"}]}' | jq -r '.id // empty')
  [ -n "$SCHED" ] || { fail company_hours "schedule not created"; return; }
  xset "hours_mode = 'company', schedule_id = '$SCHED', after_hours_status = 'dnd', block_outbound_after_hours = false" \
    || { skip company_hours "no office-hours columns (migration 025 not applied)"; return; }
  wait_var "zc_xh_$SID" open 15; local h1=$(gvar "zc_xh_$SID") s1=$(gvar "zc_xs_$SID")
  ivr_api PUT "/schedules/$SCHED/override" '{"mode":"closed","reason":"phase1i"}' >/dev/null
  wait_var "zc_xh_$SID" closed 20; local h2=$(gvar "zc_xh_$SID") s2=$(gvar "zc_xs_$SID")
  ivr_api DELETE "/schedules/$SCHED/override" >/dev/null
  wait_var "zc_xh_$SID" open 20; local h3=$(gvar "zc_xh_$SID")
  info "company schedule: $h1/$s1; override closed: $h2/$s2; override removed: $h3"
  xset "hours_mode = 'none', schedule_id = NULL"
  if [ "$h1" = open ] && [ "$s1" = available ] && [ "$h2" = closed ] && [ "$s2" = dnd ] && [ "$h3" = open ]; then
    pass company_hours "company business hours (ivr_schedules, override included): closed -> after_hours_status dnd"
  else fail company_hours "open=$h1/$s1 closed=$h2/$s2 back=$h3"; fi
}

check_greeting() {
  wav 1.5 > "$WORK/greet.wav"
  local sha; sha=$(sha256sum "$WORK/greet.wav" | cut -d' ' -f1)
  local hex; hex=$(python3 -c 'import sys; print(open(sys.argv[1], "rb").read().hex())' "$WORK/greet.wav")
  admin_sql "INSERT INTO extension_settings (subscriber_id, tenant_id) VALUES ($SID, '$TA') ON CONFLICT DO NOTHING;
             INSERT INTO voicemail_greetings (subscriber_id, tenant_id, kind, audio, sample_rate, duration_ms, sha256)
             VALUES ($SID, '$TA', 'dnd', decode('$hex', 'hex'), 8000, 1500, '$sha')
             ON CONFLICT (subscriber_id, kind) DO UPDATE SET audio = EXCLUDED.audio, sha256 = EXCLUDED.sha256;
             UPDATE extension_settings SET greetings_version = greetings_version + 1 WHERE subscriber_id = $SID" >/dev/null
  xset "manual_status = 'dnd', $(fwd '{"dnd": {"ring": false, "no_answer": {"type": "voicemail"}}}')"
  local f="$GEN/vm-greetings/$SID/dnd.wav" i
  for i in $(seq 1 10); do sudo test -f "$f" && break; sleep 1; done
  local fsha; fsha=$(sudo sha256sum "$f" 2>/dev/null | cut -d' ' -f1)
  local n0; n0=$("${DC[@]}" exec -T freeswitch sh -c "wc -l < /var/log/freeswitch/freeswitch.log" </dev/null | tr -d '\r')
  call $CALLER $CALLEE gr 4000
  local played; played=$("${DC[@]}" exec -T freeswitch sh -c "tail -n +$n0 /var/log/freeswitch/freeswitch.log | grep -c 'vm-greetings/$SID/dnd.wav'" </dev/null | tr -d '\r')
  info "greeting file written: $([ "$fsha" = "$sha" ] && echo yes || echo no); call $(code gr); FreeSWITCH log lines with the greeting: $played"
  if [ "$fsha" = "$sha" ] && [ "$(code gr)" = 200 ] && [ "${played:-0}" -ge 1 ]; then
    pass greeting "recorded dnd greeting written (sha256 checked) and played when a DND call reaches voicemail"
  else fail greeting "file=$([ "$fsha" = "$sha" ] && echo ok || echo bad) code=$(code gr) played=$played"; fi
  xset "manual_status = 'auto'"
}

check_vm_pin() {
  local pin=482916
  xset "vm_pin = '$pin'"
  local n; n=$(sudo grep -A3 "<user id=\"$CALLEE\">" "$GEN/directory/$A.xml" | grep -c "vm-password\" value=\"$pin\"")
  xset "vm_pin = NULL"
  local m; m=$(sudo grep -A3 "<user id=\"$CALLEE\">" "$GEN/directory/$A.xml" | grep -c "vm-password\" value=\"$pin\"")
  info "directory has the settings PIN: $n; after removing it: $m (generated PIN again)"
  if [ "$n" = 1 ] && [ "$m" = 0 ]; then
    pass vm_pin "voicemail PIN from extension_settings goes to the directory (vm-password); removed -> generated PIN"
  else fail vm_pin "with=$n without=$m"; fi
}

check_vm_email() {
  # SMTP sink on loopback; pbx-control restarted with SMTP_* pointing at it, restored afterwards
  mkdir -p "$WORK/mail"
  python3 - "$WORK/mail" <<'PY' &
import asyncio, sys, pathlib
out = pathlib.Path(sys.argv[1])
async def handle(r, w):
    w.write(b"220 sink\r\n"); data, rcpt, n = [], [], 0
    while True:
        line = await r.readline()
        if not line: break
        cmd = line.decode(errors="replace").strip()
        u = cmd.upper()
        if u.startswith(("EHLO", "HELO")): w.write(b"250 sink\r\n")
        elif u.startswith("MAIL"): w.write(b"250 ok\r\n")
        elif u.startswith("RCPT"): rcpt.append(cmd); w.write(b"250 ok\r\n")
        elif u == "DATA":
            w.write(b"354 go\r\n"); await w.drain(); body = []
            while True:
                l = await r.readline()
                if l in (b".\r\n", b".\n", b""): break
                body.append(l)
            n += 1; (out / f"mail{n}.eml").write_bytes(b"".join(body)); (out / f"mail{n}.rcpt").write_text("\n".join(rcpt))
            w.write(b"250 queued\r\n")
        elif u == "QUIT": w.write(b"221 bye\r\n"); await w.drain(); break
        else: w.write(b"250 ok\r\n")
        await w.drain()
    w.close()
async def main():
    s = await asyncio.start_server(handle, "127.0.0.1", 2525)
    await asyncio.sleep(120)
asyncio.run(main())
PY
  local sink=$!
  SMTP_HOST=127.0.0.1 SMTP_PORT=2525 SMTP_TLS=none SMTP_FROM=pbx@acme.local "${DC[@]}" up -d pbx-control >/dev/null 2>&1
  sleep 4
  xset "voicemail_email = 'attach_delete', $(fwd '{"available": {"offline": {"type": "voicemail"}}}')"
  unregister $CALLEE
  local box="default/$A/$CALLEE" before after
  before=$(docker run --rm -v zc_voicemail:/v:ro alpine sh -c "ls /v/$box 2>/dev/null | grep -c '^msg_'" | tr -d '\r')
  # the default greeting plays first (about 10 s): the caller starts talking after the beep
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_outcome.xml" > "$WORK/uac_vm.xml"
  SF="$WORK/uac_vm.xml" call $CALLER $CALLEE vm 8000
  local i; for i in $(seq 1 15); do ls "$WORK/mail"/*.eml >/dev/null 2>&1 && break; sleep 1; done
  sleep 2
  after=$(docker run --rm -v zc_voicemail:/v:ro alpine sh -c "ls /v/$box 2>/dev/null | grep -c '^msg_'" | tr -d '\r')
  local to att subj
  to=$(cat "$WORK/mail"/mail1.rcpt 2>/dev/null | grep -c "admin@acme.local")
  att=$(grep -c 'Content-Type: audio/wav' "$WORK/mail"/mail1.eml 2>/dev/null)
  subj=$(grep -m1 '^Subject:' "$WORK/mail"/mail1.eml 2>/dev/null | tr -d '\r')
  kill $sink 2>/dev/null
  "${DC[@]}" up -d pbx-control >/dev/null 2>&1
  info "voicemail $(code vm); mail to the user: $to, wav attached: $att, $subj; messages in the box before $before, after $after"
  xset "voicemail_email = 'off'"
  if [ "$(code vm)" = 200 ] && [ "$to" = 1 ] && [ "$att" -ge 1 ] && [ "$after" = "$before" ]; then
    pass vm_email "voicemail e-mail (attach_delete): sent to the user's address with the recording, then removed from the box"
  else fail vm_email "code=$(code vm) to=$to att=$att before=$before after=$after"; fi
  sleep 4
}

check_preview() {
  local pwd_; pwd_=$(awk -v e="admin@acme.local" '$0 ~ " "e" " {for (i=1;i<=NF;i++) if ($i==e) print $(i+1)}' "$LOGINS" 2>/dev/null)
  [ -n "$pwd_" ] || { skip preview "no console login for admin@acme.local"; return; }
  local jar="$WORK/jar" base=http://127.0.0.1:8090/api/v1
  curl -s -c "$jar" -o /dev/null -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    --data-binary "$(jq -nc --arg e admin@acme.local --arg p "$pwd_" '{email: $e, password: $p}')" "$base/auth/login"
  pv() { curl -s -b "$jar" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' -o "$WORK/pv.json" -w '%{http_code}' \
           --data-binary "$1" "$base/tenants/$TA/extensions/$SID/settings/preview"; }
  xset "manual_status = 'dnd', $(fwd '{"dnd": {"ring": false, "no_answer": {"type": "busy"}}, "available": {"no_answer": {"type": "extension", "value": "'$TARGET'", "internal": {"type": "voicemail"}}}}')"
  local c; c=$(pv '{"caller":"external","outcome":"no_answer"}')
  [ "$c" = 404 ] && { skip preview "web-admin has no settings/preview yet (PR 89)"; xset "manual_status = 'auto'"; return; }
  wait_var "zc_xs_$SID" dnd 15
  local p1; p1=$(jq -r '"\(.status) \(.destination.type)"' "$WORK/pv.json"); local g1="$(gvar "zc_xs_$SID")"
  call $CALLER $CALLEE pv1 1500
  xset "manual_status = 'auto'"
  wait_var "zc_xs_$SID" available 15
  pv '{"caller":"external","outcome":"no_answer"}' >/dev/null; local p2; p2=$(jq -r '"\(.status) \(.destination.type) \(.destination.value // "")"' "$WORK/pv.json")
  pv '{"caller":"internal","outcome":"no_answer"}' >/dev/null; local p3; p3=$(jq -r '"\(.status) \(.destination.type)"' "$WORK/pv.json")
  local g2; g2=$(gvar "zc_xs_$SID")
  info "preview dnd: $p1 / phone system: $g1, call $(code pv1); preview available: external '$p2', internal '$p3' / phone system: $g2"
  if [ "$p1" = "dnd busy" ] && [ "$g1" = dnd ] && [ "$(code pv1)" = 486 ] && [ "$p2" = "available extension $TARGET" ] \
     && [ "$p3" = "available voicemail" ] && [ "$g2" = available ]; then
    pass preview "settings/preview and the phone system agree (status, destination by caller)"
  else fail preview "p1=$p1 g1=$g1 call=$(code pv1) p2=$p2 p3=$p3 g2=$g2"; fi
}

setup
for c in "${CHECKS[@]}"; do "check_$c"; done
teardown
echo
echo "== Phase 1i summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
