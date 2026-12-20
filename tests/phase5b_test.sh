#!/usr/bin/env bash
# ZenConnect Phase 5b: Arabic/English detection and switching (build plan P5-07, ADR 0011 section 11) on a
# running stack. Speech is simulated (console test calls, no recognizer label) and the model is the mock;
# what is checked is the language the agent follows.
#   corpus    the deployed voice agent's rules on the 500 synthetic test calls (tests/data/language): right by
#             the second utterance in at least 97%, switches followed in the same turn in at least 97%
#   voice     a console test call to an English-first agent: Arabic -> Arabic at once; "ok" and "thank you"
#             keep Arabic; an English sentence switches back on that turn; Arabizi switches to Arabic
#   chat      a web chat answered by the AI agent: Arabic message -> the AI answers in Arabic; "ok" keeps it;
#             an English sentence -> English, and the conversation's language (handover skill) follows
#   tests/phase5b_test.sh         all checks (in order)
# Tenant acme. The chat account, its conversations and visitor customers are deleted at the end; the test call
# leaves nothing (memory only). Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(corpus voice chat)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -m 90 -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
wait_for() { local s=$1; shift; local i; for ((i = 0; i < s * 4; i++)); do "$@" && return 0; sleep 0.25; done; return 1; }

VA="http://127.0.0.1:8101/api/v1/tenants/$TA/voice/test-calls"
VSUP=$(tok supervisor voice-agent zc-test-sup)
CH=http://127.0.0.1:8106
CSUP=$(tok tenant_admin,supervisor channels 00000000-0000-4000-8000-0000000005b1)
ACCOUNT=""; CID=""
cleanup() {
  [ -n "$CID" ] && api POST "$VA/$CID/end" "$VSUP" '{}' >/dev/null
  if [ -n "$ACCOUNT" ]; then
    admin_sql "DELETE FROM chn_customers WHERE tenant_id = '$TA' AND id IN (SELECT customer_id FROM chn_conversations WHERE tenant_id = '$TA' AND account_id = '$ACCOUNT')
                 AND NOT EXISTS (SELECT 1 FROM chn_conversations o WHERE o.customer_id = chn_customers.id AND o.account_id <> '$ACCOUNT');
               DELETE FROM chn_conversations WHERE tenant_id = '$TA' AND account_id = '$ACCOUNT';
               DELETE FROM chn_accounts WHERE tenant_id = '$TA' AND id = '$ACCOUNT'" >/dev/null
    info "cleanup: chat account rows left $(admin_sql "SELECT count(*) FROM chn_accounts WHERE id = '$ACCOUNT'")"
  fi
}
trap cleanup EXIT

check_corpus() {
  local out
  out=$("${DC[@]}" exec -T voice-agent python -c '
import json, sys
from voice_agent.language import LanguageTracker
calls = [json.loads(x) for x in sys.stdin if x.strip()]
by2 = sw = same = wrong = 0
for c in calls:
    t = LanguageTracker(c["languages"], c["initial"], known=c["known"]); prev = c["initial"]
    for k, u in enumerate(c["utterances"]):
        t.observe(u["text"], u["label"])
        if k == 1: by2 += t.lang == u["truth"]
        if k == c["switch_at"]: sw += 1; same += t.lang == u["truth"]
        if t.lang != prev and t.lang != u["truth"]: wrong += 1
        prev = t.lang
print(json.dumps({"calls": len(calls), "by2": by2, "switches": sw, "same_turn": same, "wrong": wrong}))
' < "$ROOT/tests/data/language/calls.jsonl")
  info "deployed voice agent on the test calls: $out"
  if jq -e '.calls >= 500 and .by2 * 100 >= .calls * 97 and .same_turn * 100 >= .switches * 97 and .wrong * 200 <= .calls' <<<"$out" >/dev/null; then
    pass corpus "$(jq -r '"right by the 2nd utterance \(.by2)/\(.calls), switches followed in the same turn \(.same_turn)/\(.switches), wrong switches \(.wrong)"' <<<"$out")"
  else fail corpus "targets missed: $out"; fi
}

say() { api POST "$VA/$CID/say" "$VSUP" "$(jq -nc --arg t "$1" '{text: $t}')"; }
lang_of() { body "$1" | jq -r '.language // "?"'; }

check_voice() {
  local def start r1 r2 r3 r4 r5 l1 l2 l3 l4 l5 sw
  def='{"name":"P5B language agent","profile":"appliance","instructions":"Help callers with orders.","languages":["en","ar"],
        "default_language":"en","greeting":{"en":"Hello, this is the language test agent.","ar":"مرحبا، معك وكيل اختبار اللغة."},"handoff":{"queue":"support"}}'
  start=$(api POST "$VA" "$VSUP" "{\"agent_id\":\"p5b-agent\",\"version\":\"draft\",\"definition\":$def}")
  CID=$(body "$start" | jq -r '.test_call_id // empty')
  [ -n "$CID" ] || { fail voice "test call not started: ${start:0:200}"; return; }
  r1=$(say "وين طلبي؟ كان المفروض يوصل امس"); l1=$(lang_of "$r1")
  r2=$(say "ok"); l2=$(lang_of "$r2")
  r3=$(say "thank you"); l3=$(lang_of "$r3")
  r4=$(say "Actually can you send me the invoice by email"); l4=$(lang_of "$r4")
  r5=$(say "abi a3ref kam el raseed"); l5=$(lang_of "$r5")
  sw=$( (body "$r1"; body "$r4"; body "$r5") | jq -sc '[.[].trace[]? | select(.kind == "language") | "\(.from)->\(.to) (\(.basis), \(.evidence))"] | unique')
  info "start en; Arabic -> $l1; ok -> $l2; thank you -> $l3; English sentence -> $l4; Arabizi -> $l5; switches $sw"
  if [ "$l1/$l2/$l3/$l4/$l5" = "ar/ar/ar/en/ar" ]; then
    pass voice "Arabic followed at once, ok/thank you kept Arabic, English and Arabizi switched on their own turn"
  else fail voice "languages $l1/$l2/$l3/$l4/$l5, want ar/ar/ar/en/ar"; fi
}

ai_lang() { curl -s -H "Authorization: Bearer $CSUP" "$CH/api/v1/tenants/$TA/conversations/$1/ai" | jq -r '.session.language // ""'; }
bot_n() { curl -s -H "Authorization: Bearer $CSUP" "$CH/api/v1/tenants/$TA/conversations/$1/messages?limit=200" | jq '[.items[]? | select(.author == "bot" and .content.ai != null)] | length'; }
bot_more() { [ "$(bot_n "$1")" -gt "$2" ]; }
visitor() {
  jq -nc --arg t "$2" --arg c "${3:-}" '{text: $t} + (if $c == "" then {} else {conversation_id: $c} end)' |
    curl -s -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' --data-binary @- "$CH/public/v1/widgets/$KEY/messages"
}
turn() {  # token text conv -> the AI session language after the AI answered
  local n; n=$(bot_n "$3"); visitor "$1" "$2" "$3" >/dev/null
  wait_for 20 bot_more "$3" "$n" || { echo "no-answer"; return; }
  ai_lang "$3"
}

check_chat() {
  local a vt conv l1 l2 l3 c1 c3
  a=$(api POST "$CH/api/v1/tenants/$TA/channel_accounts" "$CSUP" '{"kind":"chat","name":"Phase 5b chat","config":{"queue_name":"support","bot":{"enabled":true,"max_turns":20}}}')
  ACCOUNT=$(body "$a" | jq -r '.id // empty'); KEY=$(body "$a" | jq -r '.public_key // empty')
  [ -n "$KEY" ] || { fail chat "chat account not created: ${a:0:200}"; return; }
  vt=$(curl -s -X POST -H 'Content-Type: application/json' -d '{}' "$CH/public/v1/widgets/$KEY/sessions" | jq -r '.token // empty')
  conv=$(visitor "$vt" "ابي اعرف وين طلبي لو سمحت" | jq -r '.conversation_id // empty')
  wait_for 20 bot_more "$conv" 0 && l1=$(ai_lang "$conv") || l1=no-answer
  c1=$(admin_sql "SELECT language FROM chn_conversations WHERE id = '$conv'")
  l2=$(turn "$vt" "ok" "$conv")
  l3=$(turn "$vt" "Can you send me the tracking link by email please" "$conv")
  c3=$(admin_sql "SELECT language FROM chn_conversations WHERE id = '$conv'")
  info "conversation $conv: AI answered in $l1 (conversation $c1); after ok $l2; after an English sentence $l3 (conversation $c3)"
  if [ "$l1/$c1/$l2/$l3/$c3" = "ar/ar/ar/en/en" ]; then
    pass chat "AI answered Arabic, kept it after ok, followed English; the conversation's language followed for handover"
  else fail chat "got $l1/$c1/$l2/$l3/$c3, want ar/ar/ar/en/en"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
