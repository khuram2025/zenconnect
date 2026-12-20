#!/usr/bin/env bash
# ZenConnect Phase 4a: AI agents in messaging and the Inbox (build plan P4-03, P4-04, P4-05, P4-07; migrations
# 088 and 089; ADR 0030) on a running stack. Real channels, AI gateway (mock model), integrations (sandbox
# connector) and web-admin; the website visitor is simulated with curl against the public widget API.
#   registry  a registry agent published in the console answers web chat: its greeting, then its answer
#   action    "create_booking ..." -> the agent asks the customer first (step needs_confirmation, nothing run);
#             "yes" -> integrations runs it on the sandbox with the gateway's grant (step done with run id)
#   audit     every source and action in the conversation's AI panel has its audit row (ai.chat.*, same step id)
#   resolve   "end_conversation" -> the AI closes it: resolved_by ai, inbox chip "AI resolved", stats count it
#   pause     a supervisor typing pauses the AI within 1 s; while paused the AI does not answer; take over,
#             a person's reply, release back to the AI, and the AI answers again
#   inbox     list chips, header numbers, and the live stream delivers a new customer message within 1 s
#   access    an agent cannot take over or see AI conversations; another company sees none of them
#   tests/phase4a_test.sh        all checks (in order; resolve and pause build on registry)
# Email drafts (P4-05) need a mailbox: covered by services/channels itest (TestAIAgent, IMAP/SMTP stand-ins).
# Tenant acme. Creates or re-enables the chat account "Phase 4a chat" and publishes the AI agent zz_p4a_chat; at the
# end the account is disabled, the agent archived and the sandbox connection removed (conversations and audit rows
# stay as synthetic acme history). Needs AI_GATEWAY_ENABLE_MOCK_PROVIDER=1, the compose settings
# CHANNELS_INTEGRATIONS_URL and channels in integrations' AUTH_JWKS_DIR_ONLY (ADR 0030 s7). Signs in as the platform admin from
# secrets/web-admin-logins.txt (read by this script only). Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p4a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
CH=http://127.0.0.1:8106
WA=http://127.0.0.1:8090/api/v1
INT=http://127.0.0.1:8095/api/v1

ALL=(registry action audit resolve pause inbox access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
ms() { date +%s%3N; }

TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${4:-$TA}" -sub "$3" -roles "$1" -aud "$2"; }
SUP_ID=00000000-0000-4000-8000-0000000004a1
SUP=$(tok tenant_admin,supervisor channels "$SUP_ID")
AGENT=$(tok agent channels 00000000-0000-4000-8000-0000000004a2)
chapi() {  # method path [body] [token] [tenant] -> body
  curl -s -X "$1" -H "Authorization: Bearer ${4:-$SUP}" -H 'Content-Type: application/json' ${3:+-d "$3"} "$CH/api/v1/tenants/${5:-$TA}$2"
}
chcode() {  # method path token -> status
  curl -s -o /dev/null -w '%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' -d '{}' "$CH/api/v1/tenants/$TA$2"
}
visitor() {  # key token text [conversation] -> body
  jq -nc --arg t "$3" --arg c "${4:-}" '{text: $t} + (if $c == "" then {} else {conversation_id: $c} end)' |
    curl -s -X POST -H "Authorization: Bearer $2" -H 'Content-Type: application/json' --data-binary @- "$CH/public/v1/widgets/$1/messages"
}
session() { curl -s -X POST -H 'Content-Type: application/json' -d '{}' "$CH/public/v1/widgets/$1/sessions" | jq -r '.token // empty'; }
messages() { chapi GET "/conversations/$1/messages?limit=200" | jq -c '[.items[]? | {author, text, ai: (.content.ai.agent_id // null)}]'; }
bot_n() { messages "$1" | jq '[.[] | select(.author == "bot" and .ai != null)] | length'; }
panel() { chapi GET "/conversations/$1/ai"; }
wait_for() {  # seconds command... (true when the command succeeds)
  local s=$1; shift; local i; for ((i = 0; i < s * 4; i++)); do "$@" && return 0; sleep 0.25; done; return 1
}
bot_more() { [ "$(bot_n "$1")" -gt "$2" ]; }
said() { messages "$1" | jq -e --arg s "$2" 'any(.[]; .author == "bot" and (.text | contains($s)))' >/dev/null; }

# ---- console sign-in (registry publish) ----
JAR="$WORK/jar"
console() {  # method path [json] -> status; body in $WORK/out.json
  curl -s -X "$1" -b "$JAR" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out.json" -w '%{http_code}' ${3:+--data-binary "$3"} "$WA/tenants/$TA$2"
}
pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
code=$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}' |
  curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' --data-binary @- "$WA/auth/login")
unset pw
[ "$code" = 200 ] || { echo "platform admin sign-in failed ($code)"; exit 1; }

AID=zz_p4a_chat
QUEUE=$(admin_sql "SELECT name FROM acd_queues WHERE tenant_id = '$TA' ORDER BY name LIMIT 1")
[ -n "$QUEUE" ] || { echo "acme has no ACD queue"; exit 1; }
DEF=$(jq -nc --arg q "$QUEUE" '{name: "Phase 4a assistant", profile: "appliance", instructions: "Synthetic messaging test agent.",
  languages: ["en", "ar"], default_language: "en",
  greeting: {en: "Hello, I am the phase 4a assistant.", ar: "مرحبا، أنا مساعد اختبار المرحلة 4a."},
  tools: [{name: "create_booking", description: "Book a visit for the customer.",
           parameters: {type: "object", properties: {customer_phone: {type: "string"}, service: {type: "string"}, start: {type: "string"}},
                        required: ["customer_phone", "service", "start"]},
           executor: {type: "integration", tool: "create_booking"}}],
  handoff: {queue: $q}}')

ACCOUNT=""; CONN=""
INTADMIN=$(tok tenant_admin integrations zc-test-admin)
cleanup() {
  [ -n "$ACCOUNT" ] && chapi PATCH "/channel_accounts/$ACCOUNT" '{"enabled":false}' >/dev/null
  console POST "/ai-agents/$AID/archive" '{}' >/dev/null 2>&1
  [ -n "$CONN" ] && curl -s -o /dev/null -X DELETE -H "Authorization: Bearer $INTADMIN" "$INT/tenants/$TA/integrations/connections/$CONN"
  [ -n "${STREAM_PID:-}" ] && kill "$STREAM_PID" 2>/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

# ---- setup: agent published, sandbox connection, chat account ----
c=$(console GET "/ai-agents/$AID")
if [ "$c" = 404 ]; then c=$(console POST /ai-agents "$(jq -nc --arg a "$AID" --argjson d "$DEF" '{agent_id: $a, definition: $d, note: "phase 4a"}')")
else c=$(console PUT "/ai-agents/$AID/draft" "$(jq -nc --argjson d "$DEF" '{definition: $d, note: "phase 4a"}')"); fi
p=$(console POST "/ai-agents/$AID/publish" '{}')
[ "$p" = 200 ] || { echo "publish failed: $c/$p $(cat "$WORK/out.json")"; exit 1; }
CONN=$(curl -s -X POST -H "Authorization: Bearer $INTADMIN" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
  -d "{\"connector\":\"sandbox\",\"name\":\"p4a sandbox $$\",\"config\":{}}" "$INT/tenants/$TA/integrations/connections" | jq -r '.id // empty')
CFG=$(jq -nc --arg a "$AID" --arg q "$QUEUE" '{queue_name: $q, bot: {enabled: true, agent_id: $a, max_turns: 20}}')
ACCOUNT=$(chapi GET /channel_accounts | jq -r '.items[]? | select(.name == "Phase 4a chat") | .id' | head -1)
if [ -n "$ACCOUNT" ]; then A=$(chapi PATCH "/channel_accounts/$ACCOUNT" "{\"enabled\":true,\"config\":$CFG}")
else A=$(chapi POST /channel_accounts "{\"kind\":\"chat\",\"name\":\"Phase 4a chat\",\"config\":$CFG}"); ACCOUNT=$(jq -r '.id // empty' <<<"$A"); fi
KEY=$(jq -r '.public_key // empty' <<<"$A")
info "tenant acme=$TA account=${ACCOUNT:-none} agent=$AID queue=$QUEUE sandbox=${CONN:-none}"
[ -n "$KEY" ] || { echo "no chat account: $A"; exit 1; }
sleep 1  # the registry reaches channels through the NATS bucket

CONV=""; VT=""
check_registry() {
  VT=$(session "$KEY"); CONV=$(visitor "$KEY" "$VT" "Hello there" | jq -r '.conversation_id // empty')
  if wait_for 15 said "$CONV" "phase 4a assistant" && wait_for 15 bot_more "$CONV" 0; then
    local s; s=$(panel "$CONV" | jq -c '.session | {agent_id, agent_version, state, language}')
    info "session $s"
    if jq -e --arg a "$AID" '.agent_id == $a and .state == "active"' <<<"$s" >/dev/null; then pass registry "published agent greets and answers web chat ($(bot_n "$CONV") AI answer)"
    else fail registry "session $s"; fi
  else fail registry "no greeting or answer: $(messages "$CONV")"; fi
}

check_action() {
  [ -n "$CONV" ] || check_registry
  local before; before=$(bot_n "$CONV")
  visitor "$KEY" "$VT" "please create_booking +99955500123 cleaning 2027-01-10T10:00:00Z" "$CONV" >/dev/null
  wait_for 15 said "$CONV" "Reply YES" || { fail action "no confirmation question: $(messages "$CONV")"; return; }
  local p1; p1=$(panel "$CONV" | jq -c '[.steps[] | select(.tool == "create_booking") | .status]')
  visitor "$KEY" "$VT" "yes" "$CONV" >/dev/null
  wait_for 20 bash -c "curl -s -H 'Authorization: Bearer $SUP' '$CH/api/v1/tenants/$TA/conversations/$CONV/ai' | jq -e '[.steps[] | select(.tool == \"create_booking\" and .status == \"done\")] | length > 0' >/dev/null"
  local st; st=$(panel "$CONV" | jq -c '[.steps[] | select(.tool == "create_booking") | {status, system, run_id, grant_id}]')
  info "before yes $p1; after $st"
  local runs; runs=$(admin_sql "SELECT count(*) FROM integration_action_runs WHERE tenant_id = '$TA' AND conversation_id = '$CONV'" 2>/dev/null || echo "?")
  if jq -e 'any(.[]; .status == "done" and (.run_id // "") != "")' <<<"$st" >/dev/null && [ "$p1" = '["needs_confirmation"]' ]; then
    pass action "asked first, then ran on the sandbox after yes (integrations runs for this conversation: $runs)"
  else fail action "steps $st runs=$runs messages $(messages "$CONV" | jq -c '.[-3:]')"; fi
}

check_audit() {
  [ -n "$CONV" ] || check_registry
  local steps missing=0 n=0 id step
  steps=$(panel "$CONV" | jq -r '.steps[] | select(.kind != "control") | "\(.audit_id) \(.id)"')
  while read -r id step; do
    [ -z "$id" ] && continue
    n=$((n + 1))
    local row; row=$(admin_sql "SELECT action || ' ' || target || ' ' || (detail->>'step_id') FROM audit_log WHERE id = $id AND tenant_id = '$TA'")
    [[ "$row" == "ai.chat."*" conversation/$CONV $step" ]] || { missing=$((missing + 1)); info "audit $id: '$row'"; }
  done <<<"$steps"
  if [ "$n" -gt 0 ] && [ "$missing" = 0 ]; then pass audit "$n source/action step(s), each backed by its audit row"
  else fail audit "$missing of $n steps without a matching audit row"; fi
}

check_resolve() {
  [ -n "$CONV" ] || check_registry
  visitor "$KEY" "$VT" "thanks, please end_conversation" "$CONV" >/dev/null
  wait_for 15 bash -c "[ \"\$(curl -s -H 'Authorization: Bearer $SUP' '$CH/api/v1/tenants/$TA/conversations/$CONV' | jq -r .status)\" = closed ]"
  local c chip st
  c=$(chapi GET "/conversations/$CONV" | jq -c '{status, close_reason, resolved_by}')
  chip=$(chapi GET "/inbox?view=closed&limit=200" | jq -r --arg c "$CONV" '[.items[] | select(.id == $c) | .chip.kind] | first // "missing"')
  st=$(chapi GET "/inbox/stats?tz=Asia/Dubai" | jq -c '{ai_resolved_today, closed_today, ai_resolved_pct}')
  info "$c chip=$chip stats=$st"
  if jq -e '.status == "closed" and .resolved_by == "ai"' <<<"$c" >/dev/null && [ "$chip" = ai_resolved ] && jq -e '.ai_resolved_today >= 1' <<<"$st" >/dev/null; then
    pass resolve "closed by the AI, resolved by AI, chip and today's numbers agree"
  else fail resolve "$c chip=$chip stats=$st"; fi
}

check_pause() {
  local vt cv; vt=$(session "$KEY"); cv=$(visitor "$KEY" "$vt" "Hi, a question" | jq -r '.conversation_id // empty')
  wait_for 15 bot_more "$cv" 0 || { fail pause "no first answer"; return; }
  local t0 t1 state n
  t0=$(ms); chcode POST "/conversations/$cv/typing" "$SUP" >/dev/null
  state=$(panel "$cv" | jq -r '.session.state'); t1=$(ms)
  n=$(bot_n "$cv"); visitor "$KEY" "$vt" "are you there?" "$cv" >/dev/null; sleep 3
  local quiet=$([ "$(bot_n "$cv")" = "$n" ] && echo yes || echo no)
  local take rel after
  take=$(chcode POST "/conversations/$cv/takeover" "$SUP")
  chapi POST "/conversations/$cv/messages" '{"text":"Hi, a person here."}' >/dev/null
  rel=$(chcode POST "/conversations/$cv/release" "$SUP")
  n=$(bot_n "$cv"); visitor "$KEY" "$vt" "one more question" "$cv" >/dev/null
  wait_for 15 bot_more "$cv" "$n" && after=yes || after=no
  info "paused=$state in $((t1 - t0)) ms, quiet while paused=$quiet, takeover=$take release=$rel answers after release=$after"
  if [ "$state" = paused ] && [ $((t1 - t0)) -lt 1000 ] && [ "$quiet" = yes ] && [ "$take" = 200 ] && [ "$rel" = 200 ] && [ "$after" = yes ]; then
    pass pause "AI paused $((t1 - t0)) ms after typing, silent while paused; take over, reply, release, AI answers again"
  else fail pause "state=$state quiet=$quiet takeover=$take release=$rel after=$after"; fi
  chapi POST "/conversations/$cv/takeover" '{}' >/dev/null; chapi POST "/conversations/$cv/close" '{}' >/dev/null
}

check_inbox() {
  curl -sN -H "Authorization: Bearer $SUP" "$CH/api/v1/tenants/$TA/inbox/stream" > "$WORK/stream.txt" & STREAM_PID=$!
  sleep 1
  local vt cv t0 t1=""; vt=$(session "$KEY")
  t0=$(ms); cv=$(visitor "$KEY" "$vt" "Live inbox check" | jq -r '.conversation_id // empty')
  for _ in $(seq 1 40); do grep -q "\"conversation_id\":\"$cv\"" "$WORK/stream.txt" && { t1=$(ms); break; }; sleep 0.05; done
  kill "$STREAM_PID" 2>/dev/null; STREAM_PID=""
  wait_for 15 bot_more "$cv" 0
  local row st; row=$(chapi GET "/inbox?view=all" | jq -c --arg c "$cv" '[.items[] | select(.id == $c) | {chip: .chip.kind, agent: .ai.agent_id, preview: .preview.text}] | first')
  st=$(chapi GET "/inbox/stats" | jq -c '{open, needs_person, with_ai, first_reply_seconds}')
  info "row $row stats $st stream $([ -n "$t1" ] && echo "$((t1 - t0)) ms" || echo none)"
  if [ -n "$t1" ] && [ $((t1 - t0)) -lt 1000 ] && jq -e '.chip | test("^ai_")' <<<"$row" >/dev/null && jq -e '.with_ai >= 1' <<<"$st" >/dev/null; then
    pass inbox "new message on the live stream in $((t1 - t0)) ms; row chip $(jq -r .chip <<<"$row"); header numbers present"
  else fail inbox "row=$row stats=$st stream=${t1:-none}"; fi
  chapi POST "/conversations/$cv/takeover" '{}' >/dev/null; chapi POST "/conversations/$cv/close" '{}' >/dev/null
}

check_access() {
  local vt cv; vt=$(session "$KEY"); cv=$(visitor "$KEY" "$vt" "Access check" | jq -r '.conversation_id // empty')
  wait_for 15 bot_more "$cv" 0
  local take seen globex panel_code
  take=$(chcode POST "/conversations/$cv/takeover" "$AGENT")
  seen=$(chapi GET "/inbox?view=all" "" "$AGENT" | jq --arg c "$cv" '[.items[]? | select(.id == $c)] | length')
  panel_code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $AGENT" "$CH/api/v1/tenants/$TA/conversations/$cv/ai")
  globex=$(chapi GET "/inbox?view=all&limit=200" "" "$(tok tenant_admin,supervisor channels "$SUP_ID" "$TG")" "$TG" | jq --arg c "$cv" '[.items[]? | select(.id == $c)] | length')
  info "agent takeover=$take agent sees=$seen agent panel=$panel_code globex sees=$globex"
  if [ "$take" = 403 ] && [ "$seen" = 0 ] && [ "$panel_code" = 404 ] && [ "$globex" = 0 ]; then pass access "agents cannot take over or see AI conversations; globex sees none"
  else fail access "takeover=$take seen=$seen panel=$panel_code globex=$globex"; fi
  chapi POST "/conversations/$cv/takeover" '{}' >/dev/null; chapi POST "/conversations/$cv/close" '{}' >/dev/null
}

for c in "${CHECKS[@]}"; do
  case "$c" in
    registry|action|audit|resolve|pause|inbox|access) "check_$c" ;;
    *) echo "unknown check $c (one of ${ALL[*]})"; exit 2 ;;
  esac
done
echo; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
