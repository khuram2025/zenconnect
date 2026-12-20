#!/usr/bin/env bash
# ZenConnect Phase 2g: topics and signals (build plan P2-14, migration 076, services/conv-intel).
#   schema    076 applied: insight_topics and insight_topic_signals exist with forced row-level security
#   topics    Northwind's last 30 days through the API: topics with counts, the previous 30 days and a signal each,
#             answered in under 2 s; the mood series has a day per day
#   managed   (acme, synthetic) an administrator merges and renames a topic; the topic list follows; a supervisor
#             cannot change topics; putting it back restores it
#   surge     (acme, synthetic) 15 conversations about one topic in the last minutes: conv-intel's own hourly check
#             (every INSIGHT_TOPIC_CHECK_SECONDS, 300) raises new_spike within one check interval, once, and publishes
#             zc.<tid>.insight.topic_signal
#   isolation another company's supervisor gets 403 on acme's topics
#   tests/phase2g_test.sh                 all checks (the surge check waits up to 6 minutes)
# Synthetic rows (call ids p2g-*) and topic changes are removed at the end. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
CI=http://127.0.0.1:8102/api/v1
WORK=$(mktemp -d /tmp/zen_p2g.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(schema topics managed surge isolation)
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
TN=4e4f5254-4857-4e44-8000-000000000001
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud conv-intel; }
api() {  # tid roles method path [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$3" -H "Authorization: Bearer $(tok "$1" "$2" zc-test-p2g)" -H 'Content-Type: application/json' \
    ${5:+--data-binary "$5"} "$CI/tenants/$1$4" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
SURGE="p2g surge $(date +%s)"
KEY_A="p2g billing question"; KEY_B="p2g invoice copy"
urlenc() { jq -rn --arg s "$1" '$s|@uri'; }

cleanup() {
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id LIKE 'p2g-%'" >/dev/null
  admin_sql "DELETE FROM insight_topic_signals WHERE tenant_id = '$TA' AND topic LIKE 'p2g %'" >/dev/null
  admin_sql "DELETE FROM insight_topics WHERE tenant_id = '$TA' AND key LIKE 'p2g %'" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

seed() {  # topic n minutes_ago_start -> n acme conversations about topic, 20 s apart
  admin_sql "WITH c AS (
      INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, customer_sentiment, post_call_status)
      SELECT '$TA', 'p2g-' || gen_random_uuid(), 'ended', now() - interval '$3 minutes' + g * interval '20 seconds',
             now() - interval '$3 minutes' + g * interval '20 seconds' + interval '2 minutes', -0.4, 'done'
        FROM generate_series(1, $2) g RETURNING tenant_id, id)
    INSERT INTO insight_call_insights (tenant_id, conversation_id, topics, method) SELECT tenant_id, id, ARRAY['$1'], 'rules' FROM c" >/dev/null
}
FROM=$(date -u -d '30 days ago' +%FT%TZ); TO=$(date -u -d '+1 minute' +%FT%TZ)
Q="?from=$(jq -rn --arg s "$FROM" '$s|@uri')&to=$(jq -rn --arg s "$TO" '$s|@uri')"

check_schema() {
  local r; r=$(admin_sql "SELECT string_agg(relname || ':' || relrowsecurity || relforcerowsecurity, ',' ORDER BY relname) FROM pg_class
    WHERE relname IN ('insight_topics', 'insight_topic_signals')")
  info "$r"
  [[ "$r" =~ ^insight_topic_signals:t(rue)?t(rue)?,insight_topics:t(rue)?t(rue)?$ ]] && pass schema "076 applied: insight_topics and insight_topic_signals with forced RLS" || fail schema "$r"
}

check_topics() {
  local t0 t1 ms body n sig mood
  t0=$(date +%s%3N); body=$(api "$TN" supervisor GET "/insights/topics$Q"); t1=$(date +%s%3N); ms=$((t1 - t0))
  n=$(jq '.items | length' <<<"$body" 2>/dev/null); sig=$(jq -c '[.items[].signal] | group_by(.) | map({(.[0]): length}) | add' <<<"$body" 2>/dev/null)
  info "Northwind topics: $(code), $n topics in $ms ms, conversations $(jq .conversations <<<"$body"), signals $sig"
  info "top 5: $(jq -c '[.items[:5][] | {label, count, previous, change_pct, signal}]' <<<"$body" 2>/dev/null)"
  mood=$(api "$TN" supervisor GET "/insights/mood$Q&time_zone=Asia/Dubai")
  info "mood: $(jq -c '{days: (.days | length), first: .days[0], last: .days[-1]}' <<<"$mood" 2>/dev/null)"
  if [ "$(code)" = 200 ] && [ "${n:-0}" -ge 10 ] && [ "$ms" -lt 2000 ] && jq -e '.items | all(has("signal") and has("previous"))' <<<"$body" >/dev/null &&
     jq -e '.days | length >= 28' <<<"$mood" >/dev/null; then
    pass topics "Northwind: $n topics with the previous period and a signal each in $ms ms; mood for $(jq '.days | length' <<<"$mood") days"
  else fail topics "code $(code) n=$n ms=$ms"; fi
}

check_managed() {
  local bad=() body
  seed "$KEY_A" 12 600; seed "$KEY_B" 6 600
  api "$TA" supervisor PUT "/insights/managed-topics/$(urlenc "$KEY_B")" '{"merged_into":"p2g billing question"}' >/dev/null
  [ "$(code)" = 403 ] || bad+=("supervisor changed a topic ($(code))")
  body=$(api "$TA" tenant_admin PUT "/insights/managed-topics/$(urlenc "$KEY_B")" '{"merged_into":"P2G Billing  Question"}')
  [ "$(code)" = 200 ] && jq -e '.merged_into == "p2g billing question"' <<<"$body" >/dev/null || bad+=("merge: $(code) $body")
  api "$TA" tenant_admin PUT "/insights/managed-topics/$(urlenc "$KEY_A")" '{"display_name":"Billing questions (test)"}' >/dev/null
  body=$(api "$TA" supervisor GET "/insights/topics$Q")
  local row; row=$(jq -c --arg k "$KEY_A" '.items[] | select(.key == $k) | {label, count, merged_from}' <<<"$body")
  info "after merge + rename: $row; merged topic listed alone: $(jq --arg k "$KEY_B" '[.items[] | select(.key == $k)] | length' <<<"$body")"
  jq -e '.label == "Billing questions (test)" and .count == 18 and .merged_from == ["p2g invoice copy"]' <<<"$row" >/dev/null || bad+=("row $row")
  api "$TA" tenant_admin DELETE "/insights/managed-topics/$(urlenc "$KEY_A")" >/dev/null
  body=$(api "$TA" supervisor GET "/insights/topics$Q")
  jq -e --arg a "$KEY_A" --arg b "$KEY_B" '([.items[] | select(.key == $a)][0].count == 12) and ([.items[] | select(.key == $b)][0].count == 6)' <<<"$body" >/dev/null ||
    bad+=("not restored")
  if [ ${#bad[@]} -eq 0 ]; then pass managed "admin merged and renamed a topic (18 = 12 + 6 under the new name); supervisor refused; putting it back restored both"
  else fail managed "${bad[*]}"; fi
}

check_surge() {
  local s_ins t0 found="" body waited
  s_ins=$(zc last-seq ZC_INSIGHT)
  seed "$SURGE" 15 6
  t0=$(date +%s)
  info "seeded 15 conversations about '$SURGE' in the last 6 minutes; waiting for conv-intel's check (every ${INSIGHT_TOPIC_CHECK_SECONDS:-300} s)"
  while [ $(( $(date +%s) - t0 )) -lt 370 ]; do
    # signals are listed by when they were raised, so the window ends after now
    body=$(api "$TA" supervisor GET "/insights/topic-signals?from=$(date -u -d '1 hour ago' +%FT%TZ | jq -Rr @uri)&to=$(date -u -d '+1 minute' +%FT%TZ | jq -Rr @uri)")
    found=$(jq -c --arg k "$SURGE" '[.items[] | select(.topic == $k)]' <<<"$body")
    [ "$(jq length <<<"$found")" -ge 1 ] && break
    sleep 10
  done
  waited=$(( $(date +%s) - t0 ))
  info "signals for the topic after ${waited} s: $found"
  zc collect ZC_INSIGHT "$s_ins" > "$WORK/ins.jsonl" 2>/dev/null
  local ev; ev=$(jq -c --arg k "$SURGE" 'select(.event.type == "zc.insight.topic_signal" and .event.data.topic == $k) | .event.data' "$WORK/ins.jsonl" | jq -sc .)
  info "events: $ev"
  if jq -e 'length == 1 and .[0].signal == "new_spike" and .[0].window_count == 15' <<<"$found" >/dev/null &&
     jq -e 'length == 1 and .[0].signal == "new_spike"' <<<"$ev" >/dev/null; then
    pass surge "a seeded surge (15 in the last hour, usually none) was flagged new_spike ${waited} s after it was in the data, once, and published"
  else fail surge "after ${waited} s: signals $found events $ev"; fi
}

check_isolation() {
  api "$TA" supervisor GET "/insights/topics$Q" >/dev/null; local own; own=$(code)
  curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(tok "$TG" supervisor zc-test-p2g)" "$CI/tenants/$TA/insights/topics$Q" > "$WORK/code"
  info "acme supervisor $own; globex supervisor on acme $(code)"
  [ "$own" = 200 ] && [ "$(code)" = 403 ] && pass isolation "another company's supervisor gets 403 on acme's topics" || fail isolation "own $own other $(code)"
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2g summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
