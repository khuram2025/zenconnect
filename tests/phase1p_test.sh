#!/usr/bin/env bash
# ZenConnect Phase 1p: optional call exports in the stack (services/call-export, compose profile "exports",
# docs/csat-and-cdr-export.md). Synthetic company, loopback receivers, nothing leaves the host.
#   off       with the process switches off the container runs idle: healthy, no line sent although the
#             company's export is on and a call was written
#   cdr       switched on with 127.0.0.1 on the allow-list: every call (also the one written while off) reaches
#             the Active Socket collector as one 27-field 3CX line, marked sent in the outbox
#   csat      a finished post-call survey reaches the webhook as zenconnect.csat/v1 with its call id
#   allow     a company collector that is not on CALL_EXPORT_CDR_ALLOW gets nothing and the line stays queued
#   tests/phase1p_test.sh            all checks (in order; each builds on the one before)
# Run as the stack's owner (docker access). The export role gets a random test password that is removed at the end.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml" --profile exports)
TOOLS="$ROOT/tests/tools"
WORK=$(mktemp -d /tmp/zen_p1p.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(off cdr csat allow)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }

TID=$(python3 -c 'import uuid; print(uuid.uuid4())'); FLOW=$(python3 -c 'import uuid; print(uuid.uuid4())')
DOM="zz-export-${TID:0:8}.test"
PW=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
CDR_PORT=25190; HOOK_PORT=25191; OTHER_PORT=25192
SINKS=()

cleanup() {
  CALL_EXPORT_DB_PASSWORD= "${DC[@]}" rm -sf call-export >/dev/null 2>&1
  for p in "${SINKS[@]}"; do kill "$p" 2>/dev/null; done
  sql -c "DELETE FROM tenants WHERE id = '$TID'" >/dev/null </dev/null
  sql -c "ALTER ROLE zen_call_export PASSWORD NULL" >/dev/null </dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

sink() { python3 "$TOOLS/export_sink.py" "$1" "$2" "$3" & SINKS+=($!); }
sink tcp "$CDR_PORT" "$WORK/cdr.txt"; sink http "$HOOK_PORT" "$WORK/hook.txt"; sink tcp "$OTHER_PORT" "$WORK/other.txt"
touch "$WORK/cdr.txt" "$WORK/hook.txt" "$WORK/other.txt"

# synthetic company with two extensions, the CDR export on (collector on loopback) and a CSAT survey with a webhook
sql >/dev/null <<SQL || { echo "setup failed"; exit 1; }
INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$TID', 'zz-export-${TID:0:8}', 'export test', '$DOM');
INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES
  ('$TID', '1001', '$DOM', repeat('0', 32), repeat('0', 32), 'Agent One'),
  ('$TID', '1002', '$DOM', repeat('0', 32), repeat('0', 32), 'Agent Two');
INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by) VALUES ('$FLOW', '$TID', 'csat', 0, 't');
INSERT INTO cdr_export_settings (tenant_id, enabled, host, port, time_zone) VALUES ('$TID', true, '127.0.0.1', $CDR_PORT, 'UTC');
INSERT INTO csat_surveys (tenant_id, flow_id, enabled, transfer_alias, webhook_enabled, webhook_url)
  VALUES ('$TID', '$FLOW', true, 'csat', true, 'http://127.0.0.1:$HOOK_PORT/csat');
SQL
echo "ALTER ROLE zen_call_export PASSWORD :'pw';" | sql -v pw="$PW" >/dev/null

write_cdr() {  # call id -> a finished internal call written the way the phone system writes it
  sql >/dev/null <<SQL
SET ROLE zen_cdr;
INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
  duration, billsec, hangup_cause, direction)
VALUES ('$TID', '$1', '1001', '1002', now() - interval '70 seconds', now() - interval '66 seconds', now(), 70, 66,
  'NORMAL_CLEARING', 'internal');
RESET ROLE;
SQL
}
start_export() {  # on|off -> (re)create the container with these switches
  CALL_EXPORT_DB_PASSWORD="$PW" CALL_EXPORT_CDR_SOCKET="$1" CALL_EXPORT_CSAT_WEBHOOK="$1" \
  CALL_EXPORT_CDR_ALLOW="127.0.0.1:$CDR_PORT" CALL_EXPORT_WEBHOOK_ALLOW="http://127.0.0.1:$HOOK_PORT/" \
    "${DC[@]}" up -d --build --force-recreate call-export >"$WORK/up.log" 2>&1 || { cat "$WORK/up.log"; return 1; }
  local i; for i in $(seq 1 30); do curl -sf -m 2 http://127.0.0.1:8109/readyz >"$WORK/health.json" 2>/dev/null && return 0; sleep 1; done
  return 1
}
lines() { local n; n=$(grep -c . "$1" 2>/dev/null); echo "${n:-0}"; }
wait_lines() {  # file n seconds
  local i; for i in $(seq 1 "$3"); do [ "$(lines "$1")" -ge "$2" ] && return 0; sleep 1; done; return 1
}
fields() {  # line -> number of CSV fields
  python3 -c 'import csv,sys; print(len(next(csv.reader([sys.argv[1]]))))' "$1"
}

CALL1=$(python3 -c 'import uuid; print(uuid.uuid4())'); CALL2=$(python3 -c 'import uuid; print(uuid.uuid4())')

check_off() {
  start_export off || { fail off "the container did not become healthy"; return; }
  write_cdr "$CALL1"
  sleep 6
  local n queued; n=$(lines "$WORK/cdr.txt")
  queued=$(sql -c "SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$TID' AND sent_at IS NULL" </dev/null)
  info "health: $(cat "$WORK/health.json"); collector lines $n; queued $queued"
  if [ "$n" -eq 0 ] && [ "$queued" -ge 1 ] && grep -q '"cdr_sent": 0' "$WORK/health.json"; then
    pass off "switches off: the container runs idle and healthy; the call stays queued and nothing is sent"
  else fail off "lines=$n queued=$queued health=$(cat "$WORK/health.json")"; fi
}

check_cdr() {
  start_export on || { fail cdr "the container did not become healthy"; return; }
  write_cdr "$CALL2"
  wait_lines "$WORK/cdr.txt" 2 30
  local l1 l2 f1 f2 sent
  l1=$(grep -m1 "$CALL1" "$WORK/cdr.txt"); l2=$(grep -m1 "$CALL2" "$WORK/cdr.txt")
  f1=$( [ -n "$l1" ] && fields "$l1" || echo 0 ); f2=$( [ -n "$l2" ] && fields "$l2" || echo 0 )
  sent=$(sql -c "SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$TID' AND sent_at IS NOT NULL" </dev/null)
  info "collector got $(lines "$WORK/cdr.txt") line(s); fields $f1/$f2; outbox sent $sent"
  [ -n "$l2" ] && info "line: ${l2:0:160}"
  if [ "$f1" -eq 27 ] && [ "$f2" -eq 27 ] && [ "$sent" -eq 2 ] && [[ "$l2" == *"Agent One"* ]]; then
    pass cdr "switched on: both calls (one written while off) reach the loopback collector as 27-field 3CX lines and are marked sent"
  else fail cdr "line1 fields=$f1 line2 fields=$f2 sent=$sent"; fi
}

check_csat() {
  local call; call=$(python3 -c 'import uuid; print(uuid.uuid4())')
  sql -c "SELECT csat_record('$TID', '$FLOW', '$call', '{\"status\":\"completed\",\"end_reason\":\"finished\",\"ivr_number\":\"8250\",\"transfer_alias\":\"csat\",\"caller_number\":\"+15550100\",\"transferring_extension\":\"1001\",\"answers\":[{\"tag\":\"rating\",\"value\":\"4\"}],\"started_at\":\"2026-12-16T10:00:00Z\",\"ended_at\":\"2026-12-16T10:00:21Z\"}'::jsonb)" >/dev/null </dev/null
  wait_lines "$WORK/hook.txt" 1 30
  local body; body=$(grep -m1 "$call" "$WORK/hook.txt")
  info "webhook body: ${body:0:200}"
  if [[ "$body" == *'"schema": "zenconnect.csat/v1"'* || "$body" == *'"schema":"zenconnect.csat/v1"'* ]] && [[ "$body" == *'"rating"'* ]]; then
    pass csat "a finished survey reaches the loopback webhook as zenconnect.csat/v1 with its call id and answers"
  else fail csat "no matching webhook body (got $(lines "$WORK/hook.txt"))"; fi
}

check_allow() {
  sql -c "UPDATE cdr_export_settings SET port = $OTHER_PORT WHERE tenant_id = '$TID'" >/dev/null </dev/null
  local call; call=$(python3 -c 'import uuid; print(uuid.uuid4())')
  write_cdr "$call"
  sleep 8
  local n queued; n=$(lines "$WORK/other.txt")
  queued=$(sql -c "SELECT count(*) FROM cdr_export_outbox WHERE tenant_id = '$TID' AND sent_at IS NULL" </dev/null)
  info "collector not on the allow-list got $n line(s); queued $queued"
  if [ "$n" -eq 0 ] && [ "$queued" -ge 1 ]; then
    pass allow "a collector the company names but the allow-list does not gets nothing; the line stays queued"
  else fail allow "lines=$n queued=$queued"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo
echo "== Phase 1p summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
