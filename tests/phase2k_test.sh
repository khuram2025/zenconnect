#!/usr/bin/env bash
# ZenConnect Phase 2k: satisfaction surveys (build plan P1-03, migration 078).
# Real channels, AI gateway (mock model), voice agent and reporting; the website visitor and the phone line are
# simulated (curl against the public widget API; the call runs inside the voice-agent container,
# tests/tools/va_survey_call.py).
#   chat     a web chat the chat bot handled is closed: the customer gets the 1-5 question, answers "٤" (Arabic
#            four), is thanked; the score is stored with handled_by chat_bot and the chat stays closed
#   stop     another visitor answers STOP: survey declined, the customer is marked opted out; when they write
#            again and the chat is closed again, they are not asked again
#   voice    the AI agent resolves a call and asks; the caller says "four": channels stores 4 for the call with
#            the AI agent's id, call ended carries csat 4. The same caller says "stop" on a second call and is not
#            asked on a third
#   report   reporting's surveys source (as a supervisor) matches the database: answers, average, by channel, by
#            AI agent; the conversation CSAT takes the AI agent's answer
#   access   an agent cannot list surveys; another company sees none of these
#   tests/phase2k_test.sh        all checks
# Tenant acme. A chat account "Phase 2k chat" (bot on, survey on) is created or re-enabled, and disabled at the
# end (accounts with history cannot be deleted). Survey rows stay as synthetic acme history. Needs
# AI_GATEWAY_ENABLE_MOCK_PROVIDER=1. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
WORK=$(mktemp -d /tmp/zen_p2k.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
CH=http://127.0.0.1:8106
REP=http://127.0.0.1:8104/api/v1

ALL=(chat stop voice report access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${4:-$TA}" -sub "$3" -roles "$1" -aud "$2"; }
SUP=$(tok tenant_admin,supervisor channels 00000000-0000-4000-8000-00000000002b)
chapi() {  # method path [body] [token] -> body
  curl -s -X "$1" -H "Authorization: Bearer ${4:-$SUP}" -H 'Content-Type: application/json' ${3:+-d "$3"} "$CH/api/v1/tenants/$TA$2"
}
visitor() {  # key token text [conversation] -> body
  jq -nc --arg t "$3" --arg c "${4:-}" '{text: $t} + (if $c == "" then {} else {conversation_id: $c} end)' | curl -s -X POST -H "Authorization: Bearer $2" -H 'Content-Type: application/json' --data-binary @- "$CH/public/v1/widgets/$1/messages"
}
session() { curl -s -X POST -H 'Content-Type: application/json' -d '{}' "$CH/public/v1/widgets/$1/sessions" | jq -r '.token // empty'; }
surveys() { chapi GET "/surveys?from=$(date -u -d '-1 hour' +%FT%TZ)"; }
survey_of() { surveys | jq -c --arg c "$1" '[.items[]? | select(.conversation_id == $c)] | first'; }
messages() { chapi GET "/conversations/$1/messages" | jq -c '[.items[]? | {author, text}]'; }
asked_n() { messages "$1" | jq '[.[] | select(.author == "system" and (.text | test("number from 1|رقماً من 1")))] | length'; }

ACCOUNT=""
cleanup() {
  [ -n "$ACCOUNT" ] && chapi PATCH "/channel_accounts/$ACCOUNT" '{"enabled":false}' >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

# ---- setup: the chat account (bot on, survey on) ----
CFG='{"queue_name":"support","bot":{"enabled":true,"route":"default"},"survey":{"enabled":true}}'
ACCOUNT=$(chapi GET /channel_accounts | jq -r '.items[]? | select(.name == "Phase 2k chat") | .id' | head -1)
if [ -n "$ACCOUNT" ]; then A=$(chapi PATCH "/channel_accounts/$ACCOUNT" "{\"enabled\":true,\"config\":$CFG}")
else A=$(chapi POST /channel_accounts "{\"kind\":\"chat\",\"name\":\"Phase 2k chat\",\"config\":$CFG}"); ACCOUNT=$(jq -r '.id // empty' <<<"$A"); fi
KEY=$(jq -r '.public_key // empty' <<<"$A")
info "tenant acme=$TA account=${ACCOUNT:-none}"
[ -n "$KEY" ] || { echo "no chat account: $A"; exit 1; }
T0=$(date -u +%FT%TZ)

# A bot conversation, closed by a supervisor: sets CONV, VT (visitor token).
bot_chat() {
  VT=$(session "$KEY"); CONV=$(visitor "$KEY" "$VT" "$1" | jq -r '.conversation_id // empty')
  for _ in $(seq 1 20); do [ "$(messages "$CONV" | jq '[.[] | select(.author == "bot")] | length')" -gt 0 ] && break; sleep 0.5; done
  chapi POST "/conversations/$CONV/close" '{}' >/dev/null
  for _ in $(seq 1 20); do [ "$(asked_n "$CONV")" -gt 0 ] && break; sleep 0.5; done
}

check_chat() {
  local bad=() sv st
  bot_chat "What are your opening hours?"
  info "conversation $CONV: $(messages "$CONV" | jq -c '.[-3:]')"
  [ "$(asked_n "$CONV")" = 1 ] || bad+=("no question after close")
  sv=$(survey_of "$CONV")
  jq -e '.status == "sent" and .handled_by == "chat_bot" and .channel == "chat"' <<<"$sv" >/dev/null || bad+=("survey row $sv")
  visitor "$KEY" "$VT" "٤" "$CONV" >/dev/null
  sleep 1
  sv=$(survey_of "$CONV"); st=$(chapi GET "/conversations/$CONV" | jq -r .status)
  info "after the answer: $sv; conversation $st"
  jq -e '.status == "answered" and .score == 4 and .answered_at != null' <<<"$sv" >/dev/null || bad+=("not answered: $sv")
  [ "$st" = closed ] || bad+=("conversation $st, not closed")
  messages "$CONV" | jq -e '[.[] | select(.text == "Thank you for your feedback.")] | length == 1' >/dev/null || bad+=("no thank-you")
  if [ ${#bad[@]} -eq 0 ]; then pass chat "bot chat closed -> question; \"٤\" stored as 4 (handled by the chat bot), thanked, chat stays closed"
  else fail chat "${bad[*]}"; fi
}

check_stop() {
  local bad=() sv cust opted
  bot_chat "My order is late"
  visitor "$KEY" "$VT" "STOP" "$CONV" >/dev/null
  sleep 1
  sv=$(survey_of "$CONV")
  cust=$(chapi GET "/conversations/$CONV" | jq -r '.customer_id // empty')
  opted=$(admin_sql "SELECT surveys_opted_out_at IS NOT NULL FROM chn_customers WHERE id = '$cust'")
  info "after STOP: $sv; customer opted out: $opted"
  jq -e '.status == "declined" and .score == null' <<<"$sv" >/dev/null || bad+=("not declined: $sv")
  [ "$opted" = t ] || bad+=("customer not opted out")
  # They write again (the chat reopens with the bot) and it is closed again: no second question.
  visitor "$KEY" "$VT" "Any news on my order?" "$CONV" >/dev/null
  sleep 2
  chapi POST "/conversations/$CONV/close" '{}' >/dev/null
  sleep 2
  info "asked $(asked_n "$CONV") time(s); surveys for the conversation: $(surveys | jq --arg c "$CONV" '[.items[] | select(.conversation_id == $c)] | length')"
  [ "$(asked_n "$CONV")" = 1 ] || bad+=("asked again after STOP")
  if [ ${#bad[@]} -eq 0 ]; then pass stop "STOP: survey declined, customer opted out, not asked again on the next close"
  else fail stop "${bad[*]}"; fi
}

vcall() {  # phone answer -> JSON on stdout
  "${DC[@]}" exec -T voice-agent python - "$TA" "$1" "$2" < "$TOOLS/va_survey_call.py" 2> "$WORK/call.err"
}

check_voice() {
  local bad=() phone r1 r2 r3 sv call
  phone="+9714555$(printf '%04d' $((RANDOM % 10000)))"
  r1=$(vcall "$phone" "I would say four"); call=$(jq -r '.call_id // empty' <<<"$r1")
  info "call 1: $(jq -c '{steps, result, survey: .ended.survey, csat: .ended.csat, hangup}' <<<"$r1" 2>/dev/null)"
  [ -n "$call" ] || { sed 's/^/     err: /' "$WORK/call.err" | tail -10; }
  jq -e '.asked == true and .ended.survey == "answered" and .ended.csat == 4 and .result.outcome == "contained" and .hangup.type == "hangup"' <<<"$r1" >/dev/null || bad+=("call 1")
  sv=$(chapi GET "/surveys?channel=voice&from=$T0" | jq -c --arg c "$call" '[.items[]? | select(.conversation_id == $c)] | first')
  info "stored: $sv"
  jq -e '.status == "answered" and .score == 4 and .handled_by == "ai_agent" and .ai_agent_id == "support"' <<<"$sv" >/dev/null || bad+=("stored $sv")
  r2=$(vcall "$phone" "stop"); r3=$(vcall "$phone" "five")
  info "call 2: $(jq -c '{asked, survey: .ended.survey}' <<<"$r2" 2>/dev/null); call 3: $(jq -c '{asked, survey: .ended.survey, result}' <<<"$r3" 2>/dev/null)"
  jq -e '.asked == true and .ended.survey == "opted_out"' <<<"$r2" >/dev/null || bad+=("call 2 opt-out")
  jq -e '.asked == false and .ended.survey == null and .result.outcome == "contained"' <<<"$r3" >/dev/null || bad+=("call 3 asked again")
  VCALL=$call
  if [ ${#bad[@]} -eq 0 ]; then pass voice "AI agent resolved the call, asked, stored 4 for the call (AI agent support); \"stop\" on the next call opts out; third call not asked"
  else fail voice "${bad[*]}"; fi
}

check_report() {
  local bad=() today body out sql_n sql_avg rn ravg chat voice ai
  today=$(date -u +%F)
  body=$(jq -nc --arg d "$today" '{period: {from: $d, to: $d}, time_zone: "UTC", queries: [
    {key: "t", query: {metrics: ["surveys_answered", "survey_csat_avg", "surveys_sent"]}},
    {key: "ch", query: {metrics: ["surveys_answered", "survey_csat_avg"], dimensions: ["channel"]}},
    {key: "ai", query: {metrics: ["surveys_answered"], dimensions: ["ai_agent"]}}]}')
  out=$(curl -s -X POST -H "Authorization: Bearer $(tok supervisor reporting 00000000-0000-4000-8000-00000000002b)" -H 'Content-Type: application/json' \
    -d "$body" "$REP/tenants/$TA/reporting/query/batch")
  sql_n=$(admin_sql "SELECT count(score) FROM rpt_surveys WHERE tenant_id = '$TA' AND sent_at >= '$today' AND sent_at < '$today'::date + 1")
  sql_avg=$(admin_sql "SELECT round(avg(score), 2) FROM rpt_surveys WHERE tenant_id = '$TA' AND sent_at >= '$today' AND sent_at < '$today'::date + 1")
  rn=$(jq -r '.results[] | select(.key == "t") | .result.totals.surveys_answered' <<<"$out")
  ravg=$(jq -r '.results[] | select(.key == "t") | .result.totals.survey_csat_avg' <<<"$out")
  chat=$(jq -r '.results[] | select(.key == "ch") | .result.rows[] | select(.channel == "chat") | .surveys_answered' <<<"$out")
  voice=$(jq -r '.results[] | select(.key == "ch") | .result.rows[] | select(.channel == "voice") | .surveys_answered' <<<"$out")
  ai=$(jq -c '[.results[] | select(.key == "ai") | .result.rows[] | select(.ai_agent != null)]' <<<"$out")
  info "report: answered $rn avg $ravg (database $sql_n, $sql_avg); chat $chat voice $voice; by AI agent $ai"
  [ -n "$rn" ] && [ "$rn" = "$sql_n" ] && [ "$ravg" != null ] && [ "$(printf '%.2f' "$ravg")" = "$(printf '%.2f' "${sql_avg:-0}")" ] || bad+=("totals differ: $(head -c 300 <<<"$out")")
  [ "${chat:-0}" -ge 1 ] && [ "${voice:-0}" -ge 1 ] || bad+=("by channel")
  [ "$(jq 'map(.surveys_answered) | add // 0' <<<"$ai")" -ge 1 ] || bad+=("by AI agent")
  if [ ${#bad[@]} -eq 0 ]; then pass report "surveys source matches the database today ($rn answers, average $ravg); chat and voice rows; AI agent rows"
  else fail report "${bad[*]}"; fi
}

check_access() {
  local bad=() code other
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(tok agent channels 00000000-0000-4000-8000-00000000002c)" "$CH/api/v1/tenants/$TA/surveys")
  [ "$code" = 403 ] || bad+=("agent got $code")
  other=$(curl -s -H "Authorization: Bearer $(tok tenant_admin,supervisor channels 00000000-0000-4000-8000-00000000002d "$TG")" "$CH/api/v1/tenants/$TG/surveys" |
    jq --arg c "${CONV:-x}" --arg v "${VCALL:-x}" '[.items[]? | select(.conversation_id == $c or .conversation_id == $v)] | length')
  [ "$other" = 0 ] || bad+=("globex sees $other acme surveys")
  if [ ${#bad[@]} -eq 0 ]; then pass access "an agent cannot list surveys (403); another company sees none of acme's"
  else fail access "${bad[*]}"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2k summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
