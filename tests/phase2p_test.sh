#!/usr/bin/env bash
# ZenConnect Phase 2p: knowledge base (build plan P2-08, ADR 0028, migrations 086-087, services/conv-intel).
# Synthetic help articles only (services/conv-intel/testdata/kbeval, Northwind-style); the mock embedder; nothing
# leaves the stack.
#   schema      086/087 applied: four kb_* tables with FORCE RLS, nothing granted to zen_report_reader, every
#               knowledge article has its document and the indexer has read them
#   formats     a Word (.docx), a PDF, an HTML file and a Markdown file uploaded to a new knowledge set are read
#               into sections with the right title, and every section has a citation
#   drafts      a draft is never searched; published it is; back to draft or archived it is not again
#   scope       a set for one AI agent is searched for that agent only; an agent (person) cannot search every set
#               (403) and a supervisor cannot add documents (403)
#   eval        the 200-question Arabic/English set over HTTP: right article in the top 3 (target 90% with the
#               real multilingual model; the mock must reach KB_EVAL_MIN, default 85)
#   copilot     the copilot's and the voice agent's search paths still answer (default audiences)
#   isolation   acme's admin gets 403 on globex's knowledge, and acme's search never returns globex's documents
#   tests/phase2p_test.sh                 all checks (formats .. scope build on each other)
#   KEEP_WORK=1 keeps the work folder (eval report with misses)
# Tenant globex (acme for isolation). Cleanup: every document and knowledge set the test made, through the API.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
EVAL="$ROOT/services/conv-intel/testdata/kbeval"
WORK=$(mktemp -d /tmp/zen_p2p.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(schema formats drafts scope eval copilot isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
[ -n "$TA" ] && [ -n "$TG" ] || { echo "acme.local and globex.local test companies are needed"; exit 1; }
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud conv-intel; }
ADMIN=$(tok "$TG" tenant_admin zc-test-p2p-admin)
SUP=$(tok "$TG" supervisor zc-test-p2p-sup)
AGENT=$(tok "$TG" agent zc-test-p2p-agent)
VOICE=$(tok "$TG" "" service:voice-agent)
KB="$CI/tenants/$TG/knowledge"
call() {  # method url token [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
    ${4:+--data-binary "$4"} "$2" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
upload() {  # file set_id publish(true|false) [title] -> document JSON; status in $WORK/code
  local q; q="collection_id=$2&publish=$3&file_name=$(basename "$1" | jq -Rr @uri)${4:+&title=$(jq -rn --arg t "$4" '$t|@uri')}"
  curl -s -o "$WORK/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$1" "$KB/documents?$q" > "$WORK/code"
  cat "$WORK/body"
}
search() {  # token query-string -> document ids, one per line
  curl -s -H "Authorization: Bearer $1" "$KB/search?$2" | jq -r '.items[]?.document_id'
}
uri() { jq -rn --arg s "$1" '$s|@uri'; }

RUN=$(date +%s)
WORD="zorblaxite$RUN"          # a word no real document holds
BOT="p2p_bot_$RUN"
declare -a DOCS=() SETS=()
cleanup() {
  for d in "${DOCS[@]}"; do curl -s -o /dev/null -X DELETE -H "Authorization: Bearer $ADMIN" "$KB/documents/$d"; done
  for s in "${SETS[@]}"; do curl -s -o /dev/null -X DELETE -H "Authorization: Bearer $ADMIN" "$KB/collections/$s"; done
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

NEW_SET=""
new_set() {  # name json-extra -> id in NEW_SET (not a subshell, so cleanup sees it)
  local out; out=$(call POST "$KB/collections" "$ADMIN" "$(jq -nc --arg n "$1" --argjson x "$2" '{name:$n, description:"phase 2p test"} + $x')")
  [ "$(code)" = 201 ] || { info "set $1: $(code) $out"; return 1; }
  NEW_SET=$(jq -r .id <<<"$out"); SETS+=("$NEW_SET")
}

check_schema() {
  local rls grants missing pending
  rls=$(admin_sql "SELECT count(*) FROM pg_class WHERE relname IN ('kb_collections','kb_collection_agents','kb_documents','kb_chunks')
    AND relrowsecurity AND relforcerowsecurity")
  grants=$(admin_sql "SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'zen_report_reader' AND table_name LIKE 'kb\_%'")
  missing=$(admin_sql "SELECT count(*) FROM insight_knowledge_articles a WHERE NOT EXISTS
    (SELECT 1 FROM kb_documents d WHERE d.tenant_id = a.tenant_id AND d.article_id = a.id)")
  pending=$(admin_sql "SELECT count(*) FROM kb_documents WHERE index_status <> 'ready' AND updated_at < now() - interval '2 minutes'")
  info "FORCE RLS on $rls of 4 tables; report reader grants $grants; articles without a document $missing; stuck documents $pending"
  [ "$rls" = 4 ] && [ "$grants" = 0 ] && [ "$missing" = 0 ] && [ "$pending" = 0 ] &&
    pass schema "4 kb tables with FORCE RLS, no report reader grants, every article mirrored and read" || fail schema "see above"
}

SET=""; declare -A FORMAT_DOC=()
check_formats() {
  new_set "Phase 2p $RUN" "{\"all_agents\":false,\"copilot\":false,\"agent_ids\":[\"$BOT\"]}" || { fail formats "no knowledge set"; return; }
  SET=$NEW_SET
  python3 "$ROOT/tests/tools/kb_fixtures.py" docx "$EVAL/en/01-returns.md" "$WORK/returns.docx" &&
  python3 "$ROOT/tests/tools/kb_fixtures.py" pdf "$EVAL/en/02-refund-timelines.md" "$WORK/refunds.pdf" &&
  python3 "$ROOT/tests/tools/kb_fixtures.py" html "$EVAL/en/05-delivery-times.md" "$WORK/delivery.html" &&
  printf '# Gift cards %s\n\n## Balance\nCheck the %s balance in the app.\n\n## Expiry\nGift cards are valid for three years.\n' "$RUN" "$WORD" > "$WORK/gift.md" ||
    { fail formats "could not make the files"; return; }
  local ok=1 f out want
  for f in returns.docx refunds.pdf delivery.html gift.md; do
    out=$(upload "$WORK/$f" "$SET" true)
    [ "$(code)" = 201 ] || { info "$f: $(code) $out"; ok=0; continue; }
    DOCS+=("$(jq -r .id <<<"$out")"); FORMAT_DOC[$f]=$(jq -r .id <<<"$out")
  done
  for f in returns.docx refunds.pdf delivery.html gift.md; do
    [ -n "${FORMAT_DOC[$f]:-}" ] || continue
    local t0; t0=$(date +%s)
    while :; do
      out=$(call GET "$KB/documents/${FORMAT_DOC[$f]}" "$SUP")
      [ "$(jq -r .document.index_status <<<"$out")" = ready ] || [ $(( $(date +%s) - t0 )) -ge 30 ] && break
      sleep 1
    done
    # a PDF has no heading marks, so a short one is one section cited by page
    local min=2
    case $f in returns.docx) want="Returning a product";; refunds.pdf) want="Refund timelines"; min=1;; delivery.html) want="Delivery times and options";; *) want="Gift cards $RUN";; esac
    info "$f: $(jq -c '{title: .document.title, format: .document.format, status: .document.index_status, sections: .document.section_count, first: .sections[0].citation}' <<<"$out")"
    jq -e --arg w "$want" --argjson min $min '.document.index_status == "ready" and .document.section_count >= $min and .document.title == $w
      and ([.sections[] | select((.citation // "") == "")] | length) == 0' <<<"$out" >/dev/null || ok=0
  done
  [ $ok = 1 ] && pass formats "Word, PDF, HTML and Markdown read into cited sections with their titles" || fail formats "see above"
}

check_drafts() {
  local out id seen
  printf '# Draft only %s\n\n## Secret\nThe %s promotion starts next month.\n' "$RUN" "$WORD" > "$WORK/draft.md"
  out=$(upload "$WORK/draft.md" "${SET:-}" false)
  [ "$(code)" = 201 ] || { fail drafts "upload $(code) $out"; return; }
  id=$(jq -r .id <<<"$out"); DOCS+=("$id")
  local q; q="audience=any&q=$(uri "$WORD promotion")"
  seen=()
  search "$SUP" "$q" | grep -qx "$id" && seen+=(draft) || true
  call POST "$KB/documents/$id/publish" "$ADMIN" >/dev/null
  search "$SUP" "$q" | grep -qx "$id" && seen+=(published) || true
  call POST "$KB/documents/$id/unpublish" "$ADMIN" >/dev/null
  search "$SUP" "$q" | grep -qx "$id" && seen+=(unpublished) || true
  call POST "$KB/documents/$id/archive" "$ADMIN" >/dev/null
  search "$SUP" "$q" | grep -qx "$id" && seen+=(archived) || true
  info "found when: ${seen[*]:-never}"
  [ "${seen[*]:-}" = published ] && pass drafts "found only while published (not as a draft, back to draft, or archived)" ||
    fail drafts "found when: ${seen[*]:-never}"
}

check_scope() {
  local gift="${FORMAT_DOC[gift.md]:-}" q a b c d; q="q=$(uri "$WORD balance")"
  [ -n "$gift" ] || { fail scope "needs the formats check"; return; }
  search "$VOICE" "agent=$BOT&$q" | grep -qx "$gift" && a=found || a=missing
  search "$VOICE" "agent=p2p_other_$RUN&$q" | grep -qx "$gift" && b=found || b=missing
  search "$VOICE" "$q" | grep -qx "$gift" && c=found || c=missing   # voice agent default: sets for every AI agent
  curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $AGENT" "$KB/search?audience=any&$q" > "$WORK/code"; d=$(code)
  call POST "$KB/documents" "$SUP" '{"title":"x","text":"x","collection_id":"'"${SET:-}"'"}' >/dev/null
  info "for $BOT: $a; for another AI agent: $b; every-agent sets: $c; agent audience=any: $d; supervisor add: $(code)"
  [ "$a" = found ] && [ "$b" = missing ] && [ "$c" = missing ] && [ "$d" = 403 ] && [ "$(code)" = 403 ] &&
    pass scope "a set for one AI agent reaches that agent only; agents cannot search every set, supervisors cannot add" ||
    fail scope "see above"
}

check_eval() {
  local set n=0 f key out
  new_set "Phase 2p eval $RUN" '{"all_agents":false,"copilot":false,"agent_ids":[]}' || { fail eval "no knowledge set"; return; }
  set=$NEW_SET
  echo '{}' > "$WORK/keys.json"
  for f in "$EVAL"/en/*.md "$EVAL"/ar/*.md; do
    key="$(basename "$(dirname "$f")")/$(basename "$f" .md)"
    out=$(upload "$f" "$set" true)
    [ "$(code)" = 201 ] || { info "$key: $(code) $out"; continue; }
    DOCS+=("$(jq -r .id <<<"$out")"); n=$((n + 1))
    jq --arg k "$key" --arg v "$(jq -r .id <<<"$out")" '. + {($k): $v}' "$WORK/keys.json" > "$WORK/keys.tmp" && mv "$WORK/keys.tmp" "$WORK/keys.json"
  done
  [ $n = 50 ] || { fail eval "uploaded $n of 50 articles"; return; }
  local t0; t0=$(date +%s)
  while [ "$(admin_sql "SELECT count(*) FROM kb_documents WHERE tenant_id = '$TG' AND collection_id = '$set' AND index_status <> 'ready'")" != 0 ]; do
    [ $(( $(date +%s) - t0 )) -ge 120 ] && break; sleep 2
  done
  echo "$SUP" > "$WORK/token"
  out=$(python3 "$ROOT/tests/tools/kb_eval.py" "$KB/search?audience=any&collection_id=$set" "$WORK/token" "$EVAL/questions.jsonl" \
    "$WORK/keys.json" "$WORK/eval.json") || { fail eval "evaluation did not run: $out"; return; }
  info "$out"
  local top3; top3=$(jq .top3 "$WORK/eval.json")
  if jq -en --argjson t "$top3" --argjson m "${KB_EVAL_MIN:-85}" '$t >= $m' >/dev/null; then
    pass eval "top-3 $top3% on 200 Arabic/English questions (mock embedder; floor ${KB_EVAL_MIN:-85}%, target 90% with the real model)"
  else fail eval "top-3 $top3% is below ${KB_EVAL_MIN:-85}%"; fi
}

check_copilot() {
  local a v
  a=$(call GET "$KB/search?q=$(uri "how do I return an item")&limit=3" "$AGENT"); local ca; ca=$(code)
  v=$(call GET "$KB/search?q=$(uri "refund")&limit=3&lang=en" "$VOICE"); local cv; cv=$(code)
  info "copilot (agent token): $ca $(jq -c '[.items[]?.citation]' <<<"$a"); voice agent: $cv $(jq -c '[.items[]?.citation]' <<<"$v")"
  [ "$ca" = 200 ] && [ "$cv" = 200 ] && jq -e '.items | type == "array"' <<<"$a" >/dev/null &&
    pass copilot "copilot and voice agent search paths answer (default audiences)" || fail copilot "agent $ca voice $cv"
}

check_isolation() {
  local other; other=$(tok "$TA" tenant_admin zc-test-p2p-acme)
  curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $other" "$KB/documents" > "$WORK/code"; local cross; cross=$(code)
  local leak; leak=$(curl -s -H "Authorization: Bearer $other" "$CI/tenants/$TA/knowledge/search?audience=any&q=$(uri "$WORD balance")" | jq '.items | length')
  info "acme admin on globex: $cross; acme search for globex's word: $leak hits"
  [ "$cross" = 403 ] && [ "$leak" = 0 ] && pass isolation "acme cannot read globex's knowledge base, and its search finds nothing of globex's" ||
    fail isolation "cross $cross leak $leak"
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2p summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
