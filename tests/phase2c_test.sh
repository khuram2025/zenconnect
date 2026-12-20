#!/usr/bin/env bash
# ZenConnect Phase 2c: supervisor approvals for AI actions (build plan P3-04, ADR 0023 section 4, ADR 0011).
# The real AI gateway (mock model, the shipped policy: refunds over 100 need a supervisor) decides; the phone
# line and the supervisor are simulated inside the voice-agent container (tests/tools/va_approval_call.py).
#   approve   approval requested with the reason; after the supervisor approves, the binding check allows
#             with approvals [{role: supervisor}] and the refund runs; decision to result in under 10 s
#   refuse    the supervisor refuses: approval_decided approved=false, the refund never runs
#   expire    nobody answers in time (3 s in the test, 90 s in production): approval_expired, the refund never
#             runs, the caller is handed to a person (handoff reason policy, transferred to the support queue)
#   decisions ZC_AI: needs_approval first, then allow (required approve) for the approved call only
#   console   the console's approvals list reads live sessions through web-admin's proxy (GET voice/sessions)
#   tests/phase2c_test.sh        all checks
# Tenant acme (as phase1m). Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 in deploy/compose/.env. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WORK=$(mktemp -d /tmp/zen_p2c.XXXXXX)
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"' EXIT
set -a; . "$COMPOSE_DIR/.env"; set +a
PHONE=+97145552222

ALL=(approve refuse expire decisions console)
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
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }

S_AI=$(zc last-seq ZC_AI)
"${DC[@]}" exec -T voice-agent python - "$TA" "$PHONE" < "$TOOLS/va_approval_call.py" > "$WORK/conv.json" 2> "$WORK/conv.err"
RC=$?
info "conversations rc=$RC tenant acme=$TA"
for k in approve refuse expire; do
  jq -r --arg k "$k" '.[$k].steps[]? | "     \($k): " + .' "$WORK/conv.json" 2>/dev/null
done
[ $RC -eq 0 ] || sed 's/^/     err: /' "$WORK/conv.err" | tail -15
ev() { jq -c --arg k "$1" --arg t "$2" '[.[$k].events[] | select(.type == $t) | .data]' "$WORK/conv.json"; }
res() { jq -c --arg k "$1" '[.[$k].tool_results[] | select(.name == "issue_refund") | .content] | last' "$WORK/conv.json"; }

check_approve() {
  local req dec r ms bad=()
  req=$(ev approve approval_requested); dec=$(ev approve approval_decided); r=$(res approve)
  ms=$(jq -r '.approve.approval_to_result_ms // "null"' "$WORK/conv.json")
  info "requested: $req"; info "decided: $dec"; info "refund result: $r; approval to result ${ms} ms"
  jq -e '.[0].tool == "issue_refund" and (.[0].reasons | any(test("supervisor approval"))) and .[0].approver_roles == ["supervisor"]
         and (.[0].requested_at | length > 0) and .[0].timeout_s == 90' <<<"$req" >/dev/null || bad+=("request: $req")
  jq -e '.[0].approved == true and .[0].by == "p2c-supervisor" and .[0].role == "supervisor"' <<<"$dec" >/dev/null || bad+=("decision: $dec")
  jq -e '.ok == true and (.refund_id | startswith("RF-"))' <<<"$r" >/dev/null || bad+=("refund did not run: $r")
  [ "$ms" != null ] && [ "$ms" -lt 10000 ] || bad+=("approval to result ${ms} ms (limit 10000)")
  if [ ${#bad[@]} -eq 0 ]; then pass approve "refund over 100 waited for a supervisor (reason shown), ran after approval; ${ms} ms from approval to result"
  else fail approve "${bad[*]}"; fi
}

check_refuse() {
  local dec r called bad=()
  dec=$(ev refuse approval_decided); r=$(res refuse); called=$(ev refuse tool_called)
  info "decided: $dec; refund result: $r"
  jq -e '.[0].approved == false' <<<"$dec" >/dev/null || bad+=("decision: $dec")
  jq -e '.error == "not_approved"' <<<"$r" >/dev/null || bad+=("result: $r")
  [ "$called" = "[]" ] || bad+=("the refund ran: $called")
  if [ ${#bad[@]} -eq 0 ]; then pass refuse "refused by the supervisor: the refund did not run, the model got not_approved"
  else fail refuse "${bad[*]}"; fi
}

check_expire() {
  local exp called result transfers bad=()
  exp=$(ev expire approval_expired); called=$(ev expire tool_called)
  result=$(jq -c '.expire.result' "$WORK/conv.json"); transfers=$(jq -c '.expire.transfers' "$WORK/conv.json")
  info "expired: $exp; result: $result; transfers: $transfers"
  jq -e '.[0].tool == "issue_refund" and .[0].waited_ms >= 2500' <<<"$exp" >/dev/null || bad+=("expired: $exp")
  [ "$called" = "[]" ] || bad+=("the refund ran: $called")
  [ "$(ev expire approval_decided)" = "[]" ] || bad+=("a decision was published")
  jq -e '.outcome == "handoff" and .handoff_reason == "policy"' <<<"$result" >/dev/null || bad+=("result: $result")
  jq -e 'any(.type == "queue" and .value == "support")' <<<"$transfers" >/dev/null || bad+=("not transferred to the support queue: $transfers")
  if [ ${#bad[@]} -eq 0 ]; then pass expire "no answer in time: the refund did not run and the caller was handed to the support queue (reason policy)"
  else fail expire "${bad[*]}"; fi
}

check_decisions() {
  zc collect ZC_AI "$S_AI" > "$WORK/ai.jsonl"
  local c d bad=()
  c=$(jq -r '.approve.call_id' "$WORK/conv.json")
  d=$(jq -c --arg c "$c" 'select(.event.type == "zc.ai.tool_call.decided" and .event.data.conversation_id == $c)
       | .event.data | {tool, source, decision: .decision.decision, required: .decision.required_effect}' "$WORK/ai.jsonl" | jq -sc .)
  info "gateway decisions for the approved call: $d"
  jq -e 'any(.tool == "issue_refund" and .decision == "needs_approval") and
         any(.tool == "issue_refund" and .source == "authorization" and .decision == "allow" and .required == "approve")' <<<"$d" >/dev/null ||
    bad+=("not needs_approval then allow: $d")
  for k in refuse expire; do
    c=$(jq -r --arg k "$k" '.[$k].call_id' "$WORK/conv.json")
    jq -e --arg c "$c" 'select(.event.type == "zc.ai.tool_call.decided" and .event.data.conversation_id == $c
         and .event.data.decision.decision == "allow")' "$WORK/ai.jsonl" >/dev/null && bad+=("$k call got an allow")
  done
  if [ ${#bad[@]} -eq 0 ]; then pass decisions "ZC_AI: needs_approval, then allow (required approve) only for the approved call"
  else fail decisions "${bad[*]}"; fi
}

check_console() {
  # The console reads pending approvals from the voice agent's live sessions through web-admin's proxy.
  local out code body
  out=$(curl -sk -w '\n%{http_code}' -H "Authorization: Bearer $(tok supervisor voice-agent zc-test-sup)" \
        "http://127.0.0.1:8101/api/v1/tenants/$TA/voice/sessions")
  code=$(tail -1 <<<"$out"); body=$(sed '$d' <<<"$out")
  info "voice/sessions: $code $(head -c 200 <<<"$body")"
  if [ "$code" = 200 ] && jq -e '.items | type == "array"' <<<"$body" >/dev/null; then
    pass console "the voice agent lists live sessions with pending_approvals for supervisors (what the console's approvals card polls)"
  else fail console "voice/sessions answered $code"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo
echo "Phase 2c summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
