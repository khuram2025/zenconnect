#!/usr/bin/env bash
# ZenConnect Phase 5a: Arabic spellings in transcript search (build plan P5-10) on a running stack.
#   search    a synthetic Arabic call in acme is found by its words in other spellings (hamza forms, ta marbuta
#             typed as ha, diacritics, tatweel, the article after a preposition, Arabic-Indic digits); the
#             highlighted line is the transcript as spoken
#   english   an English plural finds the singular (the same kb_text stemmers)
#   access    globex does not find acme's call; an agent who did not take the call does not find it
#   tests/phase5a_test.sh         all checks
# The test inserts one synthetic conversation in acme (call id p5a-...) and deletes it at the end. Run as the
# stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(search english access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${4:-$TA}" -sub "$3" -roles "$1" -aud "$2"; }
CI=http://127.0.0.1:8102/api/v1/tenants
SUP=$(tok supervisor conv-intel p5a-sup)
CALL="p5a-$(python3 -c 'import uuid; print(uuid.uuid4())')"
cleanup() { admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id = '$CALL'" >/dev/null; }
trap cleanup EXIT

admin_sql "WITH c AS (INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, language, agent_extension)
             VALUES ('$TA', '$CALL', 'ended', now() - interval '10 minutes', now() - interval '5 minutes', 'ar', '1001') RETURNING tenant_id, id)
           INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
           SELECT tenant_id, id, s.seq, s.speaker, s.text, s.seq * 3000, s.seq * 3000 + 2500 FROM c,
             (VALUES (1, 'customer', 'عندي مشكلة بالفاتوره من الشهر الماضي'), (2, 'agent', 'آسف على تأخّر التوصيل، الطلـــب رقم ٤٥٦ في الطريق'),
                     (3, 'customer', 'I also need copies of my invoices')) s(seq, speaker, text)" >/dev/null ||
  { echo "could not insert the synthetic call"; exit 1; }
info "tenant acme=$TA, synthetic call $CALL (3 lines)"

SNIP=$(mktemp)
trap 'cleanup; rm -f "$SNIP"' EXIT
found() {  # token tenant query -> "yes" when the synthetic call is in the results (snippet in $SNIP), else "no (<status>)"
  local r c
  r=$(curl -s -w '\n%{http_code}' -H "Authorization: Bearer $1" "$CI/$2/transcripts/search?q=$(jq -rn --arg v "$3" '$v|@uri')")
  c=$(tail -1 <<<"$r"); r=$(sed '$d' <<<"$r")
  jq -r --arg c "$CALL" '.items[]? | select(.call_id == $c) | .snippets[0].text' <<<"$r" 2>/dev/null | head -1 > "$SNIP"
  jq -e --arg c "$CALL" '[.items[]? | select(.call_id == $c)] | length == 1' <<<"$r" >/dev/null 2>&1 && echo yes || echo "no ($c)"
}

check_search() {
  local ok=1 q got
  for q in "الفاتورة" "فاتوره" "تاخر" "التوصيل" "طلب 456" "الطلب ٤٥٦"; do
    got=$(found "$SUP" "$TA" "$q"); info "\"$q\" -> $got: $(cat "$SNIP")"
    [ "$got" = yes ] || ok=0
  done
  found "$SUP" "$TA" "التوصيل" >/dev/null
  [[ "$(cat "$SNIP")" == *"تأخّر"* && "$(cat "$SNIP")" == *"«"* ]] || { ok=0; info "snippet not as spoken: $(cat "$SNIP")"; }
  [ $ok = 1 ] && pass search "6 other spellings find the Arabic call; the highlighted line is the transcript as spoken" ||
    fail search "a spelling was not found"
}

check_english() {
  local got; got=$(found "$SUP" "$TA" "invoice copy"); info "\"invoice copy\" -> $got: $(cat "$SNIP")"
  [ "$got" = yes ] && pass english "\"invoice copy\" finds \"copies of my invoices\" (English stemmer)" || fail english "not found"
}

check_access() {
  local g a
  g=$(found "$(tok supervisor conv-intel p5a-sup-g "$TG")" "$TG" "الفاتورة")
  # An agent who is not extension 1001 sees only their own calls (or is refused).
  a=$(found "$(tok agent conv-intel p5a-agent "$TA")" "$TA" "الفاتورة")
  info "globex: $g; other agent: $a"
  if [[ "$g" == no* ]] && [[ "$a" == no* ]]; then pass access "globex does not find acme's call; another agent does not find it"
  else fail access "globex $g, other agent $a"; fi
}

for c in "${CHECKS[@]}"; do
  case $c in
    search) check_search ;; english) check_english ;; access) check_access ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 5a SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
