#!/usr/bin/env bash
# ZenConnect Phase 2s: "Ask your contact center" (build plan P2-16) on a running stack with the Northwind demo.
# The 100 questions of tests/ask/questions.json (60 "what", 30 "why", 10 to refuse) go to web-admin's
# POST /tenants/:tid/ask as the platform admin, as a supervisor would ask them in the console.
#   eval      every question is answered correctly, asks to clarify, or is refused as expected: no wrong answer
#             (wrong metric, grouping, filter, period or topic), all 10 refusals refused. Prints the share
#             answered correctly per kind and which planner answered ("rules" = no AI used).
#   sources   every number in every answer names a source of that answer, and every source carries its query
#   open      the queries can be opened and give the same numbers: a "what" answer's query run again through
#             reporting POST query gives the same totals; a "why" answer's topic count matches conv-intel's
#             topics for its period, and its conversations list (insights/topics/{key}/conversations) the
#             same number of conversations
#   access    an agent gets 403; a supervisor of acme gets 403/404 for Northwind; an empty question 422
#   audit     every question left an ask.question audit row (kind, status, question)
#   campaign  (P4-15) a "why" answer about a rising topic suggests a follow-up campaign; the topic's audience
#             (insights/topics/{key}/audience for the answer's period, what the campaign launch loads) has
#             exactly the answer's customer count, each with a phone number, once each, and a sampled
#             customer really had a conversation about the topic in that period
#   target    (not in the default run) at least 85% of the 100 answered correctly: the plan's bar, which the
#             built-in rules alone do not reach; the rest needs the model planner (a real AI provider)
#   tests/phase2s_test.sh               eval sources open access audit campaign
#   tests/phase2s_test.sh target        the 85% bar
# Run as the stack's owner (docker access). Signs in as the platform admin from secrets/web-admin-logins.txt
# (read by this script only). The access check makes two temporary acme users with random passwords and
# deletes them. Northwind data is read, not changed (audit rows stay: the audit log is append-only).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p2s.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1
QUESTIONS=${P2S_QUESTIONS:-$ROOT/tests/ask/questions.json}

ALL=(eval sources open access audit campaign)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

TN=$(q "SELECT id FROM tenants WHERE sip_domain = 'northwind.demo'")
TA=$(q "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
[ -n "$TN" ] || { echo "the Northwind demo is needed (make demo)"; exit 1; }
[ -n "$TA" ] || { echo "acme.local is needed"; exit 1; }
TAG="p2s$(date +%s)$RANDOM"
SUP=""; AGENT=""
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)

http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -X "$2" -b "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
signin() {  # name email password
  local c; c=$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}' |
    curl -s -c "$WORK/$1.jar" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
      --data-binary @- "$WA/auth/login")
  [ "$c" = 200 ]
}
newuser() {  # name role -> prints the user id; signs the user in
  local pw email body c
  pw=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  email="$1.$TAG@acme.local"
  body=$(jq -nc --arg e "$email" --arg n "Ask test $1" --arg r "$2" --arg p "$pw" '{email: $e, display_name: $n, roles: [$r], password: $p}')
  c=$(http admin POST "/tenants/$TA/users" "$body")
  [ "$c" = 201 ] || { echo "creating $1 failed ($c: $(cat "$WORK/out"))" >&2; return 1; }
  jq -r .id "$WORK/out"
  signin "$1" "$email" "$pw" || { echo "sign-in of $1 failed" >&2; return 1; }
}
cleanup() {
  local u c
  for u in "$SUP" "$AGENT"; do
    [ -n "$u" ] || continue
    c=$(http admin DELETE "/tenants/$TA/users/$u"); [ "$c" = 204 ] || echo "removing test user $u: $c"
  done
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
signin admin admin@zenconnect.local "$pw" || { unset pw; echo "platform admin sign-in failed"; exit 1; }
unset pw

echo "ZenConnect Phase 2s tests - $(date -u +%Y-%m-%dT%H:%M:%SZ) - checks: ${CHECKS[*]}"
info "Northwind $TN; $(q "SELECT count(*) FROM insight_conversations WHERE tenant_id = '$TN'") conversations with insights"

# Asks every question once; answers go to $WORK/answers.jsonl ({i, code, ms, answer}).
asked=0
ask_all() {
  [ $asked = 1 ] && return
  asked=1
  local n i code t0 t1
  n=$(jq length "$QUESTIONS")
  : >"$WORK/answers.jsonl"
  for ((i = 0; i < n; i++)); do
    t0=$(date +%s%3N)
    code=$(http admin POST "/tenants/$TN/ask" "$(jq -c --argjson i $i '{question: .[$i].question, time_zone: "Asia/Riyadh"}' "$QUESTIONS")")
    t1=$(date +%s%3N)
    jq -c --argjson i $i --arg code "$code" --argjson ms $((t1 - t0)) '{i: $i, code: $code, ms: $ms, answer: .}' "$WORK/out" >>"$WORK/answers.jsonl" 2>/dev/null ||
      jq -nc --argjson i $i --arg code "$code" --argjson ms $((t1 - t0)) '{i: $i, code: $code, ms: $ms, answer: null}' >>"$WORK/answers.jsonl"
  done
}

# Scores the answers like services/reporting/internal/nlq/eval.go (what) plus topic and refusal rules.
score() {
  python3 - "$QUESTIONS" "$WORK/answers.jsonl" "$1" <<'PY'
import json, sys, collections
qs = json.load(open(sys.argv[1])); mode = sys.argv[3]
ans = {r["i"]: r for r in map(json.loads, open(sys.argv[2]))}
def dims_ok(want, got):
    got = list(got or []);
    if len(want) != len(got): return False
    used = [False] * len(got)
    for w in want:
        alts = w[5:].split("|") if w.startswith("time:") else [w]
        for k, d in enumerate(got):
            if not used[k] and d in alts: used[k] = True; break
        else: return False
    return True
def canon(m): return json.dumps({k: sorted(v.lower() for v in vs) for k, vs in sorted(m.items())})
def what_ok(e, q):
    why = []
    if not set(e.get("metrics", [])) <= set(q.get("metrics") or []): why.append(f"metrics {q.get('metrics')}")
    if not dims_ok(e.get("dimensions", []), q.get("dimensions")): why.append(f"dimensions {q.get('dimensions')}")
    got = collections.defaultdict(list)
    for f in q.get("filters") or []:
        got[("!" if f.get("op") == "not_in" else "") + f["dimension"]] += f["values"]
    if canon(got) != canon(e.get("filters", {})): why.append(f"filters {dict(got)}")
    p = q.get("period") or {}
    if e.get("preset") and p.get("preset") != e["preset"]: why.append(f"period {p}")
    if e.get("from") and (p.get("from") != e["from"] or p.get("to") != e["to"]): why.append(f"period {p}")
    if e.get("compare") and q.get("compare") != e["compare"]: why.append(f"compare {q.get('compare')}")
    return why
res = collections.Counter(); planners = collections.Counter(); wrong = []; clarify = []; lat = []
for i, e in enumerate(qs):
    r = ans.get(i) or {}; a = r.get("answer") or {}; k = e["kind"]
    lat.append(r.get("ms", 0))
    if r.get("code") != "200":
        res[k, "error"] += 1; wrong.append(f"{i} {k} HTTP {r.get('code')}: {e['question']}"); continue
    st, kind = a.get("status"), a.get("kind")
    if k == "refuse":
        if kind == "refused": res[k, "right"] += 1
        else: res[k, "wrong"] += 1; wrong.append(f"{i} refuse answered as {kind}/{st}: {e['question']}")
        continue
    if kind == "refused":
        res[k, "wrong"] += 1; wrong.append(f"{i} {k} refused: {e['question']}"); continue
    if st == "failed":
        res[k, "failed"] += 1; clarify.append(f"{i} {k} FAILED ({(a.get('message') or '')[:120]}): {e['question']}"); continue
    if st != "answered":
        res[k, "clarify"] += 1; clarify.append(f"{i} {k}: {e['question']}"); continue
    if k == "what":
        if kind != "what": res[k, "wrong"] += 1; wrong.append(f"{i} what answered as {kind}: {e['question']}"); continue
        planners[a.get("planner") or "?"] += 1
        why = what_ok(e, (a.get("what") or {}).get("query") or {})
    else:
        if kind != "why": res[k, "wrong"] += 1; wrong.append(f"{i} why answered as {kind}: {e['question']}"); continue
        why = []
        if e.get("movers"):
            if a.get("mode") != "movers": why.append(f"mode {a.get('mode')} topic {(a.get('topic') or {}).get('label')}")
        else:
            t = a.get("topic") or {}
            names = {(t.get("label") or "").lower(), (t.get("key") or "").replace("_", " ").lower()} | {m.replace("_", " ").lower() for m in t.get("merged_from") or []}
            if not names & {x.lower() for x in e.get("topics", [])}: why.append(f"topic {t.get('label')} (mode {a.get('mode')})")
    if why: res[k, "wrong"] += 1; wrong.append(f"{i} {k}: {e['question']} -> " + "; ".join(why))
    else: res[k, "right"] += 1
tot = collections.Counter(e["kind"] for e in qs)
right = sum(v for (k, s), v in res.items() if s == "right")
nwrong = sum(v for (k, s), v in res.items() if s in ("wrong", "error"))
lat.sort()
if mode == "report":
    for k in ("what", "why", "refuse"):
        print(f"     {k}: {res[k,'right']}/{tot[k]} right, {res[k,'clarify']} clarify, {res[k,'failed']} could not run, {res[k,'wrong'] + res[k,'error']} wrong")
    print(f"     planners of the what answers: {dict(planners)}; latency p50 {lat[len(lat)//2]} ms, p95 {lat[int(len(lat)*0.95)-1]} ms")
    for w in wrong[:20]: print("     WRONG " + w)
    for c in clarify[:40]: print("     clarify " + c)
print(f"RESULT {right} {len(qs)} {nwrong} {res['refuse','right']} {tot['refuse']}")
PY
}

check_eval() {
  ask_all
  local out r
  out=$(score report)
  echo "$out" | grep -v '^RESULT'
  read -r _ right total wrong ref reftot <<<"$(echo "$out" | grep '^RESULT')"
  if [ "${wrong:-1}" = 0 ] && [ "$ref" = "$reftot" ]; then
    pass eval "$right of $total answered correctly ($((right * 100 / total))%), no wrong answer, $ref/$reftot refused; the rest ask to clarify or could not run"
  else fail eval "$wrong wrong answer(s), $ref/$reftot refused, $right of $total right"; fi
}

check_target() {
  ask_all
  read -r _ right total _ <<<"$(score quiet | grep '^RESULT')"
  if [ $((right * 100)) -ge $((total * 85)) ]; then pass target "$right of $total correct ($((right * 100 / total))%) >= 85%"
  else fail target "$right of $total correct ($((right * 100 / total))%) < 85%: the rest needs the model planner (real AI provider, owner decision)"; fi
}

check_sources() {
  ask_all
  local bad
  bad=$(jq -r 'select(.code == "200" and .answer.status == "answered") | .answer as $a
    | ([$a.sources[].id]) as $ids
    | ($a.numbers[] | select((.source as $s | $ids | index($s)) == null) | "\(.label) -> \(.source) not a source of: \($a.question)"),
      ($a.sources[] | select(.query == null) | "source \(.id) without a query: \($a.question)")' "$WORK/answers.jsonl")
  local n; n=$(jq -s '[.[] | select(.code == "200" and .answer.status == "answered") | .answer.numbers | length] | add // 0' "$WORK/answers.jsonl")
  if [ -z "$bad" ] && [ "$n" -gt 0 ]; then pass sources "all $n numbers in the answers name a source of their answer; every source has its query"
  else fail sources "$(echo "$bad" | head -5 | tr '\n' ';') ($n numbers)"; fi
}

check_open() {
  ask_all
  local ok=1 line spec want got c tz
  # A "what" answer with totals: run its query again.
  line=$(jq -c 'select(.code == "200" and .answer.kind == "what" and .answer.status == "answered" and (.answer.numbers | length) > 0
    and ([.answer.numbers[].value] | all(. != null)))' "$WORK/answers.jsonl" | head -1)
  if [ -z "$line" ]; then ok=0; info "no what answer with numbers"
  else
    spec=$(echo "$line" | jq -c '.answer.what.query')
    want=$(echo "$line" | jq -c '[.answer.numbers[].value]')
    c=$(http admin POST "/svc/reporting/tenants/$TN/reporting/query" "$spec")
    got=$(jq -c --argjson s "$spec" '[$s.metrics[] as $m | .totals[$m]]' "$WORK/out" 2>/dev/null)
    info "what: $(echo "$line" | jq -r .answer.question) -> $want; query again ($c) -> $got"
    [ "$c" = 200 ] && [ "$want" = "$got" ] || ok=0
  fi
  # A "why" topic answer: the topic count from conv-intel's topics for the period, and its conversations.
  line=$(jq -c 'select(.code == "200" and .answer.kind == "why" and .answer.status == "answered" and .answer.mode == "topic")' "$WORK/answers.jsonl" | head -1)
  if [ -z "$line" ]; then ok=0; info "no why answer about a topic"
  else
    local key from to count tq cq
    key=$(echo "$line" | jq -r .answer.topic.key); count=$(echo "$line" | jq -r .answer.topic.count)
    tq=$(echo "$line" | jq -c '.answer.sources[] | select(.id == "topics") | .query')
    cq=$(echo "$line" | jq -c '.answer.sources[] | select(.id == "conversations") | .query')
    from=$(echo "$tq" | jq -r .from); to=$(echo "$tq" | jq -r .to)
    c=$(http admin GET "/svc/conv-intel/tenants/$TN/insights/topics?from=$(jq -rn --arg v "$from" '$v|@uri')&to=$(jq -rn --arg v "$to" '$v|@uri')")
    got=$(jq -r --arg k "$key" '.items[] | select(.key == $k) | .count' "$WORK/out" 2>/dev/null)
    info "why: $(echo "$line" | jq -r .answer.question) -> topic $key $count; topics again ($c) -> ${got:-none}"
    [ "$c" = 200 ] && [ "$got" = "$count" ] || ok=0
    from=$(echo "$cq" | jq -r .from); to=$(echo "$cq" | jq -r .to)
    c=$(http admin GET "/svc/conv-intel/tenants/$TN/insights/topics/$(jq -rn --arg v "$key" '$v|@uri')/conversations?from=$(jq -rn --arg v "$from" '$v|@uri')&to=$(jq -rn --arg v "$to" '$v|@uri')")
    got=$(jq -r '.detail.conversations' "$WORK/out" 2>/dev/null)
    want=$(echo "$line" | jq -r '.answer.detail.conversations')
    info "why: conversations list ($c) -> $got conversations, $(jq -r '.detail.examples | length' "$WORK/out" 2>/dev/null) listed; answer says $want"
    [ "$c" = 200 ] && [ "$got" = "$want" ] || ok=0
  fi
  [ $ok = 1 ] && pass open "the queries behind the numbers run again and give the same numbers (report totals, topic count, conversations)" ||
    fail open "a query did not give the answer's numbers"
}

check_access() {
  SUP=$(newuser sup supervisor) && AGENT=$(newuser agent agent) || { fail access "temporary users"; return; }
  local a b c d
  a=$(http agent POST "/tenants/$TA/ask" '{"question":"How many calls did we answer today?"}')
  b=$(http sup POST "/tenants/$TN/ask" '{"question":"How many calls did we answer today?"}')
  c=$(http sup POST "/tenants/$TA/ask" '{"question":"How many calls did we answer today?"}'); local cs; cs=$(jq -r .status "$WORK/out" 2>/dev/null)
  d=$(http sup POST "/tenants/$TA/ask" '{"question":"   "}')
  info "agent own company $a; acme supervisor on Northwind $b; on acme $c ($cs); empty question $d"
  if [ "$a" = 403 ] && { [ "$b" = 403 ] || [ "$b" = 404 ]; } && [ "$c" = 200 ] && [ "$d" = 422 ]; then
    pass access "agents 403, other companies $b, a supervisor's own company 200, empty question 422"
  else fail access "agent $a, other company $b, own company $c, empty $d"; fi
}

check_audit() {
  ask_all
  local n want
  want=$(jq length "$QUESTIONS")
  n=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$TN' AND action = 'ask.question' AND at >= '$STARTED'
    AND detail ? 'kind' AND detail ? 'status' AND detail ? 'question'")
  [ "${n:-0}" -ge "$want" ] && pass audit "$n ask.question audit rows (kind, status, question) for $want questions" ||
    fail audit "$n ask.question rows for $want questions"
}

check_campaign() {
  local c key from to n items phones sample hits
  c=$(http admin POST "/tenants/$TN/ask" '{"question":"Why are customers calling about delivery delays?","time_zone":"Asia/Riyadh"}')
  cp "$WORK/out" "$WORK/why.json"
  if [ "$c" != 200 ] || [ "$(jq -r '.next_step.kind // ""' "$WORK/why.json")" != campaign ]; then
    fail campaign "no campaign next step ($c: $(jq -c '{status, mode, next_step}' "$WORK/why.json" 2>/dev/null))"; return
  fi
  key=$(jq -r .next_step.audience.topic "$WORK/why.json"); n=$(jq -r .next_step.audience.customers "$WORK/why.json")
  from=$(jq -r .next_step.audience.from "$WORK/why.json"); to=$(jq -r .next_step.audience.to "$WORK/why.json")
  info "answer: $(jq -r .next_step.title "$WORK/why.json")"
  c=$(http admin GET "/svc/conv-intel/tenants/$TN/insights/topics/$(jq -rn --arg v "$key" '$v|@uri')/audience?from=$(jq -rn --arg v "$from" '$v|@uri')&to=$(jq -rn --arg v "$to" '$v|@uri')&limit=50000")
  items=$(jq -r '.items | length' "$WORK/out" 2>/dev/null)
  phones=$(jq -r '[.items[].phone | select(test("^\\+?[0-9]{6,15}$"))] | unique | length' "$WORK/out" 2>/dev/null)
  sample=$(jq -r '.items[0].customer_id // ""' "$WORK/out" 2>/dev/null)
  hits=0
  [ -n "$sample" ] && hits=$(q "SELECT count(*) FROM rpt_conversations r JOIN insight_conversations c ON c.tenant_id = r.tenant_id AND c.call_id = r.call_id
      JOIN insight_call_insights i ON i.conversation_id = c.id JOIN chn_customers cu ON cu.id = r.customer_id
     WHERE r.tenant_id = '$TN' AND coalesce(cu.merged_into, cu.id) = '$sample'
       AND c.started_at >= '$from' AND c.started_at < '$to'
       AND EXISTS (SELECT 1 FROM unnest(i.topics) x WHERE lower(x) LIKE '%deliver%')")
  info "audience ($c): $(jq -r .customers "$WORK/out" 2>/dev/null) customers, $items listed, $phones distinct phone numbers; sample customer has ${hits:-0} such conversations"
  if [ "$c" = 200 ] && [ "${n:-0}" -gt 0 ] && [ "$(jq -r .customers "$WORK/out")" = "$n" ] && [ "$items" = "$n" ] && [ "$phones" = "$n" ] && [ "${hits:-0}" -gt 0 ]; then
    pass campaign "the follow-up campaign's audience is the answer's $n customers, each with a phone number"
  else fail campaign "audience does not match the answer ($n)"; fi
}

for c in "${CHECKS[@]}"; do
  case $c in
    eval) check_eval ;; target) check_target ;; sources) check_sources ;; open) check_open ;; access) check_access ;; audit) check_audit ;; campaign) check_campaign ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 2s SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
