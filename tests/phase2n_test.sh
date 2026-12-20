#!/usr/bin/env bash
# ZenConnect Phase 2n: copilot actions (build plan P2-11, ADR 0023 section 9, migration 081). The agent runs a
# catalogue action from the agent desktop: conv-intel asks the real AI gateway for the binding check under the
# agent's permission and the copilot's, runs it in integrations on the built-in sandbox connector with the grant,
# records it and audits it with the agent's identity. A conversation is fed through conv-intel's API as the phone
# system would (no phone line is used). Offline: synthetic sandbox records; nothing leaves the stack.
#   propose     the customer names an order: the copilot proposes get_record for it, from the catalogue, within 2 s
#   read        the agent runs the proposal: succeeded, chip text with the order's status
#   confirm     update_case without "customer agreed" is refused and the case is unchanged; with it, it runs once
#               (integrations run id), the case changes, integrations' audit names the agent (on_behalf_of)
#   permission  a company row denying agents update_case refuses the copilot run for an agent, with the reason;
#               nothing runs (the copilot's own allow row does not help)
#   audit       every decision is one insight_copilot_actions row and one audit_log row with the agent as actor;
#               no arguments in the audit rows
#   isolation   another company gets 404; a service token cannot run an action (403); another agent gets 404
#   tests/phase2n_test.sh        all checks (in order; each builds on the one before)
# Tenant acme. Cleanup: the conversation, the sandbox connection, company permission rows for update_case, the
# case change (undone), a temporary agent link. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2n.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(propose read confirm permission audit isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud "${4:-conv-intel}"; }
call() {  # method url token [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$2" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
GW="http://127.0.0.1:8091/api/v1/tenants/$TA"

# The agent: an ACD agent with a web user, and the extension it answers on (linked for the test if none is).
LINKED=""
agent_row() { admin_sql "SELECT a.user_id, s.username FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
  WHERE a.tenant_id = '$TA' AND a.user_id IS NOT NULL ORDER BY s.username LIMIT 1" | tr '|' ' '; }
read -r AGENT_USER EXT <<<"$(agent_row)"
if [ -z "${EXT:-}" ]; then
  LINKED=$(admin_sql "UPDATE acd_agents SET user_id = (SELECT id FROM web_users WHERE tenant_id = '$TA' ORDER BY created_at LIMIT 1)
    WHERE id = (SELECT id FROM acd_agents WHERE tenant_id = '$TA' AND user_id IS NULL ORDER BY id LIMIT 1) RETURNING id")
  read -r AGENT_USER EXT <<<"$(agent_row)"
fi
[ -n "${EXT:-}" ] || { echo "no ACD agent on acme"; exit 1; }
AGENT=$(tok "$TA" agent "$AGENT_USER")
FEED=$(tok "$TA" tenant_admin service:pbx)
INT_ADMIN=$(tok "$TA" tenant_admin zc-test-admin integrations)
INT_SUP=$(tok "$TA" supervisor 00000000-0000-4000-8000-00000000002e integrations)
INT_READ=$(tok "$TA" agent service:voice-agent integrations)
GW_ADMIN=$(tok "$TA" tenant_admin zc-test-admin ai-gateway)
CALL="p2n-$(date +%s)-$RANDOM"
ACT="$CI/tenants/$TA/conversations/$CALL/actions"

CONN=""; CASE_RUN=""
cleanup() {
  [ -n "$CASE_RUN" ] && call POST "$INT/tools/runs/$CASE_RUN/undo" "$INT_SUP" '{}' >/dev/null
  call PUT "$GW/ai/permissions/update_case" "$GW_ADMIN" '{"rules":[]}' >/dev/null
  [ -n "$CONN" ] && call DELETE "$INT/connections/$CONN" "$INT_ADMIN" >/dev/null
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id = '$CALL'" >/dev/null
  [ -n "$LINKED" ] && admin_sql "UPDATE acd_agents SET user_id = NULL WHERE id = '$LINKED'" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT
CONN=$(call POST "$INT/connections" "$INT_ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p2n sandbox $$\",\"config\":{}}" | jq -r '.id // empty')
[ -n "$CONN" ] || { echo "sandbox connection not created: $(code) $(cat "$WORK/body")"; exit 1; }
call PUT "$GW/ai/permissions/update_case" "$GW_ADMIN" '{"rules":[]}' >/dev/null
info "tenant acme=$TA agent extension=$EXT${LINKED:+ (linked to a web user for the test)} sandbox $CONN call $CALL"
AUDIT0=$(admin_sql "SELECT coalesce(max(id), 0) FROM audit_log")
case_field() { call POST "$INT/tools/get_record/invoke" "$INT_READ" "{\"arguments\":{\"object\":\"case\",\"id\":\"$1\"}}" | jq -r ".result.record.fields.$2 // \"-\""; }

say() {  # i speaker text
  local body
  body=$(jq -nc --arg s "$2" --arg t "$3" --arg e "$EXT" --argjson i "$1" \
    '{speaker:$s, text:$t, lang:"en", start_ms:($i*3000), end_ms:($i*3000+2500)} +
     (if $i == 0 then {conversation:{channel:"voice", agent_extension:$e, queue_id:"support", direction:"inbound"}} else {} end)')
  call POST "$CI/tenants/$TA/conversations/$CALL/segments" "$FEED" "$body" >/dev/null
  [ "$(code)" = 201 ] || info "segment $1: $(code) $(cat "$WORK/body")"
}
run() { call POST "$ACT" "${2:-$AGENT}" "$1"; }

check_propose() {
  local t0 v p n=0
  ORDER=ORD-1001
  t0=$(date +%s%3N)
  say 0 customer "Hello, where is my order $ORDER please?"
  while :; do
    v=$(call GET "$ACT" "$AGENT")
    p=$(jq -c --arg o "$ORDER" '[.proposals[] | select(.action.tool == "get_record" and .action.arguments.id == $o)] | first // empty' <<<"$v")
    [ -n "$p" ] || [ $((n += 1)) -gt 40 ] && break
    sleep 0.05
  done
  local ms=$(( $(date +%s%3N) - t0 ))
  PROP=$(jq -r '.id // empty' <<<"$p")
  info "catalogue $(jq -c '[.catalogue[].name]' <<<"$v"); proposal ${p:0:160} after $ms ms"
  if [ "$(jq -r .available <<<"$v")" = true ] && jq -e '[.catalogue[].name] | index("get_record") and index("update_case")' <<<"$v" >/dev/null \
     && [ -n "$PROP" ] && [ "$ms" -le 2000 ]; then
    pass propose "the copilot proposed get_record for $ORDER from the catalogue ${ms} ms after the customer said it"
  else fail propose "available=$(jq -r .available <<<"$v") proposal=${p:-none} ${ms} ms"; fi
}

check_read() {
  local r
  r=$(run "{\"tool\":\"get_record\",\"arguments\":{\"object\":\"order\",\"id\":\"${ORDER:-ORD-1001}\"},\"suggestion_id\":\"${PROP:-}\"}")
  info "$(code) $(jq -c '{status, summary, reason, duration_ms, suggestion_id}' <<<"$r")"
  if [ "$(code)" = 200 ] && [ "$(jq -r .status <<<"$r")" = succeeded ] && jq -e '.summary | test("^Order ORD-1001: ")' <<<"$r" >/dev/null; then
    pass read "agent ran the proposal: $(jq -r .summary <<<"$r") in $(jq -r .duration_ms <<<"$r") ms"
  else fail read "$(code) $r"; fi
}

check_confirm() {
  local before r1 r2 after aud
  CASE=CS-7001
  before=$(case_field "$CASE" status)
  local args="{\"case_id\":\"$CASE\",\"status\":\"pending\",\"note\":\"p2n copilot note $$\"}"
  [ "$before" = pending ] && args="{\"case_id\":\"$CASE\",\"status\":\"open\",\"note\":\"p2n copilot note $$\"}"
  r1=$(run "{\"tool\":\"update_case\",\"arguments\":$args}")
  local mid; mid=$(case_field "$CASE" status)
  r2=$(run "{\"tool\":\"update_case\",\"arguments\":$args,\"customer_confirmed\":true}")
  CASE_RUN=$(jq -r '.run_id // empty' <<<"$r2")
  after=$(case_field "$CASE" status)
  aud=$(admin_sql "SELECT detail->>'on_behalf_of' FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND action = 'ai.action.executed'
    AND detail->>'tool' = 'update_case' AND detail->>'run_id' = '${CASE_RUN:-none}'")
  info "without agreement: $(jq -c '{status, reason}' <<<"$r1"), case status $before -> $mid"
  info "with agreement: $(jq -c '{status, summary, run_id}' <<<"$r2"), case status -> $after; integrations audit on_behalf_of=$aud"
  if [ "$(jq -r .status <<<"$r1")" = needs_confirmation ] && [ "$mid" = "$before" ] && [ "$(jq -r .status <<<"$r2")" = succeeded ] \
     && [ -n "$CASE_RUN" ] && [ "$after" != "$before" ] && [ "$aud" = "$AGENT_USER" ]; then
    pass confirm "update_case waited for the customer's agreement (case unchanged), then ran once (run $CASE_RUN); integrations' audit names the agent"
  else fail confirm "r1=$r1 r2=$r2 before=$before mid=$mid after=$after aud=$aud"; fi
}

check_permission() {
  local put r after
  put=$(call PUT "$GW/ai/permissions/update_case" "$GW_ADMIN" \
    '{"rules":[{"actor":"role:agent","effect":"deny","note":"p2n: agents may not change cases"},{"actor":"copilot","effect":"allow"}]}')
  local pc; pc=$(code)
  local before; before=$(case_field "${CASE:-CS-7001}" priority)
  r=$(run "{\"tool\":\"update_case\",\"arguments\":{\"case_id\":\"${CASE:-CS-7001}\",\"priority\":\"urgent\"},\"customer_confirmed\":true}")
  after=$(case_field "${CASE:-CS-7001}" priority)
  call PUT "$GW/ai/permissions/update_case" "$GW_ADMIN" '{"rules":[]}' >/dev/null
  info "rows saved $pc; run $(jq -c '{status, reason}' <<<"$r"); priority $before -> $after"
  if [ "$pc" = 200 ] && [ "$(jq -r .status <<<"$r")" = refused ] && jq -e '.reason | test("does not allow")' <<<"$r" >/dev/null && [ "$after" = "$before" ]; then
    pass permission "a company row denying agents refused the copilot run with the reason; the copilot's allow row did not override it; nothing changed"
  else fail permission "put=$pc r=$r priority $before -> $after"; fi
}

check_audit() {
  local rows aud bad=()
  rows=$(admin_sql "SELECT string_agg(c.status, ',' ORDER BY c.created_at) FROM insight_copilot_actions c JOIN insight_conversations v ON v.id = c.conversation_id
    WHERE v.tenant_id = '$TA' AND v.call_id = '$CALL'")
  aud=$(admin_sql "SELECT count(*) || ':' || count(*) FILTER (WHERE actor_user_id::text = '$AGENT_USER') || ':' || count(*) FILTER (WHERE detail::text LIKE '%p2n copilot note%')
    FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND action LIKE 'copilot.action.%' AND target = 'conversation/$CALL'")
  info "runs: $rows; audit rows total:agent:with arguments = $aud"
  [ "$rows" = "succeeded,needs_confirmation,succeeded,refused" ] || bad+=("runs $rows")
  [ "$aud" = "4:4:0" ] || bad+=("audit $aud")
  if [ ${#bad[@]} -eq 0 ]; then pass audit "4 decisions recorded and audited with the agent as actor; no arguments in the audit"
  else fail audit "${bad[*]}"; fi
}

check_isolation() {
  local g s o
  call GET "$CI/tenants/$TG/conversations/$CALL/actions" "$(tok "$TG" tenant_admin zc-test-admin)" >/dev/null; g=$(code)
  run '{"tool":"get_record","arguments":{"object":"order","id":"ORD-1001"}}' "$FEED" >/dev/null; s=$(code)
  run '{"tool":"get_record","arguments":{"object":"order","id":"ORD-1001"}}' "$(tok "$TA" agent 00000000-0000-4000-8000-00000000002f)" >/dev/null; o=$(code)
  info "other company $g, service token $s, another agent $o"
  if [ "$g" = 404 ] && [ "$s" = 403 ] && [ "$o" = 404 ]; then pass isolation "another company 404, service token 403, another agent 404"
  else fail isolation "$g $s $o"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2n summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
