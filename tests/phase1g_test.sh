#!/usr/bin/env bash
# ZenConnect Phase 1g: departments, ring groups and paging groups on real calls (migrations 033/034,
# services/pbx-provisioner/groups.py, services/web-admin/docs/departments.md).
#   tests/phase1g_test.sh                 all checks
#   tests/phase1g_test.sh ringall paging  selected checks (setup and cleanup always run)
# Setup (tenant acme, removed at the end): users for 1001/1002 (when they have none) in department
# "g1 Sales" (pickup on, receptionist 1003), department "g1 Closed" (shared schedule "g1 hours",
# Sunday-Thursday 08:00-17:00 Riyadh, 23 September every year off), ring groups 6290 (ring all,
# 1001+1002), 6291 (round robin 1001, 1002, 5 s each), 6292 (in "g1 Closed": member 1004, closed ->
# voicemail 1003, holiday -> receptionist) and paging group 6390 (page 1001+1002, department callers only).
# Office hours use the global zc_fake_now ("YYYY-MM-DD|Ddd|HHMM") instead of the clock.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
GEN="$COMPOSE_DIR/telephony/freeswitch/zen-generated"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1g.XXXXXX); chmod 755 "$WORK"
SIPP_DEBUG=${SIPP_DEBUG:-0}
DBG="$ROOT/tests/output/phase1g-sipp"
[ "$SIPP_DEBUG" = 1 ] && mkdir -p "$DBG"

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local

ALL=(ringall skip roundrobin pickup operator hours paging paging_refused)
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
uac() {  # from dest port mport hold_ms [extra...]
  local from=$1 dest=$2 port=$3 mport=$4 hold=$5; shift 5
  sipp_ -sf "$SC/uac_auth.xml" -s "$dest" -au "$from" -ap "$(pw $A "$from")" -key from_user "$from" -key domain "$A" \
    -key pcap "$PCAP" -d "$hold" -m 1 -p "$port" -mp "$mport" "$@"
}
msg_time() {  # file METHOD -> epoch-of-day seconds of the first such request
  sudo awk -v m="$2" '
    /^-+ [0-9]{4}-[0-9]{2}-[0-9]{2}T/ { split($2, dt, "T"); sub(/Z$/, "", dt[2]); split(dt[2], t, ":"); ts = t[1] * 3600 + t[2] * 60 + t[3] }
    $1 == m && $3 ~ /^SIP\/2\.0/ { print ts; exit }' "$1" 2>/dev/null
}
tags_since() {  # timestamp -> route_tag list of A-leg CDRs since then
  admin_sql "SELECT string_agg(route_tag, ',' ORDER BY start_stamp) FROM cdrs WHERE inserted_at >= '$1' AND route_tag LIKE 'ring_group_629%'"
}

# ----------------------------------------------------------------------------------------- setup
cleanup() {
  fs "global_setvar zc_fake_now=" >/dev/null
  admin_sql "DELETE FROM ring_groups WHERE tenant_id = '$TA' AND number IN ('6290','6291','6292');
             DELETE FROM paging_groups WHERE tenant_id = '$TA' AND number = '6390';
             DELETE FROM departments WHERE tenant_id = '$TA' AND name LIKE 'g1 %';
             DELETE FROM ivr_schedules WHERE tenant_id = '$TA' AND name = 'g1 hours';
             DELETE FROM web_users WHERE tenant_id = '$TA' AND email LIKE 'g1-%@acme.test';" >/dev/null
  "${DC[@]}" kill -s HUP pbx-provisioner >/dev/null 2>&1
  sudo rm -rf "$WORK"
}
trap cleanup EXIT

setup() {
  admin_sql "
    INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
      SELECT s.tenant_id, 'g1-' || s.username || '@acme.test', 'G1 ' || s.username, '\$argon2id\$v=19\$m=19456,t=2,p=1\$unused\$unused', '{agent}', s.id
        FROM sip_subscribers s WHERE s.tenant_id = '$TA' AND s.username IN ('1001', '1002', '1004')
         AND NOT EXISTS (SELECT 1 FROM web_users u WHERE u.sip_subscriber_id = s.id);
    INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by)
      VALUES ('$TA', 'g1 hours', 'Asia/Riyadh', '[{\"days\": [\"sun\",\"mon\",\"tue\",\"wed\",\"thu\"], \"open\": \"08:00\", \"close\": \"17:00\"}]',
              '[{\"name\": \"National Day\", \"date\": \"2026-09-23\", \"recurring\": \"yearly\"}]', 'phase1g', 'phase1g');
    INSERT INTO departments (tenant_id, name, operator_extension, pickup_enabled)
      VALUES ('$TA', 'g1 Sales', '1003', true);
    INSERT INTO departments (tenant_id, name, hours_mode, schedule_id, operator_extension, closed_dest, holiday_dest, pickup_enabled)
      SELECT '$TA', 'g1 Closed', 'schedule', id, '1003', '{\"type\": \"voicemail\", \"value\": \"1003\"}', '{\"type\": \"operator\"}', false
        FROM ivr_schedules WHERE tenant_id = '$TA' AND name = 'g1 hours';
    INSERT INTO department_members (department_id, user_id, tenant_id, role)
      SELECT d.id, u.id, d.tenant_id, 'member' FROM departments d JOIN web_users u ON u.tenant_id = d.tenant_id
        JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
       WHERE d.tenant_id = '$TA' AND d.name = 'g1 Sales' AND s.username IN ('1001', '1002');
    INSERT INTO ring_groups (tenant_id, department_id, name, number, strategy, ring_seconds, hours_mode)
      SELECT '$TA', id, 'g1 all', '6290', 'ring_all', 20, 'department' FROM departments WHERE tenant_id = '$TA' AND name = 'g1 Sales';
    INSERT INTO ring_groups (tenant_id, department_id, name, number, strategy, ring_seconds, hours_mode)
      SELECT '$TA', id, 'g1 rr', '6291', 'round_robin', 5, 'always' FROM departments WHERE tenant_id = '$TA' AND name = 'g1 Sales';
    INSERT INTO ring_groups (tenant_id, department_id, name, number, strategy, ring_seconds, hours_mode)
      SELECT '$TA', id, 'g1 closed', '6292', 'ring_all', 5, 'department' FROM departments WHERE tenant_id = '$TA' AND name = 'g1 Closed';
    INSERT INTO ring_group_members (ring_group_id, tenant_id, position, subscriber_id)
      SELECT g.id, g.tenant_id, CASE s.username WHEN '1001' THEN 0 ELSE 1 END, s.id FROM ring_groups g JOIN sip_subscribers s ON s.tenant_id = g.tenant_id
       WHERE g.tenant_id = '$TA' AND g.number IN ('6290', '6291') AND s.username IN ('1001', '1002');
    INSERT INTO ring_group_members (ring_group_id, tenant_id, position, subscriber_id)
      SELECT g.id, g.tenant_id, 0, s.id FROM ring_groups g JOIN sip_subscribers s ON s.tenant_id = g.tenant_id
       WHERE g.tenant_id = '$TA' AND g.number = '6292' AND s.username = '1004';
    INSERT INTO paging_groups (tenant_id, department_id, name, number, mode, allowed_callers, max_seconds)
      SELECT '$TA', id, 'g1 page', '6390', 'page', 'department', 30 FROM departments WHERE tenant_id = '$TA' AND name = 'g1 Sales';
    INSERT INTO paging_group_members (paging_group_id, tenant_id, subscriber_id)
      SELECT g.id, g.tenant_id, s.id FROM paging_groups g JOIN sip_subscribers s ON s.tenant_id = g.tenant_id
       WHERE g.tenant_id = '$TA' AND g.number = '6390' AND s.username IN ('1001', '1002');" >/dev/null || return 1
  "${DC[@]}" kill -s HUP pbx-provisioner >/dev/null 2>&1
  local i
  for i in $(seq 1 30); do
    grep -q 'zc_paging_6390' "$GEN/dialplan/$A.xml" 2>/dev/null && fs "xml_locate dialplan" 2>/dev/null | grep -q 'zc_paging_6390' && break
    sleep 1
  done
  sleep 2  # the provisioner's reloadxml after writing
  grep -q 'zc_paging_6390' "$GEN/dialplan/$A.xml"
}

# ----------------------------------------------------------------------------------------- checks
check_ringall() {
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail ringall "registration failed"; return; }
  uas uas_ring.xml 25071 27010 ra_1001; local b=$!
  uas uas_answer.xml 25072 27020 ra_1002; local c=$!
  sleep 0.5
  uac 1000 6290 25062 26000 3000; local ra=$?
  wait $b; local rb=$?; wait $c; local rc=$?
  local i1 i2 gap; i1=$(msg_time "$WORK/ra_1001.msg" INVITE); i2=$(msg_time "$WORK/ra_1002.msg" INVITE)
  gap=$(awk -v a="${i1:-0}" -v b="${i2:-99}" 'BEGIN{d=b-a; if(d<0)d=-d; printf "%.2f", d}')
  info "6290: INVITEs ${gap}s apart; rc caller=$ra 1001(ring, cancelled)=$rb 1002(answer)=$rc"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ] && awk -v g="$gap" 'BEGIN{exit !(g < 1)}'; then
    pass ringall "department ring group 6290 (ring all) rings 1001+1002 together; 1002 answers, 1001 is cancelled"
  else fail ringall "rc caller=$ra 1001=$rb 1002=$rc gap=${gap}s"; fi
}

check_skip() {
  # pbx-control sets hash zc_rg/<ext>@<domain> = 0 while a member must not get ring-group calls
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail skip "registration failed"; return; }
  fs "hash insert/zc_rg/1001@$A/0" >/dev/null
  uas uas_ring.xml 25071 27010 sk_1001; local b=$!
  uas uas_answer.xml 25072 27020 sk_1002; local c=$!
  sleep 0.5
  uac 1000 6290 25062 26000 2000; local ra=$?
  wait $c; local rc=$?
  fs "hash delete/zc_rg/1001@$A" >/dev/null
  sudo kill $b 2>/dev/null; wait $b 2>/dev/null
  local got=no; sudo grep -q '^INVITE' "$WORK/sk_1001.msg" 2>/dev/null && got=yes
  info "zc_rg says skip 1001: 1001 offered=$got, 1002 answered rc=$rc, caller rc=$ra"
  if [ $ra -eq 0 ] && [ $rc -eq 0 ] && [ $got = no ]; then pass skip "a member marked 'no ring-group calls' (hash zc_rg) is skipped; the others still ring"
  else fail skip "caller=$ra 1002=$rc 1001 offered=$got"; fi
  absorb_mwi 25071
}

check_roundrobin() {
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail roundrobin "registration failed"; return; }
  # each phone answers exactly one call: call 1 must start at 1001, call 2 at 1002
  uas uas_answer.xml 25071 27010 rr_1001; local b=$!
  uas uas_answer.xml 25072 27020 rr_1002; local c=$!
  sleep 0.5
  uac 1000 6291 25062 26000 1500; local r1=$?
  local t2; t2=$(date -u +%s.%N | awk '{s=$1 % 86400; printf "%.2f", s}')
  uac 1000 6291 25062 26000 1500; local r2=$?
  wait $b; local rb=$?; wait $c; local rc=$?
  local i1 i2 lag; i1=$(msg_time "$WORK/rr_1001.msg" INVITE); i2=$(msg_time "$WORK/rr_1002.msg" INVITE)
  lag=$(awk -v t="$t2" -v i="${i2:-0}" 'BEGIN{printf "%.1f", i-t}')
  info "6291: call 1 -> 1001 (rc $r1/$rb), call 2 -> 1002 ${lag}s after dialling (rc $r2/$rc)"
  if [ $r1 -eq 0 ] && [ $r2 -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ] && awk -v l="$lag" 'BEGIN{exit !(l >= 0 && l < 4)}'; then
    pass roundrobin "round robin 6291: first call starts at 1001, the next at 1002 (rang ${lag}s after dialling, 1001 skipped)"
  else fail roundrobin "rc $r1/$r2 phones $rb/$rc lag=${lag}s"; fi
}

check_pickup() {
  reg_ready 1001 25071 || { fail pickup "1001 could not register"; return; }
  uas uas_ring.xml 25071 27010 gp_1001; local b=$!
  sleep 0.5
  uac 1000 1001 25062 26000 9000 & local a=$!
  sleep 2.5
  sipp_ -sf "$SC/uac_wait_bye.xml" -s '*8' -au 1002 -ap "$(pw $A 1002)" -key from_user 1002 -key domain "$A" \
     -key pcap "$PCAP" -m 1 -p 25064 -mp 28000; local rc=$?
  wait $a; local ra=$?; wait $b; local rb=$?
  info "1000 -> 1001 ringing; 1002 (same department) dials *8: rc picker=$rc caller=$ra ringing=$rb"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ $rc -eq 0 ]; then pass pickup "group pickup *8: 1002 answers the call ringing at department colleague 1001"
  else fail pickup "rc caller=$ra ringing=$rb picker=$rc"; fi
}

check_operator() {
  reg_ready 1003 25073 || { fail operator "1003 could not register"; return; }
  uas uas_answer.xml 25073 27030 op_1003; local b=$!
  sleep 0.5
  uac 1001 0 25062 26000 2000; local ra=$?
  wait $b; local rb=$?
  info "1001 dials 0 -> receptionist 1003: rc caller=$ra 1003=$rb"
  if [ $ra -eq 0 ] && [ $rb -eq 0 ]; then pass operator "a department member dialling 0 reaches the department's receptionist (1003)"
  else fail operator "rc caller=$ra 1003=$rb"; fi
}

check_hours() {
  local mark tags
  mark=$(admin_sql "SELECT now()")
  fs "global_setvar zc_fake_now=2026-12-06|Sun|1000" >/dev/null
  uac 1000 6292 25062 26000 1500 >/dev/null; sleep 1
  fs "global_setvar zc_fake_now=2026-12-04|Fri|1000" >/dev/null
  uac 1000 6292 25062 26000 1500 >/dev/null; sleep 1
  fs "global_setvar zc_fake_now=2026-09-23|Wed|1000" >/dev/null
  uac 1000 6292 25062 26000 1500 >/dev/null
  fs "global_setvar zc_fake_now=" >/dev/null
  sleep 2
  tags=$(tags_since "$mark")
  info "Sunday 10:00, Friday 10:00, 23 September -> CDR route tags: $tags"
  if [ "$tags" = "ring_group_6292,ring_group_6292_closed,ring_group_6292_holiday" ]; then
    pass hours "6292 follows its department's hours: open rings members, Friday -> closed rule, National Day -> holiday rule"
  else fail hours "route tags '$tags'"; fi
}

check_paging() {
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail paging "registration failed"; return; }
  uas uas_answer.xml 25071 27010 pg_1001; local b=$!
  uas uas_answer.xml 25072 27020 pg_1002; local c=$!
  sleep 0.5
  uac 1001 6390 25062 26000 3000; local ra=$?   # 1001 pages: only 1002 is called
  sleep 1
  sudo kill $b 2>/dev/null; wait $b 2>/dev/null
  wait $c; local rc=$?
  local auto=no own=no
  sudo grep -qi 'answer-after=0' "$WORK/pg_1002.msg" 2>/dev/null && auto=yes
  sudo grep -q '^INVITE' "$WORK/pg_1001.msg" 2>/dev/null && own=yes
  info "1001 pages 6390: 1002 called with auto-answer=$auto (rc $rc), caller rc=$ra, pager's own phone called=$own"
  if [ $ra -eq 0 ] && [ $rc -eq 0 ] && [ $auto = yes ] && [ $own = no ]; then
    pass paging "page 6390: members' phones are called with Call-Info answer-after=0 and released when the pager hangs up; the pager is skipped"
  else fail paging "caller=$ra 1002=$rc auto=$auto own=$own"; fi
}

check_paging_refused() {
  sipp_ -sf "$SC/uac_expect_reject.xml" -s 6390 -au 1003 -ap "$(pw $A 1003)" -key from_user 1003 -key domain "$A" -key to_domain "$A" \
    -m 1 -p 25063 -mp 26100; local r=$?
  info "1003 (not in the department) calls 6390: expect 403, rc=$r"
  if [ $r -eq 0 ]; then pass paging_refused "paging group limited to its department refuses other callers (403)"
  else fail paging_refused "rc=$r"; fi
}

# ----------------------------------------------------------------------------------------- run
if ! setup; then
  fail setup "could not create the test departments and groups (dial plan not rendered)"
else
  pass setup "departments, ring groups and a paging group rendered into the $A dial plan"
  for c in "${CHECKS[@]}"; do "check_$c"; done
fi
echo; echo "== Phase 1g summary =="; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
