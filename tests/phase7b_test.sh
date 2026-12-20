#!/usr/bin/env bash
# ZenConnect Phase 7b: acceptance journey 5, after hours, in reports (build plan P7-01).
#   split      calls by office hours follow the company's business-hours schedule as the IVR reads it
#              (Asia/Dubai, Sun-Thu 08:00-17:00, a holiday with no hours): a disposable zz-p7b company with
#              five synthetic calls gives open 1, closed 3, holiday 1
#   answered   "answered outside office hours" counts inbound calls only: 2 of the 3 inbound outside-hours calls;
#              turning the schedule's live override on changes no past numbers
#   volume     200,000 synthetic calls over six months in a second disposable company with the same schedule:
#              six months by month and office hours loads within the 15 s report limit and matches the rules
#              worked out per call
#   northwind  on the Northwind demo (read only), six months by month with the outside-hours metrics loads within
#              the 15 s report limit and matches the same rules worked out per call (Northwind has no schedule, so
#              this proves reports without one are unchanged)
#   tests/phase7b_test.sh            all checks
#   tests/phase7b_test.sh split      selected checks
# The zz-p7b company is created and deleted by the test. Signs its own short reporting tokens with the dev keys
# in secrets/acd-dev-keys (never printed). Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p7b.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
REP=http://127.0.0.1:8104/api/v1
NW=4e4f5254-4857-4e44-8000-000000000001   # Northwind demo (deploy/demo/northwind_data.py)
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
SLUG="zz-p7b-$(date +%s)"

ALL=(split answered volume northwind)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub 00000000-0000-4000-8000-0000000007b1 -roles supervisor -aud reporting; }
query() {  # tid from to tz metrics-json dims-json -> body in $WORK/b.json, prints seconds
  local t0; t0=$(date +%s%N)
  curl -s -m 60 -X POST -H "Authorization: Bearer $(tok "$1")" -H 'Content-Type: application/json' -o "$WORK/b.json" \
    -d "{\"period\":{\"from\":\"$2\",\"to\":\"$3\"},\"time_zone\":\"$4\",\"queries\":[{\"key\":\"m\",\"query\":{\"metrics\":$5,\"dimensions\":$6}}]}" \
    "$REP/tenants/$1/reporting/query/batch"
  awk -v n="$(( ($(date +%s%N) - t0) / 1000000 ))" 'BEGIN { printf "%.2f", n / 1000 }'
}
cleanup() {
  [ -n "${TID:-}" ] && q "DELETE FROM tenants WHERE id = '$TID' AND slug LIKE 'zz-p7b-%'" >/dev/null
  [ -n "${VID:-}" ] && q "DELETE FROM tenants WHERE id = '$VID' AND slug LIKE 'zz-p7b-%'" >/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

# --- the disposable company: a Monday two weeks back, its Tuesday a holiday -------------------------------------
MON=$(date -u -d "last monday -7 days" +%F); TUE=$(date -u -d "$MON +1 day" +%F)
FROM=$(date -u -d "$MON -1 day" +%F); TO=$(date -u -d "$MON +2 days" +%F)
setup() {
  TID=$(q "INSERT INTO tenants (slug, name) VALUES ('$SLUG', 'zz phase 7b') RETURNING id")
  [ -n "$TID" ] || { echo "could not create the test company"; exit 1; }
  q "SET app.tenant_id = '$TID';
     INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by)
     VALUES ('$TID', 'Business hours', 'Asia/Dubai',
       '[{\"days\": [\"sun\",\"mon\",\"tue\",\"wed\",\"thu\"], \"open\": \"08:00\", \"close\": \"17:00\"}]',
       '[{\"name\": \"Test holiday\", \"date\": \"$TUE\"}]', 'phase7b', 'phase7b');" >/dev/null
  # Five calls (Dubai = UTC+4): name, local start, direction, answered.
  local name at dir ans id ansx
  while IFS='|' read -r name at dir ans; do
    id=$(cat /proc/sys/kernel/random/uuid)
    ansx=NULL; [ "$ans" = yes ] && ansx="('$at'::timestamp AT TIME ZONE 'Asia/Dubai') + interval '5 seconds'"
    q "INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
         duration, billsec, hangup_cause)
       VALUES ('$TID', '$id', '+15550100', '1001', '$at'::timestamp AT TIME ZONE 'Asia/Dubai', $ansx,
         ('$at'::timestamp AT TIME ZONE 'Asia/Dubai') + interval '65 seconds', 65,
         CASE WHEN '$ans' = 'yes' THEN 60 ELSE 0 END, CASE WHEN '$ans' = 'yes' THEN 'NORMAL_CLEARING' ELSE 'NO_ANSWER' END);
       INSERT INTO rpt_calls (tenant_id, call_id, direction, destination_number, extensions, answered_by_extension,
         started_at, answered_at, ended_at, duration_sec, billsec, hangup_cause)
       VALUES ('$TID', '$id', '$dir', '1001', '{1001}', CASE WHEN '$ans' = 'yes' THEN '1001' END,
         '$at'::timestamp AT TIME ZONE 'Asia/Dubai', ($ansx)::timestamptz,
         ('$at'::timestamp AT TIME ZONE 'Asia/Dubai') + interval '65 seconds', 65,
         CASE WHEN '$ans' = 'yes' THEN 60 ELSE 0 END, 'NORMAL_CLEARING')" >/dev/null || { echo "seed failed ($name)"; exit 1; }
  done <<EOF
night_answered|$MON 03:00|inbound|yes
night_missed|$MON 03:10|inbound|no
day_answered|$MON 10:00|inbound|yes
holiday_answered|$TUE 11:00|inbound|yes
evening_outbound|$MON 21:00|outbound|yes
EOF
}

split_counts() {  # -> "open closed holiday no_schedule"
  query "$TID" "$FROM" "$TO" Asia/Dubai '["calls"]' '["office_hours"]' >/dev/null
  jq -r '[.results[0].result.rows[]? | {(.office_hours): .calls}] | add // {} |
    "\(.open // 0) \(.closed // 0) \(.holiday // 0) \(.no_schedule // 0)"' "$WORK/b.json"
}
outside_counts() {  # -> "outside answered_outside"
  query "$TID" "$FROM" "$TO" Asia/Dubai '["calls_outside_hours","calls_answered_outside_hours"]' '[]' >/dev/null
  jq -r '.results[0].result.totals | "\(.calls_outside_hours // "none") \(.calls_answered_outside_hours // "none")"' "$WORK/b.json"
}

check_split() {
  local got; got=$(split_counts)
  info "zz company $MON (Mon) and $TUE (holiday), by office hours (open closed holiday no_schedule): $got"
  [ "$got" = "1 3 1 0" ] && pass split "calls by office hours: open 1, closed 3, holiday 1 as the schedule says" ||
    fail split "got '$got', want '1 3 1 0' $(jq -c '.results[0].error // empty' "$WORK/b.json")"
}

check_answered() {
  local got after
  got=$(outside_counts)
  q "SET app.tenant_id = '$TID'; UPDATE ivr_schedules SET override = '{\"mode\": \"open\"}' WHERE tenant_id = '$TID'" >/dev/null
  after=$(outside_counts)
  info "inbound outside office hours / answered: $got; with the live override set to open: $after"
  [ "$got" = "3 2" ] && [ "$after" = "3 2" ] &&
    pass answered "inbound calls outside office hours 3, answered outside office hours 2 (the outbound call is not counted; the live override changes no history)" ||
    fail answered "got '$got' then '$after', want '3 2' both times"
}

check_volume() {
  local f t n s rows raw
  f=$(date -u -d '-182 days' +%F); t=$(date -u +%F)
  VID=$(q "INSERT INTO tenants (slug, name) VALUES ('$SLUG-v', 'zz phase 7b volume') RETURNING id")
  [ -n "$VID" ] || { fail volume "could not create the volume company"; return; }
  q "INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by)
     SELECT '$VID', name, timezone, weekly, holidays, created_by, updated_by FROM ivr_schedules WHERE tenant_id = '$TID';
     INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, end_stamp, duration, billsec, hangup_cause)
     SELECT '$VID', gen_random_uuid(), '+15550100', '1001', ts, ts + interval '1 minute', 60, 0, 'NO_ANSWER'
       FROM generate_series(1, 200000) g, LATERAL (SELECT '$f'::timestamptz + (g * interval '1 second' * 78) AS ts) x" >/dev/null ||
    { fail volume "seed failed"; return; }
  n=$(q "SELECT count(*) FROM cdrs WHERE tenant_id = '$VID'")
  s=$(query "$VID" "$f" "$t" UTC '["calls"]' '["month","office_hours"]')
  rows=$(jq -r '[.results[0].result.rows[]? | {k: .office_hours, v: .calls}] | group_by(.k) |
    map("\(.[0].k)=\(map(.v) | add)") | join(" ")' "$WORK/b.json")
  raw=$(q "SELECT string_agg(s || '=' || n, ' ' ORDER BY s) FROM (SELECT
      rpt_office_hours_state(oh.tz, oh.weekly, oh.holiday_days, oh.holidays, c.start_stamp) s, count(*) n
    FROM cdrs c LEFT JOIN rpt_office_hours('$VID') oh ON true
    WHERE c.tenant_id = '$VID' AND c.start_stamp >= '$f' AND c.start_stamp < '$t'::date + 1 GROUP BY 1) x")
  info "$n synthetic calls, six months by month and office hours in $s s: $rows; per call $raw"
  [ -n "$rows" ] && [ "$rows" = "$raw" ] && awk -v s="$s" 'BEGIN { exit !(s < 15) }' &&
    pass volume "$n calls by month and office hours in $s s ($rows) match the per-call rules" ||
    fail volume "took $s s, got '$rows' vs per call '$raw' $(jq -c '.results[0].error // empty' "$WORK/b.json")"
}

check_northwind() {
  [ "$(q "SELECT count(*) FROM tenants WHERE id = '$NW'")" = 1 ] || { fail northwind "the Northwind demo company is needed (make demo)"; return; }
  local f t s rows err sched raw
  f=$(date -u -d '-182 days' +%F); t=$(date -u +%F)
  s=$(query "$NW" "$f" "$t" UTC '["calls","calls_outside_hours","calls_answered_outside_hours"]' '["month"]')
  rows=$(jq -r '[.results[0].result.rows[]?] | "\(map(.calls_outside_hours) | add // "none") \(map(.calls_answered_outside_hours) | add // "none")"' "$WORK/b.json")
  err=$(jq -r '.results[0].error.detail // empty' "$WORK/b.json")
  sched=$(q "SELECT coalesce((SELECT schedule_name FROM rpt_office_hours('$NW')), 'no schedule')")
  # The same rules per call, as superuser: inbound by call events, answered by the outcome rule.
  raw=$(q "SELECT count(*) FILTER (WHERE s IN ('closed', 'holiday')) || ' ' || count(*) FILTER (WHERE s IN ('closed', 'holiday') AND o.answered)
    FROM cdrs c JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text AND r.direction = 'inbound'
    LEFT JOIN rpt_office_hours('$NW') oh ON true
    CROSS JOIN LATERAL rpt_office_hours_state(oh.tz, oh.weekly, oh.holiday_days, oh.holidays, c.start_stamp) s
    LEFT JOIN LATERAL rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number, c.caller_extension,
      c.answer_stamp, c.end_stamp, c.billsec) o ON true
    WHERE c.tenant_id = '$NW' AND c.start_stamp >= '$f' AND c.start_stamp < '$t'::date + 1")
  info "Northwind six months by month ($sched): outside / answered outside $rows in $s s${err:+ ($err)}; per call $raw"
  [ "$rows" = "$raw" ] && awk -v s="$s" 'BEGIN { exit !(s < 15) }' &&
    pass northwind "six months by month in $s s; outside / answered outside $rows ($sched) match the per-call rules" ||
    fail northwind "took $s s, got '$rows' ${err:+($err) }vs per call '$raw'"
}

NEED_CO=0; for c in "${CHECKS[@]}"; do case $c in split|answered|volume) NEED_CO=1 ;; esac; done
[ $NEED_CO = 1 ] && setup
for c in "${CHECKS[@]}"; do
  case $c in
    split) check_split ;; answered) check_answered ;; volume) check_volume ;; northwind) check_northwind ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 7b SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
