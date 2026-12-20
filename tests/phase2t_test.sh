#!/usr/bin/env bash
# ZenConnect Phase 2t: AI-handled conversations scored (build plan P2-13 follow-up, migration 100, ADR 0011 s4).
# Two calls with the AI voice agent "support" (real voice runtime code, AI gateway with the mock model and the shipped
# policy, real integrations; the phone line is simulated inside the voice-agent container) publish their voice.*
# events to the real bus. conv-intel must build a conversation per session and score it with the AI agents'
# scorecard:
#   resolved  the AI resolves the call itself (tests/tools/va_scored_call.py): conversation "ai:<session>" with the
#             AI agent, every sentence, the session's facts; one evaluation on "AI agent conversation" within the
#             10-minute target, contained = yes, ended well = yes, disclosure as the session reported it
#   handover  the caller asks for a person (tests/tools/va_handover_call.py): outcome handoff (caller_request),
#             contained = n/a (the caller asked), the handover carried its reason, a tool call counted
#   report    quality/ai-agents has the agent's row with both conversations (one resolved, one handed over);
#             coverage counts AI-handled conversations; evaluations filter by handled_by; people's agent scores
#             have no AI rows; coaching sources and wrap-ups leave AI-only conversations out
#   access    an agent cannot read AI agents' scores (403); another company sees neither conversation
#   tests/phase2t_test.sh        all checks (report and access need resolved and handover)
# Tenant acme (globex for isolation). Synthetic conversations stay as acme history; the handover call's live view
# entry is ended (call.ended) at the end. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2t.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
PHONE=+97145552277

ALL=(resolved handover report access)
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
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud conv-intel; }
api() {  # tid roles sub path -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -H "Authorization: Bearer $(tok "$1" "$2" "$3")" "$CI/tenants/$1$4" > "$WORK/code" </dev/null
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
uri() { jq -rn --arg v "$1" '$v|@uri'; }
T0=$(date -u -d '2 minutes ago' +%FT%TZ)
win() { echo "from=$(uri "$T0")&to=$(uri "$(date -u -d '+2 minutes' +%FT%TZ)")"; }

HCALL=""
cleanup() {
  if [ -n "$HCALL" ]; then
    zc publish "zc.$TA.call.ended" "{\"call_id\":\"$HCALL\",\"ended_at\":\"$(date -u +%FT%T.%3NZ)\",\"hangup_cause\":\"NORMAL_CLEARING\",\"duration_sec\":0,\"billsec\":0}" >/dev/null 2>&1
  fi
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

conv_of() {  # session id -> conversation JSON (waits for its evaluation, at most 90 s)
  local i out
  for i in $(seq 1 90); do
    out=$(api "$TA" supervisor p2t-sup "/conversations/$(uri "ai:$1")")
    if [ "$(code)" = 200 ] && jq -e '(.evaluations // []) | length >= 1' <<<"$out" >/dev/null 2>&1; then
      echo "$out"; return 0
    fi
    sleep 1
  done
  echo "$out"; return 1
}
eval_of() { api "$TA" supervisor p2t-sup "/evaluations/$1"; }
answer() { jq -r --arg c "$2" '.answers[] | select(.criterion_id == $c) | .value' <<<"$1"; }

RSESS=""; HSESS=""
check_resolved() {
  local bad=() conv ev id ended n lag disclosed
  "${DC[@]}" exec -T voice-agent python - "$TA" "$PHONE" < "$TOOLS/va_scored_call.py" > "$WORK/r.json" 2> "$WORK/r.err"
  info "call rc=$?: $(jq -c '{session_id, result, utterances, steps}' "$WORK/r.json" 2>/dev/null | head -c 400)"
  RSESS=$(jq -r '.session_id // empty' "$WORK/r.json")
  [ -n "$RSESS" ] || { fail resolved "the call did not run: $(tail -5 "$WORK/r.err")"; return; }
  ended=$(jq -c '.ended' "$WORK/r.json"); n=$(jq -r '.utterances' "$WORK/r.json")
  conv=$(conv_of "$RSESS") || bad+=("no evaluation within 90 s")
  id=$(jq -r '.evaluations[0].id // empty' <<<"$conv")
  ev=$(eval_of "$id")
  info "conversation: $(jq -c '.conversation | {call_id, channel, ai_agent_id, ai_facts, language, ended_at}' <<<"$conv" 2>/dev/null)"
  info "evaluation: $(jq -c '{scorecard_name, ai_agent_id, agent_extension, score_pct, passed, auto_fail, needs_review, model, answers: [.answers[] | "\(.criterion_id)=\(.value)"]}' <<<"$ev" 2>/dev/null)"
  jq -e '.result.outcome == "contained"' "$WORK/r.json" >/dev/null || bad+=("the AI did not resolve the call: $(jq -c .result "$WORK/r.json")")
  jq -e '.conversation.channel == "voice" and .conversation.ai_agent_id == "support" and .conversation.agent_extension == null
         and .conversation.ai_facts.outcome == "contained"' <<<"$conv" >/dev/null || bad+=("conversation fields")
  [ "$(jq '.segments | length' <<<"$conv")" = "$n" ] || bad+=("$(jq '.segments | length' <<<"$conv") lines stored, $n spoken")
  jq -e '.scorecard_name == "AI agent conversation" and .ai_agent_id == "support" and .agent_extension == null' <<<"$ev" >/dev/null || bad+=("scorecard/agent")
  [ "$(answer "$ev" ai_contained)" = yes ] || bad+=("contained = $(answer "$ev" ai_contained)")
  [ "$(answer "$ev" ai_ended_well)" = yes ] || bad+=("ended well = $(answer "$ev" ai_ended_well)")
  disclosed=$(jq -r 'if .disclosed == true then "yes" elif .disclosed == false then "no" else "na" end' <<<"$ended")
  [ "$(answer "$ev" ai_disclosed)" = "$disclosed" ] || bad+=("disclosed = $(answer "$ev" ai_disclosed), session said $disclosed")
  lag=$(jq -rn --argjson c "$conv" --argjson e "$ev" '(($e.evaluated_at | sub("\\.[0-9]+";"") | fromdateiso8601) - ($c.conversation.ended_at | sub("\\.[0-9]+";"") | fromdateiso8601))' 2>/dev/null)
  info "scored ${lag:-?} s after the end (target 600 s)"
  [ -n "$lag" ] && [ "$lag" -le 600 ] 2>/dev/null || bad+=("not scored within 600 s ($lag)")
  if [ ${#bad[@]} -eq 0 ]; then pass resolved "AI-resolved call scored ${lag} s after the end on \"AI agent conversation\" ($(jq -r .score_pct <<<"$ev")%): $n lines, contained, ended well, disclosure $disclosed"
  else fail resolved "${bad[*]}"; fi
}

check_handover() {
  local bad=() conv ev id
  "${DC[@]}" exec -T voice-agent python - "$TA" "$PHONE" < "$TOOLS/va_handover_call.py" > "$WORK/h.json" 2> "$WORK/h.err"
  info "call rc=$?: $(jq -c '{session_id, result}' "$WORK/h.json" 2>/dev/null)"
  HSESS=$(jq -r '.session_id // empty' "$WORK/h.json"); HCALL=$(jq -r '.call_id // empty' "$WORK/h.json")
  [ -n "$HSESS" ] || { fail handover "the call did not run: $(tail -5 "$WORK/h.err")"; return; }
  conv=$(conv_of "$HSESS") || bad+=("no evaluation within 90 s")
  id=$(jq -r '.evaluations[0].id // empty' <<<"$conv")
  ev=$(eval_of "$id")
  info "facts: $(jq -c '.conversation.ai_facts' <<<"$conv" 2>/dev/null)"
  info "evaluation: $(jq -c '{scorecard_name, score_pct, auto_fail, answers: [.answers[] | "\(.criterion_id)=\(.value)"]}' <<<"$ev" 2>/dev/null)"
  jq -e '.conversation.ai_facts.outcome == "handoff" and .conversation.ai_facts.handoff_reason == "caller_request"
         and (.conversation.ai_facts.tools_called // 0) >= 1' <<<"$conv" >/dev/null || bad+=("facts")
  [ "$(answer "$ev" ai_contained)" = na ] || bad+=("contained = $(answer "$ev" ai_contained)")
  [ "$(answer "$ev" ai_handoff_explained)" = yes ] || bad+=("handoff explained = $(answer "$ev" ai_handoff_explained)")
  [ "$(answer "$ev" ai_ended_well)" = yes ] || bad+=("ended well = $(answer "$ev" ai_ended_well)")
  if [ ${#bad[@]} -eq 0 ]; then pass handover "caller asked for a person: facts handoff/caller_request with $(jq -r '.conversation.ai_facts.tools_called' <<<"$conv") tool call(s); contained n/a, handover reason kept, ended well"
  else fail handover "${bad[*]}"; fi
}

check_report() {
  local bad=() rows cov evs people n
  rows=$(api "$TA" supervisor p2t-sup "/quality/ai-agents?$(win)")
  info "ai-agents: $(jq -c '.items' <<<"$rows" | head -c 500)"
  jq -e '[.items[] | select(.ai_agent_id == "support")][0] | .conversations >= 2 and .contained >= 1 and .handed_over >= 1' <<<"$rows" >/dev/null || bad+=("AI agent row")
  cov=$(api "$TA" supervisor p2t-sup "/quality/coverage?$(win)")
  info "coverage ai_handled: $(jq -c '.ai_handled' <<<"$cov")"
  jq -e '.ai_handled.ended >= 2 and .ai_handled.scored >= 2' <<<"$cov" >/dev/null || bad+=("coverage")
  evs=$(api "$TA" supervisor p2t-sup "/evaluations?handled_by=ai&limit=200")
  n=$(jq --arg a "ai:$RSESS" --arg b "ai:$HSESS" '[.items[] | select(.call_id == $a or .call_id == $b)] | length' <<<"$evs")
  [ "$n" = 2 ] || bad+=("handled_by=ai has $n of the 2")
  evs=$(api "$TA" supervisor p2t-sup "/evaluations?handled_by=people&limit=200")
  jq -e '[.items[] | select(.ai_agent_id != null)] | length == 0' <<<"$evs" >/dev/null || bad+=("AI evaluation among people's")
  people=$(api "$TA" supervisor p2t-sup "/quality/agents?$(win)")
  jq -e '[.items[] | select(.agent_extension == null or .agent_extension == "")] | length == 0' <<<"$people" >/dev/null || bad+=("people's scores have a row without an agent")
  n=$(admin_sql "SELECT count(*) FROM rpt_wrapups WHERE tenant_id = '$TA' AND call_id IN ('ai:$RSESS', 'ai:$HSESS')")
  [ "$n" = 0 ] || bad+=("$n AI conversations in wrap-ups")
  n=$(admin_sql "SELECT count(*) FROM insight_evaluations WHERE tenant_id = '$TA' AND ai_agent_id IS NOT NULL AND (agent_extension IS NOT NULL OR agent_id IS NOT NULL)")
  [ "$n" = 0 ] || bad+=("$n AI evaluations carry a person")
  if [ ${#bad[@]} -eq 0 ]; then pass report "AI agent support reported per AI agent (resolved and handed over), AI-handled coverage counted, filters split AI and people, no AI rows in people's scores, coaching or wrap-ups"
  else fail report "${bad[*]}"; fi
}

check_access() {
  local bad=() g
  api "$TA" agent p2t-agent "/quality/ai-agents?$(win)" >/dev/null
  [ "$(code)" = 403 ] || bad+=("agent reads AI agents' scores: $(code)")
  g=$(api "$TG" supervisor p2t-sup-g "/evaluations?handled_by=ai&limit=200")
  jq -e --arg a "ai:$RSESS" --arg b "ai:$HSESS" '[.items[]? | select(.call_id == $a or .call_id == $b)] | length == 0' <<<"$g" >/dev/null || bad+=("globex sees acme's AI evaluations")
  api "$TG" supervisor p2t-sup-g "/conversations/$(uri "ai:$RSESS")" >/dev/null
  [ "$(code)" = 404 ] || bad+=("globex reads acme's AI conversation: $(code)")
  if [ ${#bad[@]} -eq 0 ]; then pass access "agents get 403 on AI agents' scores; globex sees neither AI conversation (404)"
  else fail access "${bad[*]}"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "== Phase 2t summary =="; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
