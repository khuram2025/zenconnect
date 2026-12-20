#!/usr/bin/env bash
# ZenConnect Phase 9c: the Call intelligence calls list and call record on the Northwind demo (read only).
#   access      the Northwind admin reads the calls; an agent is refused; another company's id is refused
#   list        seven days of calls: the totals match the raw call records, two pages follow each other
#               without a repeat, newest first, and the first page loads within the limit
#   filters     handled by AI, negative mood, below the pass mark, one queue, Arabic, a customer's name and
#               "has a transcript" each return only matching calls; the filter lists name the 6 queues,
#               the agents and the 4 AI agents
#   transcript  the conversations of the last seven days have a transcript, a summary and a score
#   record      a call an AI agent handed to a person opens as one record: the AI part and the person's part
#               with their lines on one call clock, a summary and a score with evidence for each part, the
#               customer with earlier calls and the journey; an Arabic call carries its translation
#   tests/phase9c_test.sh            all checks
#   tests/phase9c_test.sh record     selected checks
# Needs the demo company from this version of the seed, reset within the last week (make demo-reset): the
# seed writes transcripts for its last 14 days (NORTHWIND_TRANSCRIPT_DAYS).
# Reads only. Signs in as the Northwind admin and one agent from secrets/northwind-logins.txt (never printed).
# Run as the stack's owner (docker access). For a development stack without compose: WA=<api base> and
# PSQL="psql <connection options>".
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p9c.XXXXXX)
[ -r "$COMPOSE_DIR/.env" ] && { set -a; . "$COMPOSE_DIR/.env"; set +a; }
LOGINS="$COMPOSE_DIR/secrets/northwind-logins.txt"
WA=${WA:-http://127.0.0.1:8090/api/v1}
T=4e4f5254-4857-4e44-8000-000000000001   # Northwind demo (deploy/demo/northwind_data.py)
CI="/tenants/$T/call-intelligence"
TO=$(date -u +%FT%H:00:00Z); FROM=$(date -u -d "$TO -7 days" +%FT%TZ)
PERIOD="from=$FROM&to=$TO"
LIST_LIMIT_S=${PHASE9C_LIST_LIMIT_S:-3}; TOTALS_LIMIT_S=${PHASE9C_TOTALS_LIMIT_S:-8}; RECORD_LIMIT_S=${PHASE9C_RECORD_LIMIT_S:-2}

ALL=(access list filters transcript record)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() {
  if [ -n "${PSQL:-}" ]; then $PSQL -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null
  else "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; fi
}
signin() {  # jar e-mail password -> true when signed in
  local c; c=$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}' |
    curl -s -m 20 -c "$WORK/$1.jar" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
      --data-binary @- "$WA/auth/login")
  [ "$c" = 200 ]
}
SECS=0
get() {  # jar path -> body in $WORK/out, seconds in $SECS, prints the status
  local r; r=$(curl -s -m 60 -b "$WORK/$1.jar" -H 'X-Requested-With: zenconnect' -o "$WORK/out" -w '%{http_code} %{time_total}' "$WA$2")
  SECS=${r#* }; echo "${r% *}" >"$WORK/code"
}
code() { cat "$WORK/code"; }
faster() { awk -v s="$1" -v l="$2" 'BEGIN { exit !(s < l) }'; }
trap 'rm -rf "$WORK"' EXIT

[ "$(q "SELECT count(*) FROM tenants WHERE id = '$T'")" = 1 ] || { echo "the Northwind demo company is needed (make demo)"; exit 1; }
pw=$(awk -F'\t' '$1 == "web_password" {print $2}' "$LOGINS" 2>/dev/null)
admin=$(awk -F'\t' '$1 == "admin" {print $2}' "$LOGINS" 2>/dev/null)
agent=$(awk -F'\t' '$1 == "user_2001" {print $2}' "$LOGINS" 2>/dev/null)
[ -n "$pw" ] && [ -n "$admin" ] && [ -n "$agent" ] || { echo "no Northwind sign-ins in $LOGINS"; exit 1; }
signin admin "$admin" "$pw" && signin agent "$agent" "$pw" || { unset pw; echo "Northwind sign-in failed"; exit 1; }
unset pw
info "Northwind, $FROM to $TO"

check_access() {
  local a b c d
  get admin "$CI/calls?$PERIOD&limit=1"; a=$(code)
  get agent "$CI/calls?$PERIOD&limit=1"; b=$(code)
  get agent "$CI/calls/summary?$PERIOD"; c=$(code)
  get admin "/tenants/00000000-0000-4000-8000-00000000009c/call-intelligence/calls?$PERIOD&limit=1"; d=$(code)
  info "admin $a; agent list $b, totals $c; admin on another company's id $d"
  [ "$a" = 200 ] && [ "$b" = 403 ] && [ "$c" = 403 ] && { [ "$d" = 403 ] || [ "$d" = 404 ]; } &&
    pass access "the admin reads the calls; an agent ($b) and another company's id ($d) are refused" ||
    fail access "admin $a, agent $b/$c, other company $d"
}

check_list() {
  local raw total s1 s2 n1 n2 next repeat sorted
  raw=$(q "SELECT count(*) FROM cdrs WHERE tenant_id = '$T' AND start_stamp >= '$FROM' AND start_stamp < '$TO'")
  get admin "$CI/calls/summary?$PERIOD"; s1=$SECS; total=$(jq -r '.total // empty' "$WORK/out")
  get admin "$CI/calls?$PERIOD&limit=50"; s2=$SECS; cp "$WORK/out" "$WORK/p1"
  n1=$(jq '.items | length' "$WORK/p1"); next=$(jq -r '.next_cursor // empty' "$WORK/p1")
  get admin "$CI/calls?$PERIOD&limit=50&cursor=$next"; cp "$WORK/out" "$WORK/p2"; n2=$(jq '.items | length' "$WORK/p2")
  repeat=$(jq -s '[.[0].items[].call_id] as $a | [.[1].items[].call_id | select(. as $x | $a | index($x))] | length' "$WORK/p1" "$WORK/p2")
  sorted=$(jq -s '[.[].items[].started_at] | . == (sort | reverse)' "$WORK/p1" "$WORK/p2")
  info "totals: $total calls in $s1 s (raw $raw); page 1: $n1 calls in $s2 s, page 2: $n2, repeated $repeat, newest first $sorted"
  [ -n "$total" ] && [ "$total" = "$raw" ] && [ "$n1" = 50 ] && [ "$n2" = 50 ] && [ "$repeat" = 0 ] && [ "$sorted" = true ] &&
    faster "$s2" "$LIST_LIMIT_S" && faster "$s1" "$TOTALS_LIMIT_S" &&
    pass list "seven days: $total calls match the raw call records; two pages of 50 without a repeat; first page in $s2 s, totals in $s1 s" ||
    fail list "totals '$total' vs raw $raw; pages $n1/$n2, repeated $repeat, newest first $sorted; $s2 s (limit $LIST_LIMIT_S), totals $s1 s (limit $TOTALS_LIMIT_S)"
}

only() {  # name query jq-test-per-call -> adds to $BAD when a call does not match or none came back
  local n bad
  get admin "$CI/calls?$PERIOD&limit=50&$2"
  n=$(jq '.items | length' "$WORK/out" 2>/dev/null); bad=$(jq "[.items[] | select(($3) | not)] | length" "$WORK/out" 2>/dev/null)
  info "$1: $(code), ${n:-0} calls, ${bad:-?} not matching, $SECS s"
  [ "$(code)" = 200 ] && [ "${n:-0}" -gt 0 ] && [ "$bad" = 0 ] && faster "$SECS" "$TOTALS_LIMIT_S" || BAD="$BAD $1"
}

check_filters() {
  local queue qname name nq na nai; BAD=""
  get admin "$CI/filters"
  nq=$(jq '.queues | length' "$WORK/out"); na=$(jq '.agents | length' "$WORK/out"); nai=$(jq '.ai_agents | length' "$WORK/out")
  queue=$(jq -r '.queues[] | select(.name == "Billing") | .id' "$WORK/out"); qname=Billing
  info "filter lists: $nq queues, $na agents, $nai AI agents"
  [ "$nq" = 6 ] && [ "${na:-0}" -ge 38 ] && [ "$nai" = 4 ] && [ -n "$queue" ] || BAD="$BAD lists"
  only "handled by AI" "handled=ai" '.handled_by == "ai" and .ai_agent != null'
  only "negative mood" "mood=negative" '.mood == "negative"'
  only "below the pass mark" "quality=below" '.score != null and .score.passed == false'
  only "queue $qname" "queue=$queue" ".queue.id == \"$queue\""
  only "Arabic" "language=ar" '.language == "ar"'
  only "has a transcript" "has=transcript" '.has_transcript == true'
  name=$(jq -r '[.items[] | select(.customer.name != null)][0].customer.name' "$WORK/out")
  only "search by customer" "q=$(jq -rn --arg v "$name" '$v | @uri')" ".customer.name == \"$name\" or .from.name == \"$name\" or .to.name == \"$name\""
  get admin "$CI/calls?$PERIOD&mood=sad"; [ "$(code)" = 422 ] || BAD="$BAD unknown-value($(code))"
  [ -z "$BAD" ] && pass filters "seven filters return only matching calls; the lists name 6 queues, $na agents and 4 AI agents; an unknown value is refused" ||
    fail filters "wrong:$BAD"
}

check_transcript() {
  local conv tr su sc ai noseg
  get admin "$CI/calls/summary?$PERIOD"
  conv=$(jq -r .conversations "$WORK/out"); tr=$(jq -r .with_transcript "$WORK/out"); su=$(jq -r .with_summary "$WORK/out")
  sc=$(jq -r .scored "$WORK/out"); ai=$(jq -r .resolved_by_ai "$WORK/out")
  noseg=$(q "SELECT count(*) FROM insight_conversations c WHERE c.tenant_id = '$T' AND c.started_at >= '$FROM' AND c.started_at < '$TO'
    AND NOT EXISTS (SELECT 1 FROM insight_segments s WHERE s.tenant_id = c.tenant_id AND s.conversation_id = c.id AND s.seq > 0)")
  info "$conv conversations: $tr with a transcript, $su with a summary, $sc scored; $ai resolved by an AI agent; $noseg stored conversations without lines"
  # 98%: a test that left a conversation of its own in the demo company does not fail this check.
  most() { awk -v a="${1:-0}" -v b="${conv:-0}" 'BEGIN { exit !(b > 1000 && a * 100 >= b * 98) }'; }
  most "$tr" && most "$su" && most "$sc" && [ "${ai:-0}" -gt 100 ] && most "$((conv - noseg))" &&
    pass transcript "of $conv conversations in seven days, $tr have a transcript, $su a summary and $sc a score ($ai resolved by an AI agent)" ||
    fail transcript "conversations $conv, transcript $tr, summary $su, scored $sc, AI $ai, without lines $noseg"
}

check_record() {
  local id s ok ar
  get admin "$CI/calls?$PERIOD&handled=ai_then_person&language=ar&limit=1"; id=$(jq -r '.items[0].call_id // empty' "$WORK/out")
  [ -n "$id" ] || { fail record "no Arabic call handed from an AI agent to a person in the period"; return; }
  get admin "$CI/calls/$id"; s=$SECS
  # Every claim below is one true/false in the object jq prints.
  jq '(.call.duration_seconds * 1000 + 1500) as $len | {
      parts: ([.parts[].kind] == ["ai", "person"]),
      lines: ([.parts[] | (.segments | length) >= 3] | all),
      clock: ([.parts[] | .offset_ms as $o | .segments[] | .at_ms >= $o and .at_ms <= $len and .start_ms <= .end_ms] | all),
      order: ([.parts[].segments[].at_ms] | . == sort),
      speakers: (([.parts[0].segments[].speaker] | unique) == ["ai", "customer"] and ([.parts[1].segments[].speaker] | unique) == ["agent", "customer"]),
      arabic: ([.parts[].segments[] | .lang == "ar" and ((.translation // "") | length) > 0] | all),
      summaries: ((.summary.summary | length) > 10 and ([.parts[] | (.summary.summary | length) > 10] | all)),
      scores: (([.quality[].part] | sort) == ["ai", "person"] and ([.quality[] | .score_pct != null and (.sections | length) >= 4] | all)),
      evidence: ([. as $d | .quality[] | .part as $p | ($d.parts[] | select(.kind == $p) | [.segments[].seq]) as $seqs
        | .answers[] | (.evidence // [])[] | .seq as $x | $seqs | index($x) != null] | (length > 0 and all)),
      customer: ((.customer.name | length) > 0 and .customer.calls >= 1 and (.customer.other_calls | type) == "array"),
      journey: ([.steps[].kind] | (index("ai") != null and index("queue") != null and index("talk") != null and .[0] == "start" and .[-1] == "end"))
    }' "$WORK/out" >"$WORK/rec" 2>"$WORK/rec.err" || { fail record "the record of $id could not be read ($(code)): $(head -c 200 "$WORK/rec.err")"; return; }
  ok=$(jq -r '[.[]] | all' "$WORK/rec"); info "call $id in $s s: $(jq -c . "$WORK/rec")"
  get admin "$CI/calls/00000000-0000-4000-8000-00000000009c"; ar=$(code)
  [ "$ok" = true ] && [ "$ar" = 404 ] && faster "$s" "$RECORD_LIMIT_S" &&
    pass record "an AI-to-person call opens as one record in $s s: both parts on one clock, translated Arabic lines, a summary and a score with evidence for each part, the customer and the journey" ||
    fail record "record $(jq -c 'with_entries(select(.value != true))' "$WORK/rec"), unknown call $ar, $s s (limit $RECORD_LIMIT_S)"
}

for c in "${CHECKS[@]}"; do
  case $c in
    access) check_access ;; list) check_list ;; filters) check_filters ;; transcript) check_transcript ;; record) check_record ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 9c SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
