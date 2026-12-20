#!/usr/bin/env bash
# ZenConnect Phase 2a: AI agent registry (build plan P2-01, migration 071, ADR 0026) on a running stack.
# A synthetic company gets an AI agent through the console API; the voice agent must follow every change
# without a restart (it watches the NATS bucket zc_ai_agents that web-admin writes).
#   draft     a new agent is a draft: the console lists it, the voice agent does not
#   rule      publishing without a handover queue is refused (422 handover_queue_required)
#   publish   version 1 published: the voice agent lists it (source registry, version 1) within 10 s
#   edit      an edit starts draft 2 and the voice agent stays on 1; publishing 2 reaches it within 10 s
#   rollback  publishing version 1 again brings it back within 10 s
#   restart   the voice agent restarts and loads the published version from the bucket
#   archive   archiving removes the agent from the voice agent within 10 s
#   tests/phase2a_test.sh        all checks (in order; each builds on the one before)
# Run as the stack's owner (docker access). Signs in as the platform admin from secrets/web-admin-logins.txt
# (read by this script only). The synthetic company is deleted at the end. No call is placed.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p2a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
KEYS="$COMPOSE_DIR/secrets/acd-dev-keys"
WA=http://127.0.0.1:8090/api/v1
VA=http://127.0.0.1:8101/api/v1

ALL=(draft rule publish edit rollback restart archive)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }

TID=$(python3 -c 'import uuid; print(uuid.uuid4())')
SLUG="zz-agents-${TID:0:8}"
AID=zz_registry
JAR="$WORK/jar"

console() {  # method path [json] -> body in $WORK/out.json, prints the HTTP status
  curl -s -X "$1" -b "$JAR" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out.json" -w '%{http_code}' ${3:+--data-binary "$3"} "$WA/tenants/$TID$2"
}
voice() {  # the voice agent's view of this company's agent: "<source>:<version>:<name>" or "none"
  local tok; tok=$("$KEYS/devtoken" -keys "$KEYS" -tid "$TID" -sub service:zc-test -roles supervisor -aud voice-agent)
  curl -s -H "Authorization: Bearer $tok" "$VA/tenants/$TID/voice/agents" |
    jq -r --arg a "$AID" '[.items[] | select(.id == $a) | "\(.source):\(.version):\(.name)"] | first // "none"'
}
wait_voice() {  # want [seconds]
  local i; for ((i = 0; i < ${2:-10} * 2; i++)); do [ "$(voice)" = "$1" ] && return 0; sleep 0.5; done; return 1
}
definition() {  # name [queue]
  jq -nc --arg n "$1" --arg q "${2:-}" '{name: $n, profile: "appliance", instructions: "Synthetic registry test agent.",
    languages: ["en", "ar"], default_language: "en", greeting: {en: "Hello from the registry test."},
    tools: [{name: "lookup_order", description: "Look up an order", parameters: {type: "object", properties: {order_id: {type: "string"}}},
             executor: {type: "mock", result: {status: "shipped"}}}],
    outcomes: {resolved: {type: "hangup"}}} + (if $q == "" then {} else {handoff: {queue: $q}} end)'
}

cleanup() {
  [ "$(voice 2>/dev/null)" != none ] && console POST "/ai-agents/$AID/archive" '{}' >/dev/null 2>&1
  sql -c "DELETE FROM tenants WHERE id = '$TID'" >/dev/null </dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
code=$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}' |
  curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' --data-binary @- "$WA/auth/login")
unset pw
[ "$code" = 200 ] || { echo "platform admin sign-in failed ($code)"; exit 1; }
sql >/dev/null <<SQL || { echo "setup failed"; exit 1; }
INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$TID', '$SLUG', 'registry test', '$SLUG.test');
INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$TID', 'zz_support', 'Registry test queue', '8001');
SQL

check_draft() {
  local c n; c=$(console POST /ai-agents "$(jq -nc --arg a "$AID" --argjson d "$(definition 'Registry One')" '{agent_id: $a, definition: $d, note: "v1"}')")
  n=$(console GET /ai-agents >/dev/null; jq -r '[.items[] | select(.agent_id == "'$AID'") | .status] | first' "$WORK/out.json")
  sleep 2
  info "create -> $c; console status $n; voice agent $(voice)"
  if [ "$c" = 201 ] && [ "$n" = draft ] && [ "$(voice)" = none ]; then pass draft "draft saved in the console and not on calls"
  else fail draft "create=$c status=$n voice=$(voice)"; fi
}

check_rule() {
  local c; c=$(console POST "/ai-agents/$AID/publish" '{}')
  info "publish without a queue -> $c $(jq -r .code "$WORK/out.json")"
  if [ "$c" = 422 ] && [ "$(jq -r .code "$WORK/out.json")" = handover_queue_required ] && [ "$(voice)" = none ]; then
    pass rule "no handover queue, no publish"
  else fail rule "publish=$c"; fi
}

check_publish() {
  console PUT "/ai-agents/$AID/draft" "$(jq -nc --argjson d "$(definition 'Registry One' zz_support)" '{definition: $d}')" >/dev/null
  local t0 c; t0=$(date +%s%N); c=$(console POST "/ai-agents/$AID/publish" '{}')
  if [ "$c" = 200 ] && wait_voice "registry:1:Registry One"; then
    pass publish "version 1 on the voice agent $(( ($(date +%s%N) - t0) / 1000000 )) ms after publishing (synced $(jq -r .synced "$WORK/out.json"))"
  else fail publish "publish=$c voice=$(voice)"; fi
}

check_edit() {
  local c v; c=$(console PUT "/ai-agents/$AID/draft" "$(jq -nc --argjson d "$(definition 'Registry Two' zz_support)" '{definition: $d, note: "v2"}')")
  v=$(jq -r .draft_version "$WORK/out.json"); sleep 2
  local still; still=$(voice)
  info "draft $v saved ($c); voice agent meanwhile: $still"
  local t0; t0=$(date +%s%N); console POST "/ai-agents/$AID/publish" '{}' >/dev/null
  if [ "$v" = 2 ] && [ "$still" = "registry:1:Registry One" ] && wait_voice "registry:2:Registry Two"; then
    pass edit "draft 2 kept off calls until published; then live in $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  else fail edit "draft=$v still=$still voice=$(voice)"; fi
}

check_rollback() {
  local c t0; t0=$(date +%s%N); c=$(console POST "/ai-agents/$AID/publish" '{"version": 1}')
  if [ "$c" = 200 ] && wait_voice "registry:1:Registry One"; then
    pass rollback "rolled back to version 1 in $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  else fail rollback "publish v1=$c voice=$(voice)"; fi
}

check_restart() {
  "${DC[@]}" restart voice-agent >/dev/null 2>&1
  if wait_voice "registry:1:Registry One" 60; then pass restart "voice agent restarted and loaded version 1 from the bucket"
  else fail restart "after restart: $(voice)"; fi
}

check_archive() {
  local c t0; t0=$(date +%s%N); c=$(console POST "/ai-agents/$AID/archive" '{}')
  if [ "$c" = 200 ] && wait_voice none; then pass archive "archived agent left the voice agent in $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  else fail archive "archive=$c voice=$(voice)"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2a summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
