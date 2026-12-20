#!/usr/bin/env bash
# ZenConnect Phase 7a: acceptance journey 9, analytics (build plan P7-01) on the Northwind demo (read only).
#   reconcile  six months of calls in reporting (total and by month) match the raw call records within 0.5%
#   answered   the six-month view by month with answered calls loads within the 15 s report limit and its
#              answered count matches the per-call outcome rule within 0.5%
#   export     the six-month CSV export of "Calls by direction" adds up to the same calls and answered calls
#   tests/phase7a_test.sh            all checks
#   tests/phase7a_test.sh export     selected checks
# Reads only. Signs its own short reporting tokens with the dev keys in secrets/acd-dev-keys (never printed).
# Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p7a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
REP=http://127.0.0.1:8104/api/v1
T=4e4f5254-4857-4e44-8000-000000000001   # Northwind demo (deploy/demo/northwind_data.py)
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
FROM=$(date -u -d '-182 days' +%F); TO=$(date -u +%F)
LIMIT_PCT=0.5

ALL=(reconcile answered export)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$T" -sub 00000000-0000-4000-8000-0000000007a1 -roles supervisor -aud reporting; }
batch() {  # metrics-json dims-json -> body in $WORK/b.json, prints seconds
  local t0; t0=$(date +%s%N)
  curl -s -m 60 -X POST -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -o "$WORK/b.json" \
    -d "{\"period\":{\"from\":\"$FROM\",\"to\":\"$TO\"},\"time_zone\":\"UTC\",\"queries\":[{\"key\":\"m\",\"query\":{\"metrics\":$1,\"dimensions\":$2}}]}" \
    "$REP/tenants/$T/reporting/query/batch"
  awk -v n="$(( ($(date +%s%N) - t0) / 1000000 ))" 'BEGIN { printf "%.2f", n / 1000 }'
}
within() {  # a b -> true when |a-b| <= LIMIT_PCT% of b
  awk -v a="$1" -v b="$2" -v l="$LIMIT_PCT" 'BEGIN { d = a - b; if (d < 0) d = -d; exit !(b > 0 && d * 100 <= l * b) }'
}
trap 'rm -rf "$WORK"' EXIT

[ "$(q "SELECT count(*) FROM tenants WHERE id = '$T'")" = 1 ] || { echo "the Northwind demo company is needed (make demo)"; exit 1; }
RAW=$(q "SELECT count(*) FROM cdrs WHERE tenant_id = '$T' AND start_stamp >= '$FROM' AND start_stamp < '$TO'::date + 1")
info "Northwind $FROM to $TO: $RAW call records"

check_reconcile() {
  local s1 s2 total months
  s1=$(batch '["calls"]' '[]'); total=$(jq -r '.results[0].result.totals.calls // empty' "$WORK/b.json")
  s2=$(batch '["calls"]' '["month"]'); months=$(jq -r '[.results[0].result.rows[]?.calls] | add // empty' "$WORK/b.json")
  info "reporting: $total calls ($s1 s), by month $months ($s2 s); raw $RAW"
  [ -n "$total" ] && [ -n "$months" ] && within "$total" "$RAW" && [ "$months" = "$total" ] &&
    pass reconcile "six months: reporting $total calls, by month $months, raw call records $RAW (limit ${LIMIT_PCT}%)" ||
    fail reconcile "reporting '$total', by month '$months', raw $RAW"
}

ANSWERED_RAW=""
answered_raw() {  # the outcome rule (rpt_call_outcome) per call, as superuser (no report limit)
  [ -n "$ANSWERED_RAW" ] || ANSWERED_RAW=$(q "SELECT count(*) FILTER (WHERE o.answered) FROM cdrs c
    LEFT JOIN LATERAL rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number, c.caller_extension,
      c.answer_stamp, c.end_stamp, c.billsec) o ON true
    WHERE c.tenant_id = '$T' AND c.start_stamp >= '$FROM' AND c.start_stamp < '$TO'::date + 1")
  echo "$ANSWERED_RAW"
}

check_answered() {
  local s ans err raw
  s=$(batch '["calls","calls_answered"]' '["month"]')
  ans=$(jq -r '[.results[0].result.rows[]?.calls_answered] | add // empty' "$WORK/b.json")
  err=$(jq -r '.results[0].error.detail // empty' "$WORK/b.json")
  raw=$(answered_raw)
  info "six months by month with answered calls: $s s, answered ${ans:-none}${err:+ ($err)}; outcome rule $raw"
  [ -n "$ans" ] && within "$ans" "$raw" && awk -v s="$s" 'BEGIN { exit !(s < 15) }' &&
    pass answered "six-month view by month in $s s; answered $ans vs $raw by the outcome rule" ||
    fail answered "took $s s, answered '${ans}' ${err:+($err) }vs $raw"
}

check_export() {
  local code calls ans raw
  code=$(curl -s -m 120 -o "$WORK/e.csv" -w '%{http_code}' -H "Authorization: Bearer $(tok)" \
    "$REP/tenants/$T/reporting/standard/calls_summary?from=$FROM&to=$TO&grain=month&time_zone=UTC&format=csv")
  # Columns: Month, Call direction, Calls, Answered calls, ...; the last row is the total.
  calls=$(sed '1d' "$WORK/e.csv" | awk -F, '$1 != "Total" { s += $3 } END { print s + 0 }')
  ans=$(sed '1d' "$WORK/e.csv" | awk -F, '$1 != "Total" { s += $4 } END { print s + 0 }')
  local tot; tot=$(awk -F, '$1 == "Total" { print $3 "/" $4 }' "$WORK/e.csv")
  raw=$(answered_raw)
  info "CSV $code: $(($(wc -l <"$WORK/e.csv") - 2)) rows, $calls calls, $ans answered, total row $tot (raw $RAW, outcome rule $raw)"
  [ "$code" = 200 ] && within "$calls" "$RAW" && within "$ans" "$raw" && [ "$tot" = "$calls/$ans" ] &&
    pass export "six-month CSV adds up: $calls calls (raw $RAW), $ans answered (outcome rule $raw)" ||
    fail export "status $code, calls $calls vs $RAW, answered $ans vs $raw"
}

for c in "${CHECKS[@]}"; do
  case $c in
    reconcile) check_reconcile ;; answered) check_answered ;; export) check_export ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 7a SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
