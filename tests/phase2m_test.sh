#!/usr/bin/env bash
# ZenConnect Phase 2m: wrap-up at hang-up (build plan P2-12, migration 080).
# Real conv-intel (mock AI: the draft is written from the transcript) and reporting; the calls are fed through
# conv-intel's API as the phone system would (segments, then end), so no phone line is used.
#   ready     a call about a double charge ends: the draft (summary, outcome from the company's list, contact
#             reason "billing") is there within 5 seconds of the end, measured by polling and by the database
#   agent     the call's agent gets the wrap-up with the company's outcome and reason lists; another agent of the
#             company does not (404); an unknown reason is refused (422)
#   confirm   the agent changes the reason and confirms: saved as edited; a second call accepted as drafted is
#             not edited; the reason reaches the conversation facts trigger path (checked in the database)
#   report    reporting's wrapups source (as a supervisor) matches the database for today: drafted, confirmed,
#             edited %, ready within 5 s %, by contact reason
#   isolation another company sees neither call
#   tests/phase2m_test.sh        all checks
# Tenant acme, agent = the first ACD agent with a web user (its extension is put on the calls; acme's agent is
# linked to an acme web user for the test when it has none, and unlinked at the end). The test calls (call ids
# p2m-*) are deleted at the end. Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
REP=http://127.0.0.1:8104/api/v1
WORK=$(mktemp -d /tmp/zen_p2m.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(ready agent confirm report isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud "${4:-conv-intel}"; }
api() {  # tid roles sub method path [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$4" -H "Authorization: Bearer $(tok "$1" "$2" "$3")" -H 'Content-Type: application/json' \
    ${6:+--data-binary "$6"} "$CI/tenants/$1$5" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }
now_ms() { date +%s%3N; }
RUN=$(date +%s)
SUP=00000000-0000-4000-8000-00000000002b

# The agent: an ACD agent with a web user, and the extension it answers on. When acme's agent has no web user,
# it is linked to one of acme's web users for the test and unlinked again at the end.
LINKED=""
agent_row() { admin_sql "SELECT a.user_id, s.username FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
  WHERE a.tenant_id = '$TA' AND a.user_id IS NOT NULL ORDER BY s.username LIMIT 1" | tr '|' ' '; }
read -r AGENT_USER EXT <<<"$(agent_row)"
if [ -z "${EXT:-}" ]; then
  LINKED=$(admin_sql "UPDATE acd_agents SET user_id = (SELECT id FROM web_users WHERE tenant_id = '$TA' ORDER BY created_at LIMIT 1)
    WHERE id = (SELECT id FROM acd_agents WHERE tenant_id = '$TA' AND user_id IS NULL ORDER BY id LIMIT 1) RETURNING id")
  read -r AGENT_USER EXT <<<"$(agent_row)"
fi
info "tenant acme=$TA agent extension=${EXT:-none}${LINKED:+ (linked to a web user for the test)}"
[ -n "${EXT:-}" ] || { echo "no ACD agent on acme"; exit 1; }

cleanup() {
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id LIKE 'p2m-%'" >/dev/null
  [ -n "$LINKED" ] && admin_sql "UPDATE acd_agents SET user_id = NULL WHERE id = '$LINKED'" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

send() {  # call_id then speaker|text pairs; ends the call and prints the end time (ms)
  local id=$1; shift
  local i=0 body
  for pair in "$@"; do
    body=$(jq -nc --arg s "${pair%%|*}" --arg t "${pair#*|}" --arg e "$EXT" --argjson i $i \
      '{speaker:$s, text:$t, lang:"en", start_ms:($i*3000), end_ms:($i*3000+2500)} +
       (if $i == 0 then {conversation:{channel:"voice", agent_extension:$e, queue_id:"support", direction:"inbound"}} else {} end)')
    api "$TA" tenant_admin service:pbx POST "/conversations/$id/segments" "$body" >/dev/null
    [ "$(code)" = 201 ] || { info "segment $id $i: $(code) $(cat "$WORK/body")" >&2; return 1; }
    i=$((i + 1))
  done
  now_ms
  api "$TA" tenant_admin service:pbx POST "/conversations/$id/end" >/dev/null
  [ "$(code)" = 204 ]
}
wait_draft() {  # call_id ended_ms -> ms until the draft was there (or "timeout")
  local t
  for _ in $(seq 1 100); do
    api "$TA" supervisor "$SUP" GET "/conversations/$1/wrap-up" > "$WORK/wu-$1.json"
    if [ "$(jq -r '.summary != null' "$WORK/wu-$1.json")" = true ]; then t=$(now_ms); echo $((t - $2)); return; fi
    sleep 0.1
  done
  echo timeout
}

C1="p2m-a-$RUN"; C2="p2m-b-$RUN"
check_ready() {
  local end1 end2 ms1 ms2 db
  end1=$(send "$C1" "agent|Thank you for calling, how can I help?" "customer|I was charged twice on my last invoice, the payment went out two times" \
    "agent|I'm sorry about that. I have refunded the duplicate charge, you will see it in three days." "customer|Great, thank you") || { fail ready "could not send call 1"; return; }
  ms1=$(wait_draft "$C1" "$end1")
  end2=$(send "$C2" "agent|Good morning, how can I help?" "customer|My order delivery is late, the parcel has not arrived" \
    "agent|I checked the tracking, the parcel will be delivered tomorrow." "customer|ok thanks") || { fail ready "could not send call 2"; return; }
  ms2=$(wait_draft "$C2" "$end2")
  db=$(admin_sql "SELECT round(max(ready_seconds)::numeric, 2) FROM rpt_wrapups WHERE tenant_id = '$TA' AND call_id IN ('$C1', '$C2')")
  info "draft ready after ${ms1} ms and ${ms2} ms (polled); database ready_seconds max ${db}"
  local s1 r1 d1 r2
  s1=$(jq -r '.summary.summary' "$WORK/wu-$C1.json"); r1=$(jq -r '.summary.reason' "$WORK/wu-$C1.json"); d1=$(jq -r '.summary.disposition' "$WORK/wu-$C1.json")
  r2=$(jq -r '.summary.reason' "$WORK/wu-$C2.json")
  info "call 1 draft: reason=$r1 outcome=$d1 text=$(head -c 120 <<<"$s1")"
  local bad=()
  [ "$ms1" != timeout ] && [ "$ms1" -le 5000 ] && [ "$ms2" != timeout ] && [ "$ms2" -le 5000 ] || bad+=("not within 5 s: $ms1 / $ms2 ms")
  awk -v d="${db:-99}" 'BEGIN{exit !(d <= 5)}' || bad+=("database ready_seconds $db")
  [ "$r1" = billing ] && [ "$r2" = delivery ] || bad+=("reasons $r1 / $r2")
  jq -e --arg d "$d1" '[.dispositions[].code] | index($d) != null' "$WORK/wu-$C1.json" >/dev/null || bad+=("outcome $d1 not in the list")
  if [ ${#bad[@]} -eq 0 ]; then pass ready "drafts ready ${ms1} ms and ${ms2} ms after the end (database max ${db} s); reasons billing and delivery from the company's list; outcome $d1"
  else fail ready "${bad[*]}"; fi
}

check_agent() {
  local bad=() other
  api "$TA" agent "$AGENT_USER" GET "/conversations/$C1/wrap-up" > "$WORK/agent.json"
  [ "$(code)" = 200 ] || bad+=("agent got $(code)")
  [ "$(jq '.dispositions | length' "$WORK/agent.json")" -ge 2 ] && [ "$(jq '.reasons | length' "$WORK/agent.json")" -ge 2 ] || bad+=("lists missing")
  other=$(admin_sql "SELECT gen_random_uuid()")
  api "$TA" agent "$other" GET "/conversations/$C1/wrap-up" >/dev/null
  [ "$(code)" = 404 ] || bad+=("another agent got $(code)")
  api "$TA" agent "$AGENT_USER" PATCH "/conversations/$C1/summary" '{"reason":"made_up"}' >/dev/null
  [ "$(code)" = 422 ] || bad+=("unknown reason $(code)")
  if [ ${#bad[@]} -eq 0 ]; then pass agent "the call's agent gets the draft with $(jq '.dispositions | length' "$WORK/agent.json") outcomes and $(jq '.reasons | length' "$WORK/agent.json") reasons; another agent 404; unknown reason 422"
  else fail agent "${bad[*]}"; fi
}

check_confirm() {
  local bad=() out
  out=$(api "$TA" agent "$AGENT_USER" PATCH "/conversations/$C1/summary" '{"reason":"other","status":"confirmed"}')
  [ "$(code)" = 200 ] && [ "$(jq -r '.edited' <<<"$out")" = true ] && [ "$(jq -r '.status' <<<"$out")" = confirmed ] || bad+=("edited confirm: $(code) $out")
  out=$(api "$TA" supervisor "$SUP" PATCH "/conversations/$C2/summary" '{"status":"confirmed"}')
  [ "$(code)" = 200 ] && [ "$(jq -r '.edited' <<<"$out")" = false ] || bad+=("accept as drafted: $(code) $out")
  [ "$(admin_sql "SELECT string_agg(coalesce(edited::text, 'null') || ':' || reason, ',' ORDER BY call_id) FROM rpt_wrapups WHERE tenant_id = '$TA' AND call_id IN ('$C1', '$C2')")" = "true:other,false:delivery" ] || bad+=("database rows")
  if [ ${#bad[@]} -eq 0 ]; then pass confirm "changed reason saved as edited; second call accepted as drafted (not edited)"
  else fail confirm "${bad[*]}"; fi
}

check_report() {
  local bad=() today body out sql t_d t_c t_e t_5 billing
  today=$(date -u +%F)
  body=$(jq -nc --arg d "$today" '{period: {from: $d, to: $d}, time_zone: "UTC", queries: [
    {key: "t", query: {metrics: ["wrapups_drafted", "wrapups_confirmed", "wrapup_edited_pct", "wrapup_ready_5s_pct"]}},
    {key: "r", query: {metrics: ["wrapups_drafted"], dimensions: ["contact_reason"]}}]}')
  out=$(curl -s -X POST -H "Authorization: Bearer $(tok "$TA" supervisor "$SUP" reporting)" -H 'Content-Type: application/json' \
    -d "$body" "$REP/tenants/$TA/reporting/query/batch")
  sql=$(admin_sql "SELECT count(*) FILTER (WHERE generated_at IS NOT NULL) || ' ' || count(*) FILTER (WHERE status = 'confirmed') || ' ' ||
      coalesce(round(100.0 * count(*) FILTER (WHERE edited) / NULLIF(count(*) FILTER (WHERE edited IS NOT NULL), 0), 1)::text, 'null') || ' ' ||
      coalesce(round(100.0 * count(*) FILTER (WHERE ready_seconds <= 5) / NULLIF(count(*) FILTER (WHERE ready_seconds IS NOT NULL), 0), 1)::text, 'null')
    FROM rpt_wrapups WHERE tenant_id = '$TA' AND at >= '$today' AND at < '$today'::date + 1")
  t_d=$(jq -r '.results[] | select(.key == "t") | .result.totals.wrapups_drafted' <<<"$out")
  t_c=$(jq -r '.results[] | select(.key == "t") | .result.totals.wrapups_confirmed' <<<"$out")
  t_e=$(jq -r '.results[] | select(.key == "t") | .result.totals.wrapup_edited_pct' <<<"$out")
  t_5=$(jq -r '.results[] | select(.key == "t") | .result.totals.wrapup_ready_5s_pct' <<<"$out")
  billing=$(jq -r '[.results[] | select(.key == "r") | .result.rows[] | select(.contact_reason == "other" or .contact_reason == "delivery")] | length' <<<"$out")
  info "report: drafted $t_d confirmed $t_c edited% $t_e within5s% $t_5 (database: $sql)"
  num() { [ "$1" = null ] && echo null || printf '%.1f' "$1"; }
  read -r s_d s_c s_e s_5 <<<"$sql"
  [ "$t_d" = "$s_d" ] && [ "$t_c" = "$s_c" ] && [ "$(num "$t_e")" = "$(num "$s_e")" ] && [ "$(num "$t_5")" = "$(num "$s_5")" ] || bad+=("totals differ: $(head -c 300 <<<"$out")")
  [ "${billing:-0}" -ge 2 ] || bad+=("by reason rows")
  if [ ${#bad[@]} -eq 0 ]; then pass report "wrapups source matches the database today (drafted $t_d, confirmed $t_c, edited $t_e%, within 5 s $t_5%); rows by contact reason"
  else fail report "${bad[*]}"; fi
}

check_isolation() {
  api "$TG" supervisor "$SUP" GET "/conversations/$C1/wrap-up" >/dev/null
  local c1; c1=$(code)
  api "$TG" supervisor "$SUP" GET "/conversations/$C2/wrap-up" >/dev/null
  if [ "$c1" = 404 ] && [ "$(code)" = 404 ]; then pass isolation "another company gets 404 for both calls"
  else fail isolation "globex got $c1 / $(code)"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo
echo "Phase 2m summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
