#!/usr/bin/env bash
# ZenConnect Phase 2h: every conversation scored (build plan P2-13, services/conv-intel, reporting).
#   scored     (globex, synthetic) three conversations with transcripts (two English, one Arabic) sent to
#              conv-intel's API end; each gets a summary and a QA evaluation from the real post-call worker, with
#              the starter scorecard if globex has none, within the 10-minute target (the check waits 2 minutes)
#   coverage   GET quality/coverage for the test window: 3 ended, 3 scored, 100% within target, per language
#   mood       the customer's mood comes from the customer's words only: a pleased customer stays positive while
#              the agent uses angry words
#   reporting  reporting received each evaluation (rpt_qa_evaluations), so the Quality page counts them
#   agreement  a supervisor's review with overrides shows up in GET quality/agreement (AI score before the
#              review against the score after it)
#   isolation  acme's supervisor gets 403 on globex's coverage
#   tests/phase2h_test.sh                 all checks
# Synthetic rows (call ids p2h-*) are removed at the end, and the starter scorecard if the test created it.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2h.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(scored coverage mood reporting agreement isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud conv-intel; }
api() {  # tid roles sub method path [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$4" -H "Authorization: Bearer $(tok "$1" "$2" "$3")" -H 'Content-Type: application/json' \
    ${6:+--data-binary "$6"} "$CI/tenants/$1$5" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
RUN=$(date +%s)
T0=$(date -u -d '1 minute ago' +%FT%TZ)
HAD_CARD=$(admin_sql "SELECT count(*) FROM insight_scorecards WHERE tenant_id = '$TG'")
win() { echo "?from=$(jq -rn --arg s "$T0" '$s|@uri')&to=$(date -u -d '+1 minute' +%FT%TZ | jq -Rr @uri)"; }

cleanup() {
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TG' AND call_id LIKE 'p2h-%'" >/dev/null
  admin_sql "DELETE FROM rpt_qa_evaluations WHERE tenant_id = '$TG' AND call_id LIKE 'p2h-%'" >/dev/null
  if [ "$HAD_CARD" = 0 ]; then
    admin_sql "DELETE FROM insight_scorecards WHERE tenant_id = '$TG' AND NOT EXISTS (SELECT 1 FROM insight_evaluations e WHERE e.scorecard_id = insight_scorecards.id)" >/dev/null
  fi
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

send() {  # call_id lang then speaker|text pairs
  local id=$1 lang=$2; shift 2
  local i=0 body
  for pair in "$@"; do
    body=$(jq -nc --arg s "${pair%%|*}" --arg t "${pair#*|}" --arg l "$lang" --argjson i $i \
      '{speaker:$s, text:$t, lang:$l, start_ms:($i*3000), end_ms:($i*3000+2500)} +
       (if $i == 0 then {conversation:{channel:"chat", agent_extension:"1001", queue_id:"support"}} else {} end)')
    api "$TG" "" service:channels POST "/conversations/$id/segments" "$body" >/dev/null
    [ "$(code)" = 201 ] || { info "segment $id $i: $(code) $(cat "$WORK/body")"; return 1; }
    i=$((i + 1))
  done
  api "$TG" "" service:channels POST "/conversations/$id/end" >/dev/null
  [ "$(code)" = 204 ]
}

EN1="p2h-en1-$RUN"; EN2="p2h-en2-$RUN"; AR1="p2h-ar1-$RUN"
check_scored() {
  local t0 n=0 ok=1
  send "$EN1" en "agent|Thanks for calling, my name is Sara. How can I help?" "customer|My delivery is late again and I'm annoyed" \
    "agent|I'm sorry. I will book a new delivery for tomorrow morning between 9 and 11. Anything else?" "customer|ok thank you" || ok=0
  send "$EN2" en "agent|This is terrible, awful, the worst system, I hate it. How can I help?" \
    "customer|Thank you so much, the new router works great, I'm very happy" "agent|Awful paperwork, terrible. Anything else?" \
    "customer|No, that's perfect, thanks a lot" || ok=0
  send "$AR1" ar "agent|السلام عليكم معك سارة كيف اقدر اساعدك" "customer|ابغى نسخة من الفاتورة" \
    "agent|تم ارسال الفاتورة على بريدك الحين" "customer|شكرا جزيلا" || ok=0
  [ $ok = 1 ] || { fail scored "could not send the conversations"; return; }
  t0=$(date +%s)
  while [ $(( $(date +%s) - t0 )) -lt 120 ]; do
    n=0
    for id in "$EN1" "$EN2" "$AR1"; do
      api "$TG" supervisor zc-test-p2h GET "/conversations/$id" > "$WORK/$id.json"
      jq -e '(.evaluations | length) >= 1 and .summary != null' "$WORK/$id.json" >/dev/null 2>&1 && n=$((n + 1))
    done
    [ $n = 3 ] && break
    sleep 2
  done
  info "scored $n of 3 after $(( $(date +%s) - t0 )) s; scorecard $(jq -r '.evaluations[0].scorecard_name' "$WORK/$EN1.json"), scores $(jq -s -c 'map(.evaluations[0].score_pct)' "$WORK/$EN1.json" "$WORK/$EN2.json" "$WORK/$AR1.json")"
  [ $n = 3 ] && pass scored "3 of 3 conversations got a summary and a QA evaluation from the post-call worker in $(( $(date +%s) - t0 )) s" ||
    fail scored "only $n of 3 scored in 120 s"
}

check_coverage() {
  local body; body=$(api "$TG" supervisor zc-test-p2h GET "/quality/coverage$(win)")
  info "overall: $(jq -c '.overall' <<<"$body")"
  info "languages: $(jq -c '[.languages[] | {language, ended, scored}]' <<<"$body")"
  if [ "$(code)" = 200 ] && jq -e '.overall.ended == 3 and .overall.scored == 3 and .overall.scored_pct == 100 and .overall.within_target_pct == 100
      and .overall.p95_seconds < 600 and ([.languages[] | select(.language == "ar")][0].scored == 1)
      and ([.languages[] | select(.language == "en")][0].scored == 2) and .target_seconds == 600' <<<"$body" >/dev/null; then
    pass coverage "3 ended, 3 scored (100%), all within 10 minutes (p95 $(jq '.overall.p95_seconds' <<<"$body") s); English 2, Arabic 1"
  else fail coverage "$(code) $body"; fi
}

check_mood() {
  local m1 m2
  m1=$(jq '.conversation.customer_sentiment' "$WORK/$EN1.json"); m2=$(jq '.conversation.customer_sentiment' "$WORK/$EN2.json")
  info "mood: annoyed customer $m1, pleased customer with an angry agent $m2"
  jq -en --argjson a "$m1" --argjson b "$m2" '$b > 0 and $b > $a' >/dev/null &&
    pass mood "pleased customer scored $m2 although the agent used angry words; annoyed customer $m1" || fail mood "m1 $m1 m2 $m2"
}

check_reporting() {
  local t0 n=0
  t0=$(date +%s)
  while [ $(( $(date +%s) - t0 )) -lt 30 ]; do
    n=$(admin_sql "SELECT count(*) FROM rpt_qa_evaluations WHERE tenant_id = '$TG' AND call_id IN ('$EN1', '$EN2', '$AR1')")
    [ "$n" = 3 ] && break
    sleep 2
  done
  [ "$n" = 3 ] && pass reporting "reporting stored all 3 evaluations (rpt_qa_evaluations), so the Quality page counts them" ||
    fail reporting "reporting has $n of 3"
}

check_agreement() {
  local ev overrides out ai human body
  ev=$(jq -r '.evaluations[0].id' "$WORK/$AR1.json")
  ai=$(jq '.evaluations[0].score_pct' "$WORK/$AR1.json")
  overrides=$(api "$TG" supervisor zc-test-p2h GET "/evaluations/$ev" |
    jq -c '[.answers[] | select(.criterion_id == "greeting" or .criterion_id == "resolved_or_next_step") | {criterion_id, value: "no", reason: "p2h review"}]')
  out=$(api "$TG" supervisor zc-test-p2h POST "/evaluations/$ev/reviews" "{\"comment\":\"p2h\",\"overrides\":$overrides}")
  human=$(jq '.score_pct' <<<"$out")
  body=$(api "$TG" supervisor zc-test-p2h GET "/quality/agreement$(win)")
  info "AI $ai, after review $human; agreement $(jq -c '.overall' <<<"$body")"
  if jq -e --argjson ai "$ai" --argjson h "$human" '.overall.reviewed == 1 and (.languages[0].language == "ar")
      and ((.overall.mean_diff - ($ai - $h)) | fabs) < 0.11' <<<"$body" >/dev/null; then
    pass agreement "a review moved the Arabic score from $ai to $human; agreement reports 1 reviewed, difference $(jq '.overall.mean_diff' <<<"$body")"
  else fail agreement "$body"; fi
}

check_isolation() {
  api "$TG" supervisor zc-test-p2h GET "/quality/coverage$(win)" >/dev/null; local own; own=$(code)
  curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(tok "$TA" supervisor zc-test-p2h)" "$CI/tenants/$TG/quality/coverage" > "$WORK/code"
  [ "$own" = 200 ] && [ "$(code)" = 403 ] && pass isolation "acme's supervisor gets 403 on globex's coverage" || fail isolation "own $own other $(code)"
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2h summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
