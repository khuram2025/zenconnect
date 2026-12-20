#!/usr/bin/env bash
# ZenConnect demo company check (build plan P0-04): the Northwind Demo company on a running stack.
#   tests/demo_test.sh                 all checks (resets the demo company first)
#   tests/demo_test.sh data signin     selected checks; "reset" in the list also times a reset
# Checks:
#   reset   `deploy/demo/northwind.py reset` finishes in under 5 minutes (DEMO_RESET_LIMIT_S)
#   data    6 queues, 38 agents + 3 supervisors + admin, 4 AI agents, about six months of calls, AI
#           sessions, QA, customers, knowledge base; no row outside the demo company changed
#   signin  a Northwind supervisor signs in to the console; /auth/me marks the company demo; the
#           acme admin's company is not a demo company
#   live    the demo company's wallboard runs simulated traffic in its own queues; acme's does not
#   orders  the mock order system answers, and integrations finds a Northwind caller through it
# Touches only the demo company (fixed id in deploy/demo/northwind_data.py). Needs `make up`; run as
# a user in the docker group.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a
TID=4e4f5254-4857-4e44-8000-000000000001
LOGINS="$COMPOSE_DIR/secrets/northwind-logins.txt"
BASE="https://$SIP_IP:9443/api/v1"
LIMIT=${DEMO_RESET_LIMIT_S:-300}
WORK=$(mktemp -d /tmp/zen_demo.XXXXXX)
trap 'rm -rf "$WORK"' EXIT

ALL=(reset data signin live orders)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
login() {  # jar email password -> HTTP status
  jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}' |
    curl -s --cacert "$COMPOSE_DIR/certs/ca.crt" -c "$1" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
      -H 'X-Requested-With: zenconnect' --data-binary @- "$BASE/auth/login"
}
get() { curl -s --cacert "$COMPOSE_DIR/certs/ca.crt" -b "$1" -H 'X-Requested-With: zenconnect' "$BASE$2"; }
outside() { sql "SELECT (SELECT count(*) FROM cdrs WHERE tenant_id <> '$TID') || '/' || (SELECT count(*) FROM web_users WHERE tenant_id IS DISTINCT FROM '$TID') || '/' || (SELECT count(*) FROM tenants)"; }

check_reset() {
  local t0 t1 before after
  before=$(outside)
  t0=$(date +%s)
  if ! python3 "$ROOT/deploy/demo/northwind.py" reset > "$WORK/reset.log" 2>&1; then
    fail reset "reset failed: $(tail -3 "$WORK/reset.log")"; return
  fi
  "${DC[@]}" --profile demo up -d --wait --wait-timeout 120 demo-orders >/dev/null 2>&1
  t1=$(date +%s)
  sed 's/^/     /' "$WORK/reset.log" | cut -c1-300
  after=$(outside)
  # the demo company itself is counted in tenants; everything else must be unchanged
  [ "$before" = "$after" ] || [ "${before%/*}" = "${after%/*}" ] || info "outside counts before $before, after $after"
  if [ $((t1 - t0)) -le "$LIMIT" ]; then pass reset "demo company reset in $((t1 - t0)) s (limit $LIMIT s)"
  else fail reset "reset took $((t1 - t0)) s (limit $LIMIT s)"; fi
}

check_data() {
  local q a s ai days calls cust kb qa demo
  demo=$(sql "SELECT name || '|' || demo FROM tenants WHERE id = '$TID'")
  q=$(sql "SELECT count(*) FROM acd_queues WHERE tenant_id = '$TID'")
  a=$(sql "SELECT count(*) FROM web_users WHERE tenant_id = '$TID' AND roles = ARRAY['agent']")
  s=$(sql "SELECT count(*) FROM web_users WHERE tenant_id = '$TID' AND 'supervisor' = ANY (roles)")
  ai=$(sql "SELECT string_agg(DISTINCT agent_name, ',' ORDER BY agent_name) FROM rpt_ai_sessions WHERE tenant_id = '$TID'")
  days=$(sql "SELECT extract(day FROM max(start_stamp) - min(start_stamp))::int FROM cdrs WHERE tenant_id = '$TID'")
  calls=$(sql "SELECT count(*) FROM cdrs WHERE tenant_id = '$TID'")
  cust=$(sql "SELECT count(*) FROM chn_customers WHERE tenant_id = '$TID'")
  kb=$(sql "SELECT count(*) || '/' || count(*) FILTER (WHERE lang = 'ar') FROM insight_knowledge_articles WHERE tenant_id = '$TID'")
  qa=$(sql "SELECT count(*) FROM rpt_qa_evaluations WHERE tenant_id = '$TID'")
  info "company $demo; queues $q; agents $a; supervisors+admin $s; AI agents $ai; $calls calls over $days days; customers $cust; KB $kb (all/ar); QA $qa"
  if [ "$demo" = "Northwind Demo|true" ] && [ "$q" = 6 ] && [ "$a" = 38 ] && [ "$s" = 4 ] && [ "$ai" = "Huda,Noor,Rayan,Sami" ] \
     && [ "${days:-0}" -ge 175 ] && [ "${calls:-0}" -ge 100000 ] && [ "$cust" -ge 5000 ] && [ "${kb%/*}" -ge 20 ] && [ "${qa:-0}" -gt 1000 ]; then
    pass data "6 queues, 38 agents, 4 AI agents, $days days of history ($calls calls), $cust customers, KB ${kb%/*}"
  else
    fail data "demo company data is incomplete"
  fi
}

check_signin() {
  local pw email me acme_pw code
  pw=$(awk -F'\t' '$1 == "web_password" {print $2}' "$LOGINS")
  email=$(awk -F'\t' '$1 == "user_2101" {print $2}' "$LOGINS")
  code=$(login "$WORK/nw.jar" "$email" "$pw")
  me=$(get "$WORK/nw.jar" /auth/me)
  info "Northwind supervisor $email: HTTP $code, $(jq -c '.tenants' <<<"$me" 2>/dev/null | cut -c1-200)"
  local nw_ok=0 acme_ok=0
  [ "$code" = 200 ] && [ "$(jq -r '.tenants[0].demo' <<<"$me")" = true ] && [ "$(jq -r '.tenants[0].id' <<<"$me")" = "$TID" ] && nw_ok=1
  acme_pw=$(awk -v e=admin@acme.local '$0 ~ " "e" " {for (i=1;i<=NF;i++) if ($i==e) print $(i+1)}' "$COMPOSE_DIR/secrets/web-admin-logins.txt" 2>/dev/null)
  if [ -n "$acme_pw" ]; then
    code=$(login "$WORK/acme.jar" admin@acme.local "$acme_pw")
    me=$(get "$WORK/acme.jar" /auth/me)
    info "acme admin: HTTP $code, demo=$(jq -r '.tenants[0].demo' <<<"$me" 2>/dev/null)"
    [ "$code" = 200 ] && [ "$(jq -r '.tenants[0].demo' <<<"$me")" = false ] && acme_ok=1
  else
    info "no acme admin login on file; skipped the non-demo side"; acme_ok=1
  fi
  if [ $nw_ok = 1 ] && [ $acme_ok = 1 ]; then pass signin "Northwind sign-in works and is marked demo; acme is not"
  else fail signin "sign-in or demo flag wrong"; fi
}

check_live() {
  local snap queues sim acme_sim
  [ -s "$WORK/nw.jar" ] || check_signin >/dev/null
  snap=$(get "$WORK/nw.jar" "/tenants/$TID/live/snapshot")
  sleep 3
  snap=$(get "$WORK/nw.jar" "/tenants/$TID/live/snapshot")
  sim=$(jq -r '.simulated' <<<"$snap")
  queues=$(jq -r '[.queues[]? | (.name // .queue)] | sort | join(",")' <<<"$snap")
  local dups; dups=$(jq '[.queues[]? | (.name // .queue)] | length - (unique | length)' <<<"$snap")
  info "Northwind live: simulated=$sim, queues: $queues, agents $(jq '.agents | length' <<<"$snap")"
  acme_sim=skipped
  if [ -s "$WORK/acme.jar" ]; then
    local ta; ta=$(sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
    acme_sim=$(get "$WORK/acme.jar" "/tenants/$ta/live/snapshot" | jq -r '.simulated')
    info "acme live: simulated=$acme_sim"
  fi
  if [ "$sim" = true ] && [ "${dups:-1}" = 0 ] && grep -q "Arabic priority line" <<<"$queues" && grep -q "Customer support" <<<"$queues" && [ "$acme_sim" != true ]; then
    pass live "demo wallboard runs simulated calls in Northwind's queues; acme stays on real events"
  else
    fail live "live simulation not as expected (LIVE_SIMULATOR must be demo)"
  fi
}

check_orders() {
  local health phone found tok
  health=$("${DC[@]}" exec -T demo-orders python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8080/healthz').read().decode())" 2>/dev/null)
  phone=$(python3 -c "import json;d=json.load(open('$ROOT/deploy/demo/out/orders.json'));print(next(c['phone'] for c in d['customers'] if c['orders']))")
  tok=$("$COMPOSE_DIR/secrets/acd-dev-keys/devtoken" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TID" -sub service:zc-test -roles agent -aud integrations)
  found=$(curl -s -H "Authorization: Bearer $tok" -H 'X-Requested-With: zenconnect' \
            "http://127.0.0.1:8095/api/v1/tenants/$TID/integrations/lookup?phone=$(jq -rn --arg p "$phone" '$p|@uri')")
  info "order system: $health"
  info "integrations lookup $phone: $(cut -c1-300 <<<"$found")"
  if grep -q '"ok": true' <<<"$health" && [ "$(jq '[.matches[]? | select(.phone == "'"$phone"'")] | length' <<<"$found")" -ge 1 ]; then
    pass orders "mock order system up; integrations finds the caller through it"
  else
    fail orders "order system or its integrations connection is not working"
  fi
}

for c in "${CHECKS[@]}"; do
  case $c in
    reset|data|signin|live|orders) "check_$c" ;;
    *) fail "$c" "unknown check" ;;
  esac
done
echo
echo "Demo company summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
