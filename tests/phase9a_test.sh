#!/usr/bin/env bash
# ZenConnect Phase 9a: the Live wallboard's board (GET /tenants/:tid/wallboard/board, services/web-admin) on a
# running stack, on the Northwind demo company. Read only.
#   access     signed out 401; the platform admin gets the board; an unknown view falls back to "all"
#   counts     today's counts match the stored conversations counted straight from the database for the same
#              window (a demo company replays the same weekday of its sample history; the board says which day):
#              all = calls + messaging conversations, Voice = calls, Messaging = messaging, AI agents = those an AI
#              agent took; the hours add up to the total; answered = AI agents + people
#   queues     the board lists the company's enabled queues by name with their goals; the queue rows never count
#              more than the totals; AI share is between 0 and 100
#   forecast   six months of history give a forecast for all 24 hours from at least 4 weeks
#   live       conversations in progress are well formed (who, channel, a start time in the last day, a known mood)
#   speed      each view answers within 3 s, the first time and again from the short cache
#   index      migration 127 is applied (chn_conversations_created_idx)
#   tests/phase9a_test.sh            all checks
#   tests/phase9a_test.sh counts     selected checks
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p9a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1
NW=4e4f5254-4857-4e44-8000-000000000001   # Northwind demo (deploy/demo/northwind_data.py)

ALL=(access counts queues forecast live speed index)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
board() {  # view -> body in $WORK/<view>.json, prints "status seconds"
  local t0 c; t0=$(date +%s%N)
  c=$(http root GET "/tenants/$NW/wallboard/board?view=$1")
  cp "$WORK/out" "$WORK/$1.json"
  echo "$c $(awk -v n="$(( ($(date +%s%N) - t0) / 1000000 ))" 'BEGIN { printf "%.2f", n / 1000 }')"
}
cleanup() {
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

[ "$(q "SELECT count(*) FROM tenants WHERE id = '$NW'")" = 1 ] || { echo "the Northwind demo company is needed (make demo)"; exit 1; }
pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(http root POST /auth/login "$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}')")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

# The first read of each view is timed (speed), and every check reads the same four answers.
declare -A FIRST=()
for v in all voice messaging ai; do FIRST[$v]=$(board "$v"); done

check_access() {
  local out nonsense
  out=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$WA/tenants/$NW/wallboard/board")
  nonsense=$(http root GET "/tenants/$NW/wallboard/board?view=nonsense"); nonsense+=" $(jq -r .view "$WORK/out")"
  info "signed out $out; platform admin ${FIRST[all]%% *}; view=nonsense $nonsense"
  [ "$out" = 401 ] && [ "${FIRST[all]%% *}" = 200 ] && [ "$nonsense" = "200 all" ] &&
    pass access "signed out 401, the platform admin gets the board, an unknown view is All queues" ||
    fail access "signed out $out, admin ${FIRST[all]%% *}, nonsense '$nonsense'"
}

# The window a view counted: from local midnight of the day it shows (the replayed day for a demo company)
# up to its own "at", moved back by the weeks it replays. Each view is counted for its own instant.
window() {  # view -> "from-sql|to-sql|day|tz|weeks"
  jq -r '"(\u0027\(.replay.date // .date)\u0027::timestamp AT TIME ZONE \u0027\(.time_zone)\u0027)|(\u0027\(.at)\u0027::timestamptz - make_interval(days => 7 * \(.replay.weeks // 0)))|\(.replay.date // .date)|\(.time_zone)|\(.replay.weeks // 0)"' "$WORK/$1.json"
}
calls() {  # view [ai] -> inbound calls in the view's window (those an AI agent took)
  local from to rest; IFS='|' read -r from to rest < <(window "$1")
  q "SELECT count(*) FROM rpt_conversations v WHERE v.tenant_id = '$NW' AND v.channel = 'voice' AND v.direction = 'inbound' AND v.started_at >= $from AND v.started_at < $to
     ${2:+AND EXISTS (SELECT 1 FROM rpt_conversation_segments s WHERE s.tenant_id = v.tenant_id AND s.conversation_id = v.conversation_id AND s.kind = 'ai')}"
}
chats() {  # view [ai] -> messaging conversations in the view's window (those an AI agent took)
  local from to rest; IFS='|' read -r from to rest < <(window "$1")
  q "SELECT count(*) FROM chn_conversations c WHERE c.tenant_id = '$NW' AND c.created_at >= $from AND c.created_at < $to
     ${2:+AND (c.bot_turns > 0 OR EXISTS (SELECT 1 FROM chn_ai_sessions a WHERE a.tenant_id = c.tenant_id AND a.conversation_id = c.id))}"
}

check_counts() {
  local from to day tz weeks all voice msg ai got want sums
  IFS='|' read -r from to day tz weeks < <(window all)
  all=$(( $(calls all) + $(chats all) )); voice=$(calls voice); msg=$(chats messaging); ai=$(( $(calls ai ai) + $(chats ai ai) ))
  got="$(jq -r .totals.offered "$WORK/all.json") $(jq -r .totals.offered "$WORK/voice.json") $(jq -r .totals.offered "$WORK/messaging.json") $(jq -r .totals.offered "$WORK/ai.json")"
  want="$all $voice $msg $ai"
  sums=$(jq -r '[(.hours | map(.ai + .people + .abandoned + .open) | add) == .totals.offered,
      .totals.answered == .totals.ai + .totals.people,
      .totals.offered == .totals.ai + .totals.people + .totals.abandoned + .totals.open] | all' "$WORK/all.json")
  info "$day ($tz), replaying $weeks week(s) back: board all/voice/messaging/AI $got; database $want; sums add up: $sums"
  if [ "$weeks" != 0 ]; then
    [ "$got" = "$want" ] && [ "$sums" = true ] && [ "$voice" -gt 0 ] &&
      pass counts "replayed $day: all $all, $voice calls, $msg messaging, AI agents took $ai, as stored; hours and outcomes add up" ||
      fail counts "board '$got' vs database '$want' (sums $sums)"
  else
    # A live day: conversations still being written may differ by a few between the board's read and this one.
    local a; a=$(jq -r .totals.offered "$WORK/all.json")
    [ "$sums" = true ] && [ $((a - all)) -ge -3 ] && [ $((a - all)) -le 3 ] &&
      pass counts "today: all $a against $all in the database (a live day); hours and outcomes add up" ||
      fail counts "board '$got' vs database '$want' (sums $sums)"
  fi
}

check_queues() {
  local names want over share goals
  want=$(q "SELECT string_agg(display_name, ', ' ORDER BY display_name COLLATE \"C\") FROM acd_queues WHERE tenant_id = '$NW' AND enabled")
  names=$(jq -r '[.queues[].display_name] | sort | join(", ")' "$WORK/all.json")
  over=$(jq -r '(.queues | map(.offered) | add) <= .totals.offered' "$WORK/all.json")
  share=$(jq -r '[.queues[] | (.ai_share_pct == null or (.ai_share_pct >= 0 and .ai_share_pct <= 100)) and .answered == .ai + .people] | all' "$WORK/all.json")
  goals=$(jq -r '[.queues[] | "\(.display_name) \(.goal_pct // "none")/\(.limit_pct // "none")"] | sort | join("; ")' "$WORK/all.json")
  local dbgoals; dbgoals=$(q "SELECT string_agg(display_name || ' ' || coalesce(service_level_goal_pct::float8::text, 'none') || '/' || coalesce(abandon_limit_pct::float8::text, 'none'), '; ' ORDER BY display_name COLLATE \"C\")
    FROM acd_queues WHERE tenant_id = '$NW' AND enabled")
  info "queues: $names"
  info "goal/limit: $goals"
  info "AI share per queue: $(jq -r '[.queues[] | "\(.display_name) \(.ai_share_pct // "-")%"] | join(", ")' "$WORK/all.json")"
  [ -n "$names" ] && [ "$names" = "$want" ] && [ "$goals" = "$dbgoals" ] && [ "$over" = true ] && [ "$share" = true ] &&
    pass queues "the company's enabled queues with their own goals; rows within the totals; AI share 0 to 100" ||
    fail queues "names '$names' vs '$want'; goals '$goals' vs '$dbgoals'; within totals $over; shares $share"
}

check_forecast() {
  local f hours
  f=$(jq -c .forecast "$WORK/all.json")
  hours=$(jq -r '[.hours[] | select(.forecast != null and .forecast >= 0)] | length' "$WORK/all.json")
  info "forecast $f; hours with a forecast: $hours"
  [ "$(jq -r '.forecast.available and .forecast.weeks_used >= 4 and .forecast.total > 0' "$WORK/all.json")" = true ] && [ "$hours" = 24 ] &&
    pass forecast "a forecast for all 24 hours from $(jq -r .forecast.weeks_used "$WORK/all.json") weeks ($(jq -r .forecast.total "$WORK/all.json") conversations expected today)" ||
    fail forecast "$f, $hours hours"
}

check_live() {
  local ok n
  n=$(jq -r '(.ai_live | length) + (.people_live | length)' "$WORK/all.json")
  ok=$(jq -r --argjson now "$(date +%s)" '[(.ai_live + .people_live)[] |
      (.handler | type == "string" and length > 0) and (.channel | type == "string") and (.kind == "ai" or .kind == "agent")
      and (.mood == null or .mood == "positive" or .mood == "neutral" or .mood == "at_risk")
      and ((.started_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) as $t | $t <= $now + 60 and $t > $now - 86400)] | all' "$WORK/all.json")
  info "$n conversations in progress: $(jq -r '[(.ai_live + .people_live)[] | "\(.handler) (\(.channel), \(.queue // "no queue"), \(.mood // "no reading"))"] | .[0:6] | join("; ")' "$WORK/all.json")"
  info "AI agents today: $(jq -c .ai_agents "$WORK/all.json")"
  [ "$ok" = true ] &&
    pass live "$n conversations in progress, each with who has it, its channel, a start in the last day and a known mood" ||
    fail live "a live conversation is malformed: $(jq -c '(.ai_live + .people_live)[0:3]' "$WORK/all.json")"
}

check_speed() {
  local v slow="" line again
  for v in all voice messaging ai; do
    again=$(board "$v")
    line+="$v ${FIRST[$v]#* } s then ${again#* } s; "
    awk -v a="${FIRST[$v]#* }" -v b="${again#* }" 'BEGIN { exit !(a < 3 && b < 3) }' || slow+="$v "
    [ "${again%% *}" = 200 ] || slow+="$v(${again%% *}) "
  done
  info "$line"
  [ -z "$slow" ] && pass speed "every view within 3 s (${line%; })" || fail speed "slow or failing: $slow"
}

check_index() {
  local n; n=$(q "SELECT count(*) FROM pg_indexes WHERE tablename = 'chn_conversations' AND indexname = 'chn_conversations_created_idx'")
  [ "$n" = 1 ] && pass index "migration 127 applied (chn_conversations_created_idx)" || fail index "chn_conversations_created_idx is missing: apply migration 127"
}

for c in "${CHECKS[@]}"; do
  case $c in
    access) check_access ;; counts) check_counts ;; queues) check_queues ;; forecast) check_forecast ;;
    live) check_live ;; speed) check_speed ;; index) check_index ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 9a SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
