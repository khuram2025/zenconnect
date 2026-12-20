#!/usr/bin/env bash
# ZenConnect Phase 6m: first-run checklist (build plan P6-10, "Getting started": install, connect lines and systems,
# teach AI agents, go live) on a running stack, in a throwaway company (zz-p6m-*) that the test creates and deletes.
# Never changes acme, globex or the demo companies (Northwind's checklist is only read, before and after).
#   fresh      a new company: only "Company and first administrator" done; four steps in order; optional lines marked
#   access     company admin and auditor read it; agent and supervisor 403; another company's admin 404
#   ticks      lines tick themselves as the company gets a line, a number, people, a queue with agents, business
#              hours, a published knowledge article and AI agent and a call: complete, every step done
#   isolation  Northwind's checklist is the same before and after (another company's setup never counts)
#   page       the console serves /overview/getting-started
#   tests/phase6m_test.sh            all checks
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6m.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(fresh access ticks isolation page)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6m$(date +%s)"
DOM="zz-p6m.test"
PW="Rl$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-8m"

# Sign-ins are limited to 10 a minute per address: pace them (count kept in a file; logins run inside $(...)).
PACE="$WORK/pace"; echo "0 $(date +%s)" > "$PACE"
pace() {
  local n t0; read -r n t0 < "$PACE"
  if [ "$n" -ge 8 ]; then
    local wait=$(( 62 - ($(date +%s) - t0) )); [ $wait -gt 0 ] && { info "(waiting ${wait}s for the sign-in limit)" >&2; sleep $wait; }
    n=0; t0=$(date +%s)
  fi
  [ "$n" -eq 0 ] && t0=$(date +%s)
  echo "$((n + 1)) $t0" > "$PACE"
}
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
# Statuses of several GETs as one string: who path...
gets() { local who=$1 p out=""; shift; for p in "$@"; do out+="$(http "$who" GET "${p//:t/$T}") "; done; echo "${out% }"; }

cleanup() {
  q "DELETE FROM kb_documents WHERE tenant_id = '$T'; DELETE FROM kb_collections WHERE tenant_id = '$T';
     DELETE FROM ai_agents WHERE tenant_id = '$T'; DELETE FROM ai_agent_versions WHERE tenant_id = '$T';
     DELETE FROM cdrs WHERE tenant_id = '$T'; DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6m-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6m-${T:0:8}', 'Setup test', 'zz-p6m-${T:0:8}.test')" >/dev/null
for r in tenant_admin auditor agent supervisor; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "$r.$TAG@$DOM" --arg r "$r" --arg p "$PW" '{email: $e, display_name: ("Setup " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create $r ($c: $(jq -c '.errors // .detail' "$WORK/out"))"; exit 1; }
done
[ "$(login admin "tenant_admin.$TAG@$DOM" "$PW")" = 200 ] || { echo "admin sign-in failed"; exit 1; }
NW=$(q "SELECT id FROM tenants WHERE slug = 'northwind'")
NW_BEFORE=""
[ -n "$NW" ] && [ "$(http root GET "/tenants/$NW/getting-started")" = 200 ] && NW_BEFORE=$(jq -c '[.steps[].items[] | {key, done, detail}]' "$WORK/out")

gs() { http admin GET "/tenants/$T/getting-started"; }

check_fresh() {
  local s done keys steps opt
  s=$(gs); [ "$s" = 200 ] || { fail fresh "getting-started $s"; return; }
  steps=$(jq -c '[.steps[].key]' "$WORK/out")
  done=$(jq -c '[.steps[].items[] | select(.done) | .key]' "$WORK/out")
  opt=$(jq -c '[.steps[].items[] | select(.optional) | .key] | sort' "$WORK/out")
  keys=$(jq -r '"\(.required_done)/\(.required) complete=\(.complete)"' "$WORK/out")
  if [ "$steps" = '["install","connect","teach","live"]' ] && [ "$done" = '["company"]' ] && [ "$keys" = "1/10 complete=false" ] \
     && [ "$opt" = '["ai_models","alerts","channels","menu","systems","two_step"]' ]; then
    pass fresh "new company: 1 of 10 required lines done (the company), four steps in order, 6 optional lines"
  else fail fresh "steps $steps done $done $keys optional $opt"; fi
}

check_access() {
  local a b c d
  [ "$(login auditor "auditor.$TAG@$DOM" "$PW")" = 200 ] && [ "$(login agent "agent.$TAG@$DOM" "$PW")" = 200 ] && [ "$(login sup "supervisor.$TAG@$DOM" "$PW")" = 200 ] \
    || { fail access "sign-in failed"; return; }
  a=$(http auditor GET "/tenants/$T/getting-started"); b=$(http agent GET "/tenants/$T/getting-started"); c=$(http sup GET "/tenants/$T/getting-started")
  d=""; [ -n "$NW" ] && d=$(http admin GET "/tenants/$NW/getting-started")
  if [ "$a $b $c" = "200 403 403" ] && { [ -z "$NW" ] || [ "$d" = 403 ] || [ "$d" = 404 ]; }; then
    pass access "admin and auditor read it; agent 403, supervisor 403; another company's admin $d"
  else fail access "auditor $a agent $b supervisor $c other company $d"; fi
}

check_ticks() {
  local trunk queue coll s out
  q "INSERT INTO sip_trunks (tenant_id, name, host, username, caller_id_number) VALUES ('$T', 'Carrier', 'sip.zz-p6m.test', 'u', '+15550100000')" >/dev/null
  q "INSERT INTO did_numbers (tenant_id, e164, target_type, target_value) VALUES ('$T', '+1555$(date +%s | tail -c 8)', 'queue', '8000')" >/dev/null
  for ext in 1001 1002; do
    q "WITH s AS (INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b) VALUES ('$T', '$ext', 'zz-p6m-${T:0:8}.test', repeat('0', 32), repeat('0', 32)) RETURNING id),
          u AS (INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, last_login_at)
                SELECT '$T', 'a$ext.$TAG@$DOM', 'Agent $ext', '\$argon2id\$dummy', ARRAY['agent'], id, now() FROM s RETURNING id, sip_subscriber_id)
     INSERT INTO acd_agents (tenant_id, sip_subscriber_id, user_id, display_name) SELECT '$T', sip_subscriber_id, id, 'Agent $ext' FROM u" >/dev/null
  done
  queue=$(q "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$T', 'sales', 'Sales', '8000') RETURNING id")
  q "INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) SELECT '$T', '$queue', id, row_number() OVER () FROM acd_agents WHERE tenant_id = '$T'" >/dev/null
  q "INSERT INTO ivr_schedules (tenant_id, name, timezone, created_by, updated_by) VALUES ('$T', 'Business hours', 'UTC', 'p6m', 'p6m')" >/dev/null
  s=$(gs); out=$(jq -c '[.steps[] | {key, done}]' "$WORK/out")
  [ "$out" = '[{"key":"install","done":true},{"key":"connect","done":true},{"key":"teach","done":false},{"key":"live","done":false}]' ] \
    || { fail ticks "after lines, people, queue and hours: $out"; return; }
  coll=$(q "INSERT INTO kb_collections (tenant_id, name, is_default) VALUES ('$T', 'General', true) RETURNING id")
  q "INSERT INTO kb_documents (tenant_id, collection_id, title, source_kind, format, status, published_at) VALUES ('$T', '$coll', 'Returns', 'text', 'text', 'published', now())" >/dev/null
  q "BEGIN; INSERT INTO ai_agents (tenant_id, agent_id, name, status, published_version) VALUES ('$T', 'helper', 'Helper', 'published', 1);
     INSERT INTO ai_agent_versions (tenant_id, agent_id, version, definition) VALUES ('$T', 'helper', 1, '{}'); COMMIT" >/dev/null
  q "INSERT INTO cdrs (tenant_id, call_uuid, start_stamp, end_stamp, duration, billsec) VALUES ('$T', gen_random_uuid(), now(), now(), 5, 3)" >/dev/null
  s=$(gs)
  out=$(jq -r '"\(.required_done)/\(.required) complete=\(.complete) steps=\([.steps[] | select(.done)] | length) trunk=\(.steps[1].items[0].detail) agents=\(.steps[3].items[1].detail)"' "$WORK/out")
  case "$out" in
    "10/10 complete=true steps=4 trunk=1 line, 0 connected agents="[23]" of 3 agents have signed in") pass ticks "lines tick themselves: complete, 4 of 4 steps; $out" ;;
    *) fail ticks "$out" ;;
  esac
}

check_isolation() {
  [ -n "$NW" ] || { pass isolation "no Northwind on this stack (nothing to compare)"; return; }
  local after
  [ "$(http root GET "/tenants/$NW/getting-started")" = 200 ] || { fail isolation "Northwind read failed"; return; }
  after=$(jq -c '[.steps[].items[] | {key, done, detail}]' "$WORK/out")
  [ -n "$NW_BEFORE" ] && [ "$after" = "$NW_BEFORE" ] && pass isolation "Northwind's checklist unchanged ($(jq -r '[.[] | select(.done)] | length' <<<"$after") lines done)" \
    || fail isolation "Northwind changed"
}

check_page() {
  local s
  s=$(curl -s -m 30 -o "$WORK/page" -w '%{http_code}' -b "$WORK/admin.jar" http://127.0.0.1:8090/overview/getting-started)
  [ "$s" = 200 ] && grep -q '<div id="root"' "$WORK/page" && pass page "console serves /overview/getting-started" || fail page "HTTP $s"
}

for c in "${CHECKS[@]}"; do
  case $c in
    fresh) check_fresh ;; access) check_access ;; ticks) check_ticks ;; isolation) check_isolation ;; page) check_page ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6m SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
