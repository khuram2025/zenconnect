#!/usr/bin/env bash
# ZenConnect Phase 2w: AI usage, daily budgets and AI agent evaluations (build plan P2-19, P2-18, P2-02;
# migration 095, ADR 0033) on a running stack with the mock model (AI_GATEWAY_ENABLE_MOCK_PROVIDER=1).
# A synthetic company is created for the test and deleted at the end.
#   durable   three AI turns are stored per agent in ai_usage_daily; after an AI gateway restart the month,
#             today's spend per agent (with a seeded priced row) and the report still show them; CSV export
#   rules     budget rules: a supervisor cannot change budgets (403), a wrong budget is refused (422)
#   budget    an AI agent's used-up daily budget answers 429 daily_budget_exceeded with fallback human_queue,
#             another agent goes on; the stop is written to ai_budget_hits once
#   handover  the voice agent on that agent: a test call hands the caller to the agent's queue
#   company   a used-up company budget switches every AI feature off (off_by budget); removing the budgets
#             brings them back and the model answers again
#   evals     console: starter cases for a new agent run through the voice agent (task success, containment,
#             cost per conversation), the agent publishes with its evaluation; a version that breaks the
#             tool is refused (422 eval_regression) and the published version stays; the report lists it
#   isolation another company sees none of this company's usage
#   tests/phase2w_test.sh               all checks in order (each builds on the one before)
# Run as the stack's owner (docker access). Signs in as the platform admin from secrets/web-admin-logins.txt
# (read by this script only); gateway tokens come from secrets/acd-dev-keys/devtoken. Restarts the AI gateway
# once (durable). No call is placed and nothing is sent outside the appliance.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p2w.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
KEYS="$COMPOSE_DIR/secrets/acd-dev-keys"
WA=http://127.0.0.1:8090/api/v1
GWB=http://127.0.0.1:8091
VA=http://127.0.0.1:8101/api/v1

ALL=(durable rules budget handover company evals isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }

TID=$(python3 -c 'import uuid; print(uuid.uuid4())')
OTHER=$(python3 -c 'import uuid; print(uuid.uuid4())')
SLUG="zz-aiplat-${TID:0:8}"
JAR="$WORK/jar"
EVAL_AGENT=zz_eval

tok() { "$KEYS/devtoken" -keys "$KEYS" -tid "${3:-$TID}" -sub "$2" -roles "$1" -aud "${4:-ai-gateway}"; }
ADMIN=$(tok tenant_admin zc-test-admin); SUP=$(tok supervisor zc-test-sup)
gw() {  # method path token [json] -> body in $WORK/gw.json, prints the HTTP status
  curl -s -m 30 -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' -o "$WORK/gw.json" -w '%{http_code}' \
    ${4:+--data-binary "$4"} "$GWB/api/v1/tenants/${TENANT:-$TID}$2"
}
chat() {  # agent_id [conversation] -> HTTP status (body in $WORK/gw.json)
  gw POST /ai/chat "$ADMIN" "$(jq -nc --arg a "$1" --arg c "${2:-p2w-$RANDOM$RANDOM}" \
    '{conversation_id: $c, route: "voice-fast", messages: [{role: "user", content: "hello"}], context: {agent_id: $a}}')"
}
console() {  # method path [json] -> body in $WORK/out.json, prints the HTTP status
  curl -s -m 60 -X "$1" -b "$JAR" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out.json" -w '%{http_code}' ${3:+--data-binary "$3"} "$WA/tenants/$TID$2"
}
budgets() { gw PUT /ai/budgets "$ADMIN" "{\"budgets\": $1}"; }
wait_gateway() { local i; for ((i = 0; i < 60; i++)); do curl -sf "$GWB/healthz" >/dev/null && return 0; sleep 1; done; return 1; }

cleanup() {
  [ -n "${PUBLISHED:-}" ] && console POST "/ai-agents/$EVAL_AGENT/archive" '{}' >/dev/null 2>&1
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
INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$TID', '$SLUG', 'AI platform test', '$SLUG.test');
INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$TID', 'zz_support', 'AI platform test queue', '8001');
SQL
info "synthetic company $TID ($SLUG)"

check_durable() {
  local codes=() i rows c u r csv bad=()
  for i in 1 2; do codes+=("$(chat zz_one)"); done
  codes+=("$(chat zz_two)")
  for ((i = 0; i < 20; i++)); do
    rows=$(sql -c "SELECT coalesce(sum(requests), 0) || '/' || coalesce(sum(requests) FILTER (WHERE agent_id = 'zz_one'), 0) FROM ai_usage_daily WHERE tenant_id = '$TID'" </dev/null)
    [ "$rows" = 3/2 ] && break; sleep 0.5
  done
  info "chat answers ${codes[*]}; stored requests total/zz_one: $rows"
  [ "${codes[*]}" = "200 200 200" ] || bad+=("chat ${codes[*]}")
  [ "$rows" = 3/2 ] || bad+=("stored $rows")
  # A priced turn as a provider would bill it (the mock model is free), so spend survives the restart too.
  sql -c "INSERT INTO ai_usage_daily (tenant_id, day, agent_id, feature, route, provider, model, requests, input_tokens, output_tokens, cost_usd)
          VALUES ('$TID', (now() AT TIME ZONE 'UTC')::date, 'zz_one', 'voice_agent', 'p2w-seed', 'p2w', 'seed', 1, 1000, 100, 5)" </dev/null >/dev/null
  "${DC[@]}" restart ai-gateway >/dev/null 2>&1
  wait_gateway || bad+=("gateway did not come back")
  c=$(gw GET /ai/usage "$SUP"); u=$(cat "$WORK/gw.json")
  info "after restart: $c $(jq -c '{requests, cost_usd, durable, today: (.today | {cost_usd, by_agent})}' <<<"$u" 2>/dev/null)"
  jq -e '.requests == 4 and .durable == true and .today.by_agent.zz_one == 5 and .cost_usd == 5' <<<"$u" >/dev/null || bad+=("usage after restart: $u")
  c=$(gw GET "/ai/usage/report?group=agent" "$SUP"); r=$(cat "$WORK/gw.json")
  info "report by agent: $(jq -c '[.items[] | {agent_id, requests, cost_usd}]' <<<"$r" 2>/dev/null)"
  jq -e '[.items[] | select(.agent_id == "zz_one")][0].requests == 3 and .total.requests == 4' <<<"$r" >/dev/null || bad+=("report: $r")
  csv=$(curl -s -H "Authorization: Bearer $SUP" "$GWB/api/v1/tenants/$TID/ai/usage/report?group=detail&format=csv")
  head -1 <<<"$csv" | grep -q '^day,agent_id,feature,route,provider,model,requests' || bad+=("csv header")
  grep -q ',zz_one,voice_agent,p2w-seed,p2w,seed,1,0,1000,100,5.000000$' <<<"$csv" || bad+=("csv row: $csv")
  if [ ${#bad[@]} -eq 0 ]; then pass durable "usage per agent stored, kept across a gateway restart, report and CSV match"
  else fail durable "${bad[*]}"; fi
}

check_rules() {
  local s v
  s=$(gw PUT /ai/budgets "$SUP" '{"budgets": []}')
  v=$(budgets '[{"scope": "agent", "scope_id": "", "daily_usd": 1}, {"scope": "company", "daily_usd": -1}]')
  info "supervisor PUT -> $s; wrong budgets -> $v $(jq -c '[.errors[]?.field // .errors[]?]' "$WORK/gw.json" 2>/dev/null)"
  if [ "$s" = 403 ] && [ "$v" = 422 ]; then pass rules "only company admins set budgets; wrong ones refused"
  else fail rules "supervisor=$s invalid=$v"; fi
}

check_budget() {
  local p one two hits bad=()
  p=$(budgets '[{"scope": "agent", "scope_id": "zz_one", "daily_usd": 1, "action": "stop"}]')
  one=$(chat zz_one); cp "$WORK/gw.json" "$WORK/one.json"
  two=$(chat zz_two)
  info "budget saved $p; zz_one -> $one $(jq -c '{code, fallback, budget: (.budget // null), resets_at}' "$WORK/one.json"); zz_two -> $two"
  [ "$p" = 200 ] || bad+=("save $p")
  { [ "$one" = 429 ] && jq -e '.code == "daily_budget_exceeded" and .fallback.action == "human_queue"' "$WORK/one.json" >/dev/null; } || bad+=("zz_one not stopped")
  [ "$two" = 200 ] || bad+=("zz_two $two")
  chat zz_one >/dev/null
  hits=$(sql -c "SELECT kind || ':' || count(*) FROM ai_budget_hits WHERE tenant_id = '$TID' AND scope = 'agent' AND scope_id = 'zz_one' GROUP BY kind" </dev/null | tr '\n' ' ')
  info "budget hits: $hits"
  grep -q 'stopped:1' <<<"$hits" || bad+=("hits $hits")
  if [ ${#bad[@]} -eq 0 ]; then pass budget "a used-up agent budget sends its turns to people (429 human_queue); other agents go on"
  else fail budget "${bad[*]}"; fi
}

check_handover() {
  local vt def r cid b
  vt=$(tok supervisor zc-test-sup "$TID" voice-agent)
  def='{"name":"P2W budget agent","profile":"appliance","instructions":"Help callers.","languages":["en"],"default_language":"en",
        "greeting":{"en":"Hello from the budget test."},"handoff":{"queue":"zz_support"}}'
  r=$(curl -s -m 60 -X POST -H "Authorization: Bearer $vt" -H 'Content-Type: application/json' \
    --data-binary "{\"agent_id\":\"zz_one\",\"version\":\"p2w\",\"definition\":$def}" "$VA/tenants/$TID/voice/test-calls")
  cid=$(jq -r '.test_call_id // empty' <<<"$r")
  b=$(curl -s -m 60 -X POST -H "Authorization: Bearer $vt" -H 'Content-Type: application/json' --data-binary '{"text":"I need help with my order"}' \
    "$VA/tenants/$TID/voice/test-calls/$cid/say")
  info "test call $cid: $(jq -c '{state, result, last: ([.transcript[] | select(.role == "agent") | .text] | last)}' <<<"$b" 2>/dev/null)"
  curl -s -m 30 -X POST -H "Authorization: Bearer $vt" -H 'Content-Type: application/json' -d '{}' "$VA/tenants/$TID/voice/test-calls/$cid/end" >/dev/null
  if [ -n "$cid" ] && jq -e '(.result.outcome == "handoff") or (.state == "handoff") or (.result.handoff_reason != null)' <<<"$b" >/dev/null; then
    pass handover "the voice agent hands the caller to a person when the agent's budget is used up"
  else fail handover "start=$r say=$b"; fi
}

check_company() {
  local p f two back again bad=()
  p=$(budgets '[{"scope": "company", "daily_usd": 2, "action": "stop"}]')
  gw GET /ai/features "$SUP" >/dev/null; f=$(cat "$WORK/gw.json")
  two=$(chat zz_two)
  info "company budget $p; features: $(jq -c '{budget_stopped: (.budget_stopped | {daily_usd, spent_usd}), off: [.features[] | select(.off_by == "budget") | .id]}' <<<"$f" 2>/dev/null); zz_two -> $two"
  [ "$p" = 200 ] || bad+=("save $p")
  jq -e '.budget_stopped.stopped == true and ([.features[] | select(.id == "voice_agent")][0] | .enabled == false and .off_by == "budget")' <<<"$f" >/dev/null || bad+=("features $f")
  [ "$two" = 429 ] || bad+=("zz_two $two")
  back=$(budgets '[]')
  gw GET /ai/features "$SUP" >/dev/null; f=$(cat "$WORK/gw.json")
  again=$(chat zz_one)
  info "budgets removed $back; budget stop shown: $(jq -c '.budget_stopped // "none"' <<<"$f"); zz_one -> $again"
  jq -e '.budget_stopped == null and ([.features[] | select(.off_by == "budget")] | length == 0)' <<<"$f" >/dev/null || bad+=("features after $f")
  [ "$again" = 200 ] || bad+=("zz_one after $again")
  if [ ${#bad[@]} -eq 0 ]; then pass company "a used-up company budget turns the AI off until the budgets change"
  else fail company "${bad[*]}"; fi
}

definition() {  # tool name
  jq -nc --arg t "$1" '{name: "P2W evaluation agent", profile: "appliance", instructions: "Help callers with their orders.",
    languages: ["en"], default_language: "en", greeting: {en: "Hello from the evaluation test."},
    tools: [{name: $t, description: "Look up an order", parameters: {type: "object", properties: {order_id: {type: "string"}}},
             executor: {type: "mock", result: {status: "shipped"}}}],
    handoff: {queue: "zz_support"}, outcomes: {resolved: {type: "hangup"}}}'
}
wait_runs() {  # until no run of the agent is queued or running (max 180 s); leaves the list in $WORK/out.json
  local i; for ((i = 0; i < 180; i++)); do
    console GET "/ai-agents/$EVAL_AGENT/eval-runs" >/dev/null
    jq -e '[.items[] | select(.status == "queued" or .status == "running")] | length == 0' "$WORK/out.json" >/dev/null && return 0
    sleep 1
  done; return 1
}

check_evals() {
  local c s r p v2 b rep bad=()
  c=$(console POST /ai-agents "$(jq -nc --arg a "$EVAL_AGENT" --argjson d "$(definition lookup_order)" '{agent_id: $a, definition: $d}')")
  s=$(console POST "/ai-agents/$EVAL_AGENT/eval-cases/starter" '{}'); info "agent $c; starter cases $s: $(jq -c '[.items[] | .name]' "$WORK/out.json")"
  [ "$s" = 201 ] || bad+=("starter $s")
  wait_runs || bad+=("first run did not finish")
  r=$(jq -c '.items[0] | {version, trigger, status, cases_total, cases_passed, task_success_pct, containment_pct, cost_per_conversation_usd, error}' "$WORK/out.json")
  info "first run: $r"
  jq -e '.status == "done" and .cases_total >= 2 and .task_success_pct == 100 and (.containment_pct | type == "number") and (.cost_per_conversation_usd | type == "number")' <<<"$r" >/dev/null || bad+=("run $r")
  p=$(console POST "/ai-agents/$EVAL_AGENT/publish" '{}')
  info "publish -> $p $(jq -c '.evaluation // .code' "$WORK/out.json")"
  if [ "$p" = 200 ] && jq -e '.evaluation.task_success_pct == 100' "$WORK/out.json" >/dev/null; then PUBLISHED=1; else bad+=("publish $p"); fi
  # Version 2 renames the tool: the starter case that asks for lookup_order fails, task success drops.
  v2=$(console PUT "/ai-agents/$EVAL_AGENT/draft" "$(jq -nc --argjson d "$(definition find_parcel)" '{definition: $d}')")
  wait_runs || bad+=("change run did not finish")
  r=$(jq -c '[.items[] | select(.version == 2 and .trigger == "change")][0] | {status, task_success_pct, baseline_version, baseline_success_pct, regression}' "$WORK/out.json")
  b=$(console POST "/ai-agents/$EVAL_AGENT/publish" '{}')
  info "draft 2 $v2; its run $r; publish -> $b $(jq -r '.code + ": " + .detail' "$WORK/out.json")"
  jq -e '.status == "done" and .regression == true and .baseline_version == 1' <<<"$r" >/dev/null || bad+=("v2 run $r")
  [ "$b" = 422 ] && [ "$(jq -r .code "$WORK/out.json")" = eval_regression ] || bad+=("v2 publish $b")
  console GET "/ai-agents/$EVAL_AGENT" >/dev/null
  [ "$(jq -r .published_version "$WORK/out.json")" = 1 ] || bad+=("published moved")
  console GET "/ai-evals/report" >/dev/null 2>&1; rep=$(cat "$WORK/out.json")
  info "report: $(jq -c . <<<"$rep" | cut -c1-300)"
  grep -q "$EVAL_AGENT" <<<"$rep" || bad+=("report")
  if [ ${#bad[@]} -eq 0 ]; then pass evals "cases run on the voice agent; a version that does worse than the live one cannot be published"
  else fail evals "${bad[*]}"; fi
}

check_isolation() {
  local c; c=$(TENANT=$OTHER gw GET "/ai/usage/report?group=agent" "$(tok supervisor zc-test-other "$OTHER")")
  info "another company's report: $c $(jq -c '{items: (.items | length), total: .total.requests}' "$WORK/gw.json")"
  if [ "$c" = 200 ] && jq -e '(.items | length) == 0' "$WORK/gw.json" >/dev/null; then pass isolation "another company sees none of this usage"
  else fail isolation "$c $(cat "$WORK/gw.json")"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2w summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
