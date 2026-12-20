#!/usr/bin/env bash
# ZenConnect Phase 2q: copilot actions that need a supervisor (build plan P2-11 with P3-04, ADR 0023 section 9,
# migration 082). The company requires a supervisor's approval when an agent changes a case. The agent runs
# update_case from the agent desktop: conv-intel files a request instead of refusing it; a supervisor approves
# (it runs for the agent on the real AI gateway and the sandbox connector) or refuses; a request nobody answers
# expires by itself. A conversation is fed through conv-intel's API as the phone system would (no phone line).
# Offline: synthetic sandbox records; nothing leaves the stack.
#   request   the agent's run waits for approval (with the time left); the case is unchanged; supervisors list it
#             with its fields, an agent cannot list or decide, a company admin is not an approver for this rule
#   approve   a supervisor approves: it runs once for the agent with the supervisor's approval (integrations' audit
#             names the agent), the case changes, the run says who approved; a second decision gets 409
#   refuse    a second request refused with a note: nothing runs, the agent's run says why
#   expire    a third request nobody answers expires by itself within the wait (COPILOT_APPROVAL_WAIT_S) + 15 s,
#             nothing runs; deciding it afterwards gets 409 (takes about two minutes)
#   audit     requested x3, approved, refused, expired audit rows with the right actors, no arguments; the request
#             rows keep no arguments once decided
#   isolation another company sees no request and cannot decide one (404)
#   tests/phase2q_test.sh                all checks (in order)
#   tests/phase2q_test.sh request approve refuse audit     without the two-minute expiry
# Tenant acme. Cleanup: the case change (undone), the company permission rows for update_case, the sandbox
# connection, the conversation (its requests go with it), a temporary agent link. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2q.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(request approve refuse expire audit isolation)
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
SUP_ID=00000000-0000-4000-8000-00000000003a
SUP=$(tok "$TA" supervisor "$SUP_ID")
APPR="$CI/tenants/$TA/copilot/approvals"
INT_READ=$(tok "$TA" agent service:voice-agent integrations)
GW_ADMIN=$(tok "$TA" tenant_admin zc-test-admin ai-gateway)
CALL="p2q-$(date +%s)-$RANDOM"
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
CONN=$(call POST "$INT/connections" "$INT_ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p2q sandbox $$\",\"config\":{}}" | jq -r '.id // empty')
[ -n "$CONN" ] || { echo "sandbox connection not created: $(code) $(cat "$WORK/body")"; exit 1; }
R=$(call PUT "$GW/ai/permissions/update_case" "$GW_ADMIN" \
  '{"rules":[{"actor":"role:agent","effect":"approve","approver_roles":["supervisor"],"note":"p2q: case changes by agents need a supervisor"}]}')
[ "$(code)" = 200 ] || { echo "permission row not saved: $(code) $R"; exit 1; }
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


CASE=CS-7001
NOTE="p2q copilot note $$"
ask() {  # status -> the agent's run (needs_approval, filed)
  run "{\"tool\":\"update_case\",\"arguments\":{\"case_id\":\"$CASE\",\"status\":\"$1\",\"note\":\"$NOTE\"},\"customer_confirmed\":true}"
}
target_status() { [ "$(case_field "$CASE" status)" = pending ] && echo open || echo pending; }
decide() { call POST "$APPR/$1/decision" "${3:-$SUP}" "$2"; }

check_request() {
  local before r mid l bad=()
  say 0 customer "Hello, please update my case $CASE, the problem is solved."
  before=$(case_field "$CASE" status); WANT=$(target_status)
  r=$(ask "$WANT")
  A1=$(jq -r '.approval.id // empty' <<<"$r")
  mid=$(case_field "$CASE" status)
  l=$(call GET "$APPR" "$SUP")
  info "run $(code) $(jq -c '{status, summary, reason, approval: (.approval | {id, status, expires_at, approver_roles})}' <<<"$r"); case $before -> $mid"
  [ "$(jq -r .status <<<"$r")" = needs_approval ] && [ -n "$A1" ] || bad+=("run not filed: $r")
  jq -e '.reason | test("Sent to a supervisor")' <<<"$r" >/dev/null || bad+=("reason")
  [ "$mid" = "$before" ] || bad+=("case changed before approval")
  jq -e --arg id "$A1" --arg ws "$WANT" '.items | any(.id == $id and .arguments.case_id == "CS-7001" and .arguments.status == $ws and .approver_roles == ["supervisor"])' <<<"$l" >/dev/null \
    || bad+=("supervisor list: ${l:0:200}")
  local left; left=$(jq -r --arg id "$A1" '.items[] | select(.id == $id) | .expires_at' <<<"$l")
  call GET "$APPR" "$AGENT" >/dev/null; local ag=$(code)
  decide "$A1" '{"approved":true}' "$(tok "$TA" tenant_admin 00000000-0000-4000-8000-00000000003b)" >/dev/null; local ad=$(code)
  info "supervisor list wait_s=$(jq -r .wait_s <<<"$l") expires_at=$left; agent lists: $ag; company admin decides: $ad"
  [ "$ag" = 403 ] || bad+=("agent listed: $ag")
  [ "$ad" = 403 ] || bad+=("company admin decided: $ad")
  if [ ${#bad[@]} -eq 0 ]; then pass request "the agent's update_case waits for a supervisor (case unchanged); supervisors see it with its fields; agents cannot list, a company admin cannot decide"
  else fail request "${bad[*]}"; fi
}

check_approve() {
  local t0 r ms after aud bad=()
  [ -n "${A1:-}" ] || { fail approve "no request (run request first)"; return; }
  t0=$(date +%s%3N)
  r=$(decide "$A1" '{"approved":true}')
  ms=$(( $(date +%s%3N) - t0 ))
  CASE_RUN=$(jq -r '.run.run_id // empty' <<<"$r")
  after=$(case_field "$CASE" status)
  aud=$(admin_sql "SELECT detail->>'on_behalf_of' FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND action = 'ai.action.executed'
    AND detail->>'tool' = 'update_case' AND detail->>'run_id' = '${CASE_RUN:-none}'")
  info "$(code) in $ms ms: $(jq -c '{approval: (.approval | {status, decided_role}), run: (.run | {status, summary, by, approved_by, run_id})}' <<<"$r"); case -> $after; integrations audit on_behalf_of=$aud"
  [ "$(jq -r .approval.status <<<"$r")" = approved ] && [ "$(jq -r .run.status <<<"$r")" = succeeded ] || bad+=("not run: $r")
  [ "$(jq -r .run.by <<<"$r")" = "$AGENT_USER" ] && [ "$(jq -r .run.approved_by <<<"$r")" = "$SUP_ID" ] || bad+=("run people")
  [ -n "$CASE_RUN" ] && [ "$after" = "$WANT" ] || bad+=("case $after, want $WANT")
  [ "$aud" = "$AGENT_USER" ] || bad+=("integrations audit on_behalf_of=$aud")
  decide "$A1" '{"approved":false}' >/dev/null; local again=$(code)
  [ "$again" = 409 ] || bad+=("second decision $again")
  if [ ${#bad[@]} -eq 0 ]; then pass approve "approved in $ms ms: ran once for the agent (run $CASE_RUN, case $WANT), the run names the approver, integrations' audit names the agent; a second decision 409"
  else fail approve "${bad[*]}"; fi
}

check_refuse() {
  local before r a run after bad=()
  before=$(case_field "$CASE" status)
  r=$(ask "$(target_status)"); a=$(jq -r '.approval.id // empty' <<<"$r")
  run=$(decide "$a" '{"approved":false,"note":"The customer is not verified yet"}')
  after=$(case_field "$CASE" status)
  info "$(code) $(jq -c '{approval: .approval.status, run: (.run | {status, reason})}' <<<"$run"); case $before -> $after"
  [ -n "$a" ] && [ "$(jq -r .approval.status <<<"$run")" = refused ] && [ "$(jq -r .run.status <<<"$run")" = refused ] || bad+=("$run")
  jq -e '.run.reason | test("A supervisor refused this") and test("not verified")' <<<"$run" >/dev/null || bad+=("reason")
  [ "$after" = "$before" ] || bad+=("case changed")
  if [ ${#bad[@]} -eq 0 ]; then pass refuse "refused with a note: nothing ran, the agent's run says a supervisor refused and why"
  else fail refuse "${bad[*]}"; fi
}

check_expire() {
  local before r a wait n=0 st after bad=()
  before=$(case_field "$CASE" status)
  r=$(ask "$(target_status)"); a=$(jq -r '.approval.id // empty' <<<"$r")
  wait=$(call GET "$APPR" "$SUP" | jq -r '.wait_s // 120')
  info "request $a filed; waiting up to $((wait + 15)) s for it to expire by itself (nobody lists it meanwhile)"
  while :; do
    st=$(admin_sql "SELECT status FROM insight_copilot_approvals WHERE id = '$a'")
    [ "$st" != pending ] || [ $((n += 5)) -gt $((wait + 15)) ] && break
    sleep 5
  done
  local runst; runst=$(admin_sql "SELECT c.status || ' / ' || c.reason FROM insight_copilot_approvals p JOIN insight_copilot_actions c ON c.id = p.copilot_action_id WHERE p.id = '$a'")
  decide "$a" '{"approved":true}' >/dev/null; local late=$(code)
  after=$(case_field "$CASE" status)
  info "status $st after about $n s; run: $runst; late approval $late; case $before -> $after"
  [ "$st" = expired ] || bad+=("status $st")
  [[ "$runst" == "refused / Nobody approved this in time"* ]] || bad+=("run $runst")
  [ "$late" = 409 ] || bad+=("late approval $late")
  [ "$after" = "$before" ] || bad+=("case changed")
  if [ ${#bad[@]} -eq 0 ]; then pass expire "unanswered for ${wait} s: expired by itself (about $n s), nothing ran, the agent's run says so, a late approval 409"
  else fail expire "${bad[*]}"; fi
}

check_audit() {
  local acts left bad=()
  acts=$(admin_sql "SELECT string_agg(action || '@' || CASE WHEN actor_user_id::text = '$AGENT_USER' THEN 'agent' WHEN actor_user_id::text = '$SUP_ID' THEN 'sup'
      WHEN actor_user_id IS NULL THEN 'system' ELSE 'other' END, ',' ORDER BY id)
    FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND action LIKE 'copilot.approval.%' AND target = 'conversation/$CALL'")
  local args; args=$(admin_sql "SELECT count(*) FROM audit_log WHERE id > $AUDIT0 AND tenant_id = '$TA' AND action LIKE 'copilot.%' AND detail::text LIKE '%$NOTE%'")
  left=$(admin_sql "SELECT count(*) FROM insight_copilot_approvals p JOIN insight_conversations v ON v.id = p.conversation_id
    WHERE v.tenant_id = '$TA' AND v.call_id = '$CALL' AND p.status <> 'pending' AND p.arguments IS NOT NULL")
  info "audit: $acts; rows with the arguments: $args; decided requests still holding arguments: $left"
  local want="copilot.approval.requested@agent,copilot.approval.approved@sup,copilot.approval.requested@agent,copilot.approval.refused@sup"
  [[ " ${CHECKS[*]} " == *" expire "* ]] && want="$want,copilot.approval.requested@agent,copilot.approval.expired@system"
  [ "$acts" = "$want" ] || bad+=("audit $acts")
  [ "$args" = 0 ] || bad+=("arguments in $args audit rows")
  [ "$left" = 0 ] || bad+=("$left decided requests keep arguments")
  if [ ${#bad[@]} -eq 0 ]; then pass audit "every request and decision audited with the right person (agent, supervisor, system for expiry); no arguments kept once decided"
  else fail audit "${bad[*]}"; fi
}

check_isolation() {
  local g d
  call GET "$CI/tenants/$TG/copilot/approvals" "$(tok "$TG" supervisor 00000000-0000-4000-8000-00000000003c)" > "$WORK/g.json"; g=$(code)
  r=$(ask "$(target_status)"); local a; a=$(jq -r '.approval.id // empty' <<<"$r")
  call POST "$CI/tenants/$TG/copilot/approvals/$a/decision" "$(tok "$TG" supervisor 00000000-0000-4000-8000-00000000003c)" '{"approved":true}' >/dev/null; d=$(code)
  local st; st=$(admin_sql "SELECT status FROM insight_copilot_approvals WHERE id = '$a'")
  info "globex lists $g ($(jq -c '[.items[]?.call_id]' "$WORK/g.json")), decides acme's request: $d; request still $st"
  decide "$a" '{"approved":false,"note":"p2q cleanup"}' >/dev/null
  if [ "$g" = 200 ] && ! grep -q "$CALL" "$WORK/g.json" && [ "$d" = 404 ] && [ "$st" = pending ]; then
    pass isolation "another company does not see the request and cannot decide it (404)"
  else fail isolation "list $g decide $d status $st"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2q summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
