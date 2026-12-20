#!/usr/bin/env bash
# ZenConnect Phase 2d: company permissions for AI actions (build plan P3-03, ADR 0023 section 8, migration 075).
# The real AI gateway with the shipped policy (verified caller; refunds over 100 need a supervisor) and company
# rules on top (calls carry the facts of an identified, OTP-verified caller, as the IVR sets them):
#   read      a supervisor reads the actions, their policy and the company rules (read-only: can_edit false)
#   validate  bad rules are refused with field errors; a supervisor cannot save; an unknown action is 404
#   save      a company admin saves rules for issue_refund: AI agents allowed up to 200, the copilot needs a
#             company admin's approval
#   enforce   the binding check applies them at once: AI agent 50 allow, 150 needs_approval (the policy's own
#             rule still applies), 250 deny (company limit), chat bot deny (not listed), copilot needs_approval
#   audit     ai.permissions.changed in the audit log with before and after, and on ZC_AI
#   report    report.csv lists the company rules and the "everyone else" default deny line
#   propagate a rule written straight to the database (as another gateway instance would see it) applies
#             within 60 s without any call to this instance
#   clear     saving no rules hands the action back to the shipped policy
# Tenant acme. Rules for acme are removed at the end. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WORK=$(mktemp -d /tmp/zen_p2d.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(read validate save enforce audit report propagate clear)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$2" -roles "$1" -aud ai-gateway; }
cleanup() {
  admin_sql "DELETE FROM ai_action_permissions WHERE tenant_id = '$TA'" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT
admin_sql "DELETE FROM ai_action_permissions WHERE tenant_id = '$TA'" >/dev/null

GW="http://127.0.0.1:8091/api/v1/tenants/$TA"
BASE="$GW/ai/permissions"
ADMIN=$(tok tenant_admin zc-test-admin); SUP=$(tok supervisor zc-test-sup)
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
st() { cut -d' ' -f1 <<<"$1"; }
bd() { cut -d' ' -f2- <<<"$1"; }
authz() {  # subject agent_id amount -> policy decision json (each call its own conversation: authz runs in a subshell)
  local N; N="$(date +%s%N)-$RANDOM"
  curl -s -X POST -H "Authorization: Bearer $(tok agent "$1")" -H 'Content-Type: application/json' \
    --data-binary "{\"conversation_id\":\"p2d-$$-$N\",\"tool_call\":{\"id\":\"p2d-$N\",\"name\":\"issue_refund\",\"arguments\":{\"amount\":$3}},\"context\":{\"caller_confirmed\":true,\"agent_id\":\"$2\",\"facts\":{\"identity\":{\"verified\":true,\"otp_verified\":true}}}}" \
    "$GW/ai/tool_authorizations" | jq -c '.policy | {decision, reasons}'
}
dec() { jq -r .decision <<<"$1"; }
S_AI=$(zc last-seq ZC_AI)
info "tenant acme=$TA"

check_read() {
  local r; r=$(api GET "$BASE" "$SUP")
  info "GET: $(st "$r") $(bd "$r" | jq -c '{tools: [.tools[].name], items: (.items | length), can_edit, applies_within_seconds}')"
  if [ "$(st "$r")" = 200 ] && bd "$r" | jq -e '(.tools | any(.name == "issue_refund" and (.rules | any(.effect == "approve")))) and .can_edit == false and .applies_within_seconds == 60' >/dev/null; then
    pass read "supervisor reads every action with its shipped policy, read-only"
  else fail read "$r"; fi
}

check_validate() {
  local r1 r2 r3 bad=()
  r1=$(api PUT "$BASE/issue_refund" "$ADMIN" '{"rules":[{"actor":"robots","effect":"maybe","max_amount":0}]}')
  r2=$(api PUT "$BASE/issue_refund" "$SUP" '{"rules":[]}')
  r3=$(api PUT "$BASE/no_such_tool" "$ADMIN" '{"rules":[]}')
  info "invalid: $(st "$r1") $(bd "$r1" | jq -c '[.errors[]?.field]'); supervisor: $(st "$r2"); unknown: $(st "$r3")"
  [ "$(st "$r1")" = 422 ] && bd "$r1" | jq -e '[.errors[].field] | index("rules[0].actor") and index("rules[0].effect") and index("rules[0].max_amount")' >/dev/null || bad+=("invalid: $r1")
  [ "$(st "$r2")" = 403 ] || bad+=("supervisor saved: $r2")
  [ "$(st "$r3")" = 404 ] || bad+=("unknown tool: $r3")
  if [ ${#bad[@]} -eq 0 ]; then pass validate "bad rules refused with field errors (422), supervisor cannot save (403), unknown action 404"
  else fail validate "${bad[*]}"; fi
}

check_save() {
  local r; r=$(api PUT "$BASE/issue_refund" "$ADMIN" '{"rules":[{"actor":"ai_agent","effect":"allow","max_amount":200,"note":"AI agents handle refunds up to 200"},{"actor":"copilot","effect":"approve","approver_roles":["tenant_admin"]}]}')
  info "save: $(st "$r") $(bd "$r" | jq -c '[.items[] | {actor, effect, max_amount, approver_roles}]')"
  if [ "$(st "$r")" = 200 ] && bd "$r" | jq -e '(.items | length) == 2' >/dev/null; then pass save "company admin saved two rules for issue_refund"
  else fail save "$r"; fi
}

check_enforce() {
  local a b c d e bad=()
  a=$(authz service:voice-agent noor 50); b=$(authz service:voice-agent noor 150); c=$(authz service:voice-agent noor 250)
  d=$(authz service:channels "" 10); e=$(authz service:conv-intel "" 10)
  info "AI agent 50: $a"; info "AI agent 150: $b"; info "AI agent 250: $c"; info "chat bot 10: $d"; info "copilot 10: $e"
  [ "$(dec "$a")" = allow ] || bad+=("AI agent 50: $a")
  [ "$(dec "$b")" = needs_approval ] || bad+=("AI agent 150: $b")
  [ "$(dec "$c")" = deny ] && jq -e '.reasons | any(test("limit of 200"))' <<<"$c" >/dev/null || bad+=("AI agent 250: $c")
  [ "$(dec "$d")" = deny ] && jq -e '.reasons | any(test("has not allowed"))' <<<"$d" >/dev/null || bad+=("chat bot: $d")
  [ "$(dec "$e")" = needs_approval ] || bad+=("copilot: $e")
  if [ ${#bad[@]} -eq 0 ]; then pass enforce "applied at once: AI agent 50 allow, 150 needs approval (policy), 250 deny (company limit), chat bot deny (not listed), copilot needs approval"
  else fail enforce "${bad[*]}"; fi
}

check_audit() {
  local a ev bad=()
  a=$(admin_sql "SELECT detail::text FROM audit_log WHERE tenant_id = '$TA' AND action = 'ai.permissions.changed' AND target = 'ai_tool/issue_refund' ORDER BY id DESC LIMIT 1")
  zc collect ZC_AI "$S_AI" > "$WORK/ai.jsonl"
  ev=$(jq -c 'select(.event.type == "zc.ai.permissions.changed") | .event.data | {tool, rules: (.rules | length)}' "$WORK/ai.jsonl" | head -1)
  info "audit: $a"; info "event: $ev"
  jq -e '.tool == "issue_refund" and (.after | length) == 2 and (.before | length) == 0' <<<"$a" >/dev/null || bad+=("audit: $a")
  jq -e '.tool == "issue_refund" and .rules == 2' <<<"${ev:-null}" >/dev/null || bad+=("no permissions.changed event")
  if [ ${#bad[@]} -eq 0 ]; then pass audit "change audited (ai.permissions.changed, before and after) and published on ZC_AI"
  else fail audit "${bad[*]}"; fi
}

check_report() {
  local csv; csv=$(curl -s -H "Authorization: Bearer $SUP" "$BASE/report.csv")
  info "report: $(grep -c . <<<"$csv") lines; $(grep issue_refund <<<"$csv" | tr '\n' '|' | head -c 400)"
  if head -1 <<<"$csv" | grep -q '^action,who,who_id,effect,max_amount,approver_roles,source' &&
     grep -q '^issue_refund,AI agents,ai_agent,allow,200,,company,' <<<"$csv" &&
     grep -q '^issue_refund,the copilot,copilot,approve,,tenant_admin,company' <<<"$csv" &&
     grep -q '^issue_refund,everyone else,,deny,,,company default (deny)' <<<"$csv"; then
    pass report "report.csv lists the company rules and the default deny for everyone else"
  else fail report "report did not match"; fi
}

check_propagate() {
  # As another gateway instance would see it: written to the database, not through this instance's API.
  admin_sql "INSERT INTO ai_action_permissions (tenant_id, tool, actor, effect) VALUES ('$TA', 'issue_refund', 'chat_bot', 'allow')" >/dev/null
  local t0=$SECONDS d waited
  while :; do
    d=$(authz service:channels "" 10)
    [ "$(dec "$d")" = allow ] && break
    [ $((SECONDS - t0)) -ge 75 ] && break
    sleep 3
  done
  waited=$((SECONDS - t0))
  info "chat bot after the direct write: $d after ${waited} s"
  if [ "$(dec "$d")" = allow ] && [ "$waited" -le 60 ]; then pass propagate "a rule written elsewhere applied in ${waited} s (limit 60)"
  else fail propagate "chat bot still $(dec "$d") after ${waited} s"; fi
}

check_clear() {
  local r d; r=$(api PUT "$BASE/issue_refund" "$ADMIN" '{"rules":[]}')
  d=$(authz service:conv-intel "" 10)
  info "clear: $(st "$r"); copilot 10 after clearing: $d"
  if [ "$(st "$r")" = 200 ] && [ "$(dec "$d")" = allow ] && [ "$(admin_sql "SELECT count(*) FROM ai_action_permissions WHERE tenant_id = '$TA'")" = 0 ]; then
    pass clear "no rules: issue_refund follows the shipped policy again"
  else fail clear "$r / $d"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo
echo "Phase 2d summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
