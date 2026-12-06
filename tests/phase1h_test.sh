#!/usr/bin/env bash
# ZenConnect Phase 1h: call rules on live calls (migrations 030-032 and 040, page /call-rules).
# pbx-provisioner renders outbound rules, permissions, caller ID rewrites and inbound rules into the
# dial plan; pbx-control keeps each business-hours schedule's state in the global zc_sch_<id>.
#   tests/phase1h_test.sh               all checks
#   tests/phase1h_test.sh rule_route    selected checks (setup and cleanup always run)
# Tenant acme. Trunks (created here, removed at the end):
#   h1-a  ip mode, carrier 127.0.0.4:5101 (inbound CIDR 127.0.0.4/32), caller ID trunk_number +97145550000
#   h1-b  ip mode, carrier 127.0.0.5:5103 (inbound CIDR 127.0.0.5/32; used for outbound calls)
# Outbound rules: h1-uk (dialled 0044, from 1000-1001) -> h1-b, strip 2, prepend +, caller ID +97145559999;
#   h1-sat (+E.164 +882) -> block; h1-all (anything) -> h1-a. Caller ID rewrite out: +97145550000 -> +97145558888.
# Permissions: 1003 gets profile h1-national (local, national, mobile, toll-free).
# Inbound: DID +97145551101 on h1-a -> voicemail 1005; rule h1-closed: when schedule h1-hours is not open -> busy.
#   Caller +441632960666 is on the inbound block list.
# Every rule, list, profile, schedule and trunk made here is removed at the end (and the dial plan re-rendered).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1h.XXXXXX); chmod 755 "$WORK"
CAR=
cleanup_jobs() { [ -n "$CAR" ] && sudo kill "$CAR" 2>/dev/null; CAR=; true; }
trap 'cleanup_jobs; [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
HA_IP=127.0.0.4; HA_PORT=5101; HB_IP=127.0.0.5; HB_PORT=5103
TRUNK_NUMBER=+97145550000; REWRITTEN=+97145558888; ROUTE_CID=+97145559999
DID=+97145551101; BLOCKED_CALLER=+441632960666

ALL=(rule_route rule_block profile_deny rewrite cdr in_schedule in_block)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$TOOLS/zc_nats.py" "$@"; }
pw() { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs() { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -v ON_ERROR_STOP=1 -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
pub() { zc publish "zc.$TA.$1" "$2" >/dev/null; }
gvar() { fs "global_getvar $1" | tr -d '\r\n'; }
plan() { sudo cat "$GEN/dialplan/$A.xml" 2>/dev/null; }

# a phone of the tenant calling: from dest name hold_ms [port] -> final code in $WORK/<name>.code
call() {
  local port=${5:-25070}
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uac_outcome.xml" -s "$2" -au "$1" -ap "$(pw $A "$1")" \
    -key from_user "$1" -key domain "$A" -key pcap "$PCAP" -d "$4" -m 1 -p "$port" -mp $((port + 1000)) \
    -timeout 50s -timeout_error -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$3.msg" 2>/dev/null | grep -v ' 407' | head -1 | awk '{print $2}' > "$WORK/$3.code"
}
code() { cat "$WORK/$1.code" 2>/dev/null; }
reason() { sudo grep -aE '^SIP/2\.0 [3-6][0-9]{2}' "$WORK/$1.msg" 2>/dev/null | grep -v ' 407' | head -1 | tr -d '\r'; }
# a carrier answering an outbound call: ip port name [calls] (background, sets CAR)
carrier_uas() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -i "$1" -p "$2" -mp $(( $2 + 22000 )) -rtp_echo \
    -m "${4:-1}" -timeout 45s -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1 &
  CAR=$!
  sleep 0.5
}
stop_carrier() { [ -n "$CAR" ] && { sudo kill "$CAR" 2>/dev/null; wait "$CAR" 2>/dev/null; }; CAR=; }
invites() { sudo awk '/^INVITE sip:/{print $2} /^From:/{if (f) print "  from " $0; f=0} /^INVITE sip:/{f=1}' "$WORK/$1.msg" 2>/dev/null; }
# the carrier on h1-a calling in: ruri_user from_user name [hold_ms] -> final code in $WORK/<name>.code
carrier_in() {
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/carrier_uac_hdr.xml" -s x -i "$HA_IP" -p "$HA_PORT" -mp 27101 \
    -key ruri "sip:$1@$IP:5060" -key to_user "$1" -key div_user "$1" -key from_user "$2" \
    -key pcap "$PCAP" -d "${4:-2000}" -m 1 -timeout 40s -timeout_error -trace_msg -message_file "$WORK/$3.msg" >/dev/null 2>&1
  sudo grep -aoE '^SIP/2\.0 [2-6][0-9]{2}' "$WORK/$3.msg" 2>/dev/null | grep -vE ' 1[0-9]{2}' | head -1 | awk '{print $2}' > "$WORK/$3.code"
}
# rules changed: tell pbx-provisioner (as web-admin does) and wait until the dial plan has $1 (a grep -E pattern)
routing() {
  pub pbx.routing.updated "{\"tenant_id\":\"$TA\"}"
  local i; for i in $(seq 1 30); do plan | grep -qE "$1" && { sleep 1; return 0; }; sleep 0.5; done
  info "dial plan does not show $1"; return 1
}
sched_var() { echo "zc_sch_${1//-/}"; }
wait_var() { local i; for i in $(seq 1 "$3"); do [ "$(gvar "$1")" = "$2" ] && return 0; sleep 1; done; return 1; }

# ---------------------------------------------------------------------------------------------- setup
clean() {
  admin_sql "DELETE FROM outbound_rules WHERE tenant_id = '$TA' AND name LIKE 'h1-%';
             DELETE FROM inbound_rules WHERE tenant_id = '$TA' AND name LIKE 'h1-%';
             DELETE FROM number_rewrite_rules WHERE tenant_id = '$TA' AND name LIKE 'h1-%';
             DELETE FROM call_number_lists WHERE tenant_id = '$TA' AND note = 'h1 test';
             DELETE FROM extension_call_policy WHERE tenant_id = '$TA' AND profile_id IN
               (SELECT id FROM call_permission_profiles WHERE tenant_id = '$TA' AND name = 'h1-national');
             DELETE FROM call_permission_profiles WHERE tenant_id = '$TA' AND name = 'h1-national';
             DELETE FROM did_numbers WHERE e164 = '$DID';
             DELETE FROM ivr_schedules WHERE tenant_id = '$TA' AND name = 'h1-hours'" >/dev/null
  local old; for old in $(admin_sql "SELECT id FROM sip_trunks WHERE tenant_id = '$TA' AND name LIKE 'h1-%'"); do
    admin_sql "DELETE FROM sip_trunks WHERE id = '$old'" >/dev/null; pub pbx.trunk.deleted "{\"trunk_id\":\"$old\"}"
  done
}
setup() {
  clean
  if [ -n "$(admin_sql "SELECT 1 FROM outbound_rules WHERE tenant_id = '$TA' AND enabled LIMIT 1")" ]; then
    echo "acme already has outbound rules that are not test rules; refusing to change its routing" >&2; exit 2
  fi
  TA_=$(admin_sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, inbound_cidrs, caller_id_mode,
        caller_id_number) VALUES ('$TA', 'h1-a', '$HA_IP', $HA_PORT, 'udp', 'ip', false, '{$HA_IP/32}', 'trunk_number',
        '$TRUNK_NUMBER') RETURNING id")
  TB_=$(admin_sql "INSERT INTO sip_trunks (tenant_id, name, host, port, transport, auth_mode, register, caller_id_mode,
        caller_id_number, inbound_cidrs) VALUES ('$TA', 'h1-b', '$HB_IP', $HB_PORT, 'udp', 'ip', false, 'trunk_number', '$TRUNK_NUMBER', '{$HB_IP/32}') RETURNING id")
  DID_ID=$(admin_sql "INSERT INTO did_numbers (tenant_id, e164, trunk_id, target_type, target_value, description)
        VALUES ('$TA', '$DID', '$TA_', 'voicemail', '1005', 'h1 rules') RETURNING id")
  local r
  r=$(admin_sql "INSERT INTO outbound_rules (tenant_id, name, priority, match_on, prefixes, from_extensions)
        VALUES ('$TA', 'h1-uk', 10, 'dialed', '{0044}', '{1000-1001}') RETURNING id")
  admin_sql "INSERT INTO outbound_rule_routes (rule_id, tenant_id, position, trunk_id, strip, prepend, caller_id)
        VALUES ('$r', '$TA', 1, '$TB_', 2, '+', '$ROUTE_CID')" >/dev/null
  admin_sql "INSERT INTO outbound_rules (tenant_id, name, priority, match_on, prefixes, action, block_message)
        VALUES ('$TA', 'h1-sat', 20, 'e164', '{+882}', 'block', 'satellite numbers')" >/dev/null
  r=$(admin_sql "INSERT INTO outbound_rules (tenant_id, name, priority) VALUES ('$TA', 'h1-all', 90) RETURNING id")
  admin_sql "INSERT INTO outbound_rule_routes (rule_id, tenant_id, position, trunk_id) VALUES ('$r', '$TA', 1, '$TA_')" >/dev/null
  admin_sql "INSERT INTO number_rewrite_rules (tenant_id, name, priority, direction, trunk_id, pattern, replacement)
        VALUES ('$TA', 'h1-cid', 10, 'out', '$TA_', '^\\+97145550000\$', '$REWRITTEN')" >/dev/null
  PROF=$(admin_sql "INSERT INTO call_permission_profiles (tenant_id, name, allowed_classes)
        VALUES ('$TA', 'h1-national', '{local,national,mobile,tollfree}') RETURNING id")
  admin_sql "INSERT INTO extension_call_policy (subscriber_id, tenant_id, profile_id)
        SELECT id, tenant_id, '$PROF' FROM sip_subscribers WHERE tenant_id = '$TA' AND username = '1003'" >/dev/null
  admin_sql "INSERT INTO call_number_lists (tenant_id, direction, kind, pattern, note)
        VALUES ('$TA', 'in', 'block', '$BLOCKED_CALLER', 'h1 test')" >/dev/null
  SCHED=$(admin_sql "INSERT INTO ivr_schedules (tenant_id, name, timezone, override, created_by, updated_by)
        VALUES ('$TA', 'h1-hours', 'Asia/Dubai', '{\"mode\": \"closed\"}', 'h1 test', 'h1 test') RETURNING id")
  admin_sql "INSERT INTO inbound_rules (tenant_id, name, priority, did_ids, schedule_id, schedule_state, target_type)
        VALUES ('$TA', 'h1-closed', 10, '{$DID_ID}', '$SCHED', 'not_open', 'busy')" >/dev/null
  pub pbx.trunk.created "{\"trunk_id\":\"$TA_\"}"; pub pbx.trunk.created "{\"trunk_id\":\"$TB_\"}"
  pub pbx.did.created "{\"did_id\":\"$DID_ID\",\"e164\":\"$DID\"}"
  routing 'name="zc_in_rule_1"' || true
  # the edge must trust both carriers before they call (else 407)
  local i; for i in $(seq 1 60); do
    [ "$(admin_sql "SELECT count(DISTINCT tag) FROM kamailio_trunk_address WHERE tag IN ('$TA_', '$TB_')")" -ge 2 ] && break; sleep 1
  done
  sleep 3   # the edge reloads its address table after the rows change
  info "trunks h1-a=$TA_ h1-b=$TB_; schedule $SCHED ($(sched_var "$SCHED") = $(gvar "$(sched_var "$SCHED")"))"
}
teardown() {
  cleanup_jobs
  clean
  routing '^' >/dev/null
}

# ---------------------------------------------------------------------------------------------- checks
check_rule_route() {
  carrier_uas "$HB_IP" "$HB_PORT" out_uk
  call 1000 "00441632960101" uk 2000
  stop_carrier
  local inv; inv=$(invites out_uk | tr '\n' ' ')
  info "1000 -> 00441632960101: $(code uk); carrier h1-b got: $inv"
  if [ "$(code uk)" = 200 ] && [[ "$inv" == *"sip:+441632960101@"* ]] && [[ "$inv" == *"<sip:$ROUTE_CID@"* ]]; then
    pass rule_route "rule h1-uk (dialled 0044, from 1000-1001): out through h1-b (not the default), strip 2 + prepend '+' -> +441632960101, the route's caller ID $ROUTE_CID"
  else fail rule_route "code=$(code uk) inv=$inv"; fi
}

check_rule_block() {
  carrier_uas "$HA_IP" "$HA_PORT" out_sat
  call 1000 "008821234567" sat 1000
  stop_carrier
  local n; n=$(invites out_sat | grep -c '^sip:')
  info "1000 -> 008821234567: $(reason sat); INVITEs at the carrier: $n"
  if [ "$(code sat)" = 403 ] && [ "$n" = 0 ]; then
    pass rule_block "rule h1-sat (+E.164 +882, block): 403 '$(reason sat | cut -d' ' -f3-)', never reaches a trunk"
  else fail rule_block "code=$(code sat) invites=$n"; fi
}

check_profile_deny() {
  carrier_uas "$HA_IP" "$HA_PORT" out_prof 2
  call 1003 "00441632960102" prof_intl 1000 25072
  call 1003 "045550124" prof_nat 1500 25072
  stop_carrier
  local inv; inv=$(invites out_prof | tr '\n' ' ')
  info "1003 (profile h1-national) -> 00441632960102: $(reason prof_intl); -> 045550124: $(code prof_nat); carrier got: $inv"
  if [ "$(code prof_intl)" = 403 ] && [ "$(code prof_nat)" = 200 ] && [[ "$inv" != *"441632960102"* ]] && [[ "$inv" == *"sip:045550124@"* ]]; then
    pass profile_deny "permission profile: 1003 (national only) is refused an international number (403) and may call a national one; rule h1-uk is not for 1003"
  else fail profile_deny "intl=$(code prof_intl) nat=$(code prof_nat) inv=$inv"; fi
}

check_rewrite() {
  carrier_uas "$HA_IP" "$HA_PORT" out_rw
  call 1000 "045550123" rw 1500
  stop_carrier
  local f; f=$(sudo awk '/^INVITE sip:/{f=1} f&&/^From:/{print; exit}' "$WORK/out_rw.msg" | tr -d '\r')
  info "1000 -> 045550123 via h1-all/h1-a: $(code rw); carrier got: $(invites out_rw | head -1) / $f"
  if [ "$(code rw)" = 200 ] && [[ "$f" == *"<sip:$REWRITTEN@"* ]]; then
    pass rewrite "caller ID rewrite out on h1-a: the trunk number $TRUNK_NUMBER is sent as $REWRITTEN"
  else fail rewrite "code=$(code rw) from=$f"; fi
}

check_cdr() {
  local row i; for i in $(seq 1 15); do
    row=$(admin_sql "SELECT dialed_e164 || '|' || coalesce(call_class, '') || '|' || coalesce(trunk_id::text, '') || '|' || coalesce(caller_extension, '')
                     FROM cdrs WHERE tenant_id = '$TA' AND dialed_e164 = '+441632960101' ORDER BY start_stamp DESC LIMIT 1")
    [ -n "$row" ] && break; sleep 1
  done
  info "newest CDR to +441632960101: $row"
  if [ "$row" = "+441632960101|international|$TB_|1000" ]; then
    pass cdr "CDR of the h1-uk call: dialed_e164 +441632960101, call_class international, trunk h1-b, caller_extension 1000 (prices and quotas use these)"
  else fail cdr "row=$row"; fi
}

check_in_schedule() {
  local v; v=$(sched_var "$SCHED")
  wait_var "$v" closed 20
  carrier_in "$DID" "+441632960200" in_closed 1000
  admin_sql "UPDATE ivr_schedules SET override = '{\"mode\": \"open\"}', updated_at = now() WHERE id = '$SCHED'" >/dev/null
  pub pbx.routing.updated "{\"tenant_id\":\"$TA\"}"
  wait_var "$v" open 30; local st; st=$(gvar "$v")
  carrier_in "$DID" "+441632960200" in_open 3000
  info "schedule closed: carrier -> $DID: $(code in_closed); override open ($v = $st): $(code in_open)"
  if [ "$(code in_closed)" = 486 ] && [ "$st" = open ] && [ "$(code in_open)" = 200 ]; then
    pass in_schedule "inbound rule h1-closed: while the schedule is closed the DID answers busy (486); once it is open the DID's own target (voicemail) answers"
  else fail in_schedule "closed=$(code in_closed) state=$st open=$(code in_open)"; fi
}

check_in_block() {
  carrier_in "$DID" "$BLOCKED_CALLER" in_blocked 1000
  carrier_in "$DID" "+441632960201" in_ok 1000
  info "blocked caller $BLOCKED_CALLER -> $DID: $(reason in_blocked); another caller: $(code in_ok)"
  if [ "$(code in_blocked)" = 403 ] && [ "$(code in_ok)" != 403 ]; then
    pass in_block "inbound block list: $BLOCKED_CALLER is refused (403); other callers are not"
  else fail in_block "blocked=$(code in_blocked) other=$(code in_ok)"; fi
}

echo "ZenConnect Phase 1h tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
teardown
echo
echo "===== PHASE 1h SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
