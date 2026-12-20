#!/usr/bin/env bash
# ZenConnect Phase 2u: the copilot's suggested reply (build plan P2-09, ADR 0010 section 10, migration 106).
# A conversation is fed through conv-intel's API as the phone system would (no phone line is used); two synthetic
# knowledge articles (Arabic and English) are added for the test. Offline: the AI gateway's mock provider, so the
# reply is the matching knowledge passage (no English line; that needs a real model, covered by the service's tests).
#   arabic     an Arabic customer sentence gets a reply in Arabic from the Arabic article within 2.5 s
#   english    an English sentence on another call gets an English reply with no English line
#   latency    ten more customer sentences: every reply within 2.5 s of the sentence (max and median reported)
#   rephrase   Rephrase gives another wording in the same language, linked to the first (rephrase_of)
#   use        Use reply stamps used_at / used_by once (a second press keeps the first time)
#   detected   "detected so far" chips: language, the order number, asked for a person
#   isolation  another company gets 404 on the same call's suggestion and chips
#   tests/phase2u_test.sh        all checks (in order; each builds on the one before)
# Tenant acme (globex for isolation). Cleanup: both conversations and both articles. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2u.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(arabic english latency rephrase use detected isolation)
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
call() {  # method url token [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
    ${4:+--data-binary "$4"} "$2" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }

ADMIN=$(tok "$TA" tenant_admin zc-test-p2u-admin)
SUP=$(tok "$TA" supervisor zc-test-p2u-sup)
FEED=$(tok "$TA" tenant_admin service:pbx)
RUN=$(date +%s)
CALL_AR="p2u-ar-$RUN-$RANDOM"; CALL_EN="p2u-en-$RUN-$RANDOM"
declare -a ARTS=()
cleanup() {
  for a in "${ARTS[@]}"; do call DELETE "$CI/tenants/$TA/knowledge/articles/$a" "$ADMIN" >/dev/null; done
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id IN ('$CALL_AR', '$CALL_EN')" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

# Two synthetic articles about a made-up router model, so the search finds these and nothing else on the system.
MODEL="Kelvaro"
art() {
  local out; out=$(call POST "$CI/tenants/$TA/knowledge/articles" "$ADMIN" "$(jq -nc --arg t "$1" --arg b "$2" --arg l "$3" '{title:$t, body:$b, lang:$l, tags:["p2u"]}')")
  [ "$(code)" = 201 ] || { echo "article $1: $(code) $out"; exit 1; }
  ARTS+=("$(jq -r .id <<<"$out")")
}
art "$MODEL router keeps dropping" "If the $MODEL router keeps dropping the internet, restart it for thirty seconds. Then wait two minutes for the lights on the $MODEL to settle. If the drops continue we book a technician visit. A technician visit is free within the warranty." en
art "انقطاع راوتر $MODEL" "إذا كان راوتر $MODEL يقطع الانترنت باستمرار، أعد تشغيله لمدة ثلاثين ثانية. انتظر دقيقتين حتى تستقر أضواء الراوتر. إذا استمر الانقطاع نحجز لك زيارة فني. زيارة الفني مجانية خلال فترة الضمان." ar
info "tenant acme=$TA articles ${ARTS[*]} calls $CALL_AR $CALL_EN"
sleep 2  # the indexer embeds the new articles

declare -A SEQ=()
say() {  # call text lang -> posts one customer sentence
  local i=${SEQ[$1]:-0} body
  body=$(jq -nc --arg t "$2" --arg l "$3" --argjson i "$i" \
    '{speaker:"customer", text:$t, lang:$l, start_ms:($i*4000), end_ms:($i*4000+3000)} +
     (if $i == 0 then {conversation:{channel:"voice", agent_extension:"1001", queue_id:"support", direction:"inbound"}} else {} end)')
  SEQ[$1]=$((i + 1))
  call POST "$CI/tenants/$TA/conversations/$1/segments" "$FEED" "$body" >/dev/null
  [ "$(code)" = 201 ] || info "segment: $(code) $(cat "$WORK/body")"
}
replies() { call GET "$CI/tenants/$TA/conversations/$1" "$SUP" | jq -c '[.suggestions[]? | select(.kind == "reply" and (.language // "") != "")]'; }
# wait_reply call count -> the newest reply once there are more than count, ms in $WORK/ms
wait_reply() {
  local t0=$3 r n=0
  while :; do
    r=$(replies "$1")
    [ "$(jq length <<<"$r")" -gt "$2" ] && break
    [ $((n += 1)) -gt 100 ] && break
    sleep 0.05
  done
  echo $(( $(date +%s%3N) - t0 )) > "$WORK/ms"
  jq -c 'sort_by(.created_at) | last // empty' <<<"$r"
}

check_arabic() {
  local t0 r ms
  t0=$(date +%s%3N)
  say "$CALL_AR" "مرحبا، راوتر $MODEL عندي يقطع الانترنت كل شوي، شو أعمل؟" ar
  r=$(wait_reply "$CALL_AR" 0 "$t0"); ms=$(cat "$WORK/ms")
  REPLY_AR="$r"
  info "after $ms ms: $(jq -c '{language, source, text, english, citations: [.citations[]?.title]}' <<<"$r")"
  if [ "$(jq -r .language <<<"$r")" = ar ] && jq -e '.text | test("[؀-ۿ]")' <<<"$r" >/dev/null && jq -e '.text | test("الراوتر|راوتر|فني|ثلاثين")' <<<"$r" >/dev/null \
     && [ "$ms" -le 2500 ]; then
    pass arabic "Arabic reply from the Arabic article ${ms} ms after the sentence ($(jq -r .source <<<"$r"))"
  else fail arabic "$ms ms: ${r:-no reply}"; fi
}

check_english() {
  local t0 r ms
  t0=$(date +%s%3N)
  say "$CALL_EN" "Hi, my $MODEL router keeps dropping the internet every few minutes, what should I do?" en
  r=$(wait_reply "$CALL_EN" 0 "$t0"); ms=$(cat "$WORK/ms")
  info "after $ms ms: $(jq -c '{language, source, text, english}' <<<"$r")"
  if [ "$(jq -r .language <<<"$r")" = en ] && [ "$(jq -r '.english // ""' <<<"$r")" = "" ] && jq -e '.text | test("restart|technician|lights|thirty"; "i")' <<<"$r" >/dev/null \
     && [ "$ms" -le 2500 ]; then
    pass english "English reply with no English line ${ms} ms after the sentence"
  else fail english "$ms ms: ${r:-no reply}"; fi
}

check_latency() {
  local lines=(
    "ar|أعدت تشغيل راوتر $MODEL ولسا الانترنت يقطع"
    "en|I restarted the $MODEL router twice and it still drops"
    "ar|كم لازم أنتظر حتى تستقر الأضواء؟"
    "en|How long should I wait for the lights to settle?"
    "ar|هل زيارة الفني مجانية؟"
    "en|Is the technician visit free under the warranty?"
    "ar|الراوتر عمره سنة تقريبا"
    "en|Can you book a technician visit for tomorrow?"
    "ar|طيب احجز لي زيارة فني لو سمحت"
    "en|Thanks, the $MODEL lights are blinking orange now"
  )
  local all=() bad=0 l lang text c n t0 r ms
  for l in "${lines[@]}"; do
    lang=${l%%|*}; text=${l#*|}
    c=$CALL_EN; [ "$lang" = ar ] && c=$CALL_AR
    n=$(replies "$c" | jq length)
    t0=$(date +%s%3N)
    say "$c" "$text" "$lang"
    r=$(wait_reply "$c" "$n" "$t0"); ms=$(cat "$WORK/ms")
    all+=("$ms")
    if [ -z "$r" ] || [ "$(jq -r .language <<<"$r")" != "$lang" ] || [ "$ms" -gt 2500 ]; then bad=$((bad + 1)); info "slow or wrong: $lang $ms ms ${r:0:120}"; fi
  done
  local sorted max med
  sorted=$(printf '%s\n' "${all[@]}" | sort -n); max=$(tail -1 <<<"$sorted"); med=$(sed -n 5p <<<"$sorted")
  info "reply times (ms): ${all[*]}"
  if [ "$bad" = 0 ]; then pass latency "10/10 replies in the customer's language within 2.5 s (median ${med} ms, max ${max} ms)"
  else fail latency "$bad of 10 slow, missing or in the wrong language (max ${max} ms)"; fi
}

check_rephrase() {
  local id r
  id=$(jq -r '.id // empty' <<<"${REPLY_AR:-}")
  [ -n "$id" ] || id=$(replies "$CALL_AR" | jq -r 'sort_by(.created_at) | first | .id // empty')
  r=$(call POST "$CI/tenants/$TA/conversations/$CALL_AR/suggestions/$id/rephrase" "$SUP" '{}')
  info "$(code) $(jq -c '{id, language, rephrase_of, text}' <<<"$r")"
  ORIG="$id"; NEW=$(jq -r '.id // empty' <<<"$r")
  if [ "$(code)" = 201 ] && [ "$(jq -r .rephrase_of <<<"$r")" = "$id" ] && [ "$(jq -r .language <<<"$r")" = ar ] \
     && [ "$(jq -r .text <<<"$r")" != "$(admin_sql "SELECT text FROM insight_suggestions WHERE id = '$id'")" ]; then
    pass rephrase "another Arabic wording, linked to the first"
  else fail rephrase "$(code) $r"; fi
}

check_use() {
  local id=${NEW:-${ORIG:-}} r1 r2 row
  r1=$(call POST "$CI/tenants/$TA/conversations/$CALL_AR/suggestions/$id/use" "$SUP" '{}'); local c1; c1=$(code)
  sleep 1
  r2=$(call POST "$CI/tenants/$TA/conversations/$CALL_AR/suggestions/$id/use" "$SUP" '{}'); local c2; c2=$(code)
  row=$(admin_sql "SELECT used_by || '|' || (used_at IS NOT NULL) FROM insight_suggestions WHERE id = '$id'")
  info "first $c1 used_at $(jq -r .used_at <<<"$r1"), second $c2 used_at $(jq -r .used_at <<<"$r2"); row $row"
  if [ "$c1" = 200 ] && [ "$c2" = 200 ] && [ "$(jq -r .used_at <<<"$r1")" = "$(jq -r .used_at <<<"$r2")" ] && [ "$row" = "zc-test-p2u-sup|true" ]; then
    pass use "Use reply recorded once with who used it"
  else fail use "$c1 $c2 $row"; fi
}

check_detected() {
  local t0 v n=0
  say "$CALL_EN" "Also my order ORD-12345 never arrived, I want to speak to a supervisor please." en
  while :; do
    v=$(call GET "$CI/tenants/$TA/conversations/$CALL_EN/detected" "$SUP")
    jq -e '[.chips[].kind] | index("reference") and index("wants_person")' <<<"$v" >/dev/null 2>&1 && break
    [ $((n += 1)) -gt 60 ] && break
    sleep 0.05
  done
  info "$(code) $(jq -c '[.chips[] | .label + ": " + .value]' <<<"$v")"
  if [ "$(jq -r .live <<<"$v")" = true ] && jq -e '[.chips[] | select(.kind == "language")] | length == 1' <<<"$v" >/dev/null \
     && jq -e '[.chips[] | select(.kind == "reference" and .value == "ORD-12345")] | length == 1' <<<"$v" >/dev/null \
     && jq -e '[.chips[].kind] | index("wants_person")' <<<"$v" >/dev/null; then
    pass detected "chips: $(jq -r '[.chips[] | .label + " " + .value] | join(", ")' <<<"$v")"
  else fail detected "$v"; fi
}

check_isolation() {
  local other u d
  other=$(tok "$TG" tenant_admin zc-test-p2u-other)
  call POST "$CI/tenants/$TG/conversations/$CALL_AR/suggestions/${ORIG:-x}/use" "$other" '{}' >/dev/null; u=$(code)
  call GET "$CI/tenants/$TG/conversations/$CALL_EN/detected" "$other" >/dev/null; d=$(code)
  info "other company: use $u, detected $d"
  if [ "$u" = 404 ] && [ "$d" = 404 ]; then pass isolation "another company gets 404 on the reply and the chips"
  else fail isolation "$u $d"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2u summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
