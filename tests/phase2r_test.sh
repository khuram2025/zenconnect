#!/usr/bin/env bash
# ZenConnect Phase 2r: coaching (build plan P2-17, migration 096) on a running stack, with a real recorded call.
# A scored conversation with a missed criterion is attached to a recorded acme call (synthetic scorecard and
# evaluation); temporary console users play supervisor, the agent of the call and another agent.
#   moment     the supervisor's moment list flags the missed criterion (label, evidence time, the agent); an
#              agent cannot list moments (403)
#   clip       the supervisor cuts 1-4 s of the call from the moment: 201, the moment becomes "clipped"; a clip
#              past the end of the call is refused (400)
#   audio      the agent of the call plays the clip: a WAV of exactly 3 s of the recording's format; a range
#              request gets 206; the other agent gets 403
#   share      shared with the other agent, they list it and can play it
#   plan       a plan for the agent with the clip and a task: the agent sees it and ticks the task; the other
#              agent cannot tick it (404); the supervisor completes it and a closed plan refuses ticks (409)
#   audit      coaching.clip.created/played/shared, plan.created, step.done and plan.updated rows name the person
#   isolation  the supervisor of acme gets 403/404 on another company's coaching paths
#   tests/phase2r_test.sh        all checks (in order; each builds on the one before)
# Run as the stack's owner (docker access). Signs in as the platform admin from secrets/web-admin-logins.txt
# (read by this script only) to create the temporary users; their passwords are random and never written down.
# Cleanup: the users, clips, plans, moments, the conversation, its evaluation and the scorecard. The call and its
# recording are not changed. Audit rows stay (the audit log is append-only).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p2r.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(moment clip audio share plan audit isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

TA=$(q "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(q "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
[ -n "$TA" ] && [ -n "$TG" ] || { echo "acme.local and globex.local are needed"; exit 1; }
# A recorded acme call of at least 5 s whose file is on disk and that no conversation uses, and an extension
# without a console user.
CALL=""
while read -r id path; do
  [ -n "$id" ] || continue
  "${DC[@]}" exec -T web-admin test -r "/recordings/${path#/var/lib/freeswitch/recordings/}" </dev/null && { CALL=$id; break; }
done <<<"$(q "SELECT c.call_uuid, c.recording_path FROM cdrs c WHERE c.tenant_id = '$TA' AND c.recording_path LIKE '%/acme.local/%'
  AND c.billsec >= 5 AND NOT EXISTS (SELECT 1 FROM insight_conversations i WHERE i.tenant_id = c.tenant_id AND i.call_id = c.call_uuid::text)
  ORDER BY c.start_stamp DESC LIMIT 30" | tr '|' ' ')"
SECS=$(q "SELECT billsec FROM cdrs WHERE call_uuid = '$CALL' ORDER BY id DESC LIMIT 1")
read -r SUBID EXT <<<"$(q "SELECT s.id, s.username FROM sip_subscribers s WHERE s.tenant_id = '$TA'
  AND NOT EXISTS (SELECT 1 FROM web_users w WHERE w.sip_subscriber_id = s.id) ORDER BY s.username LIMIT 1" | tr '|' ' ')"
[ -n "$CALL" ] || { echo "no recorded acme call of 5 s or more (run tests/phase1e_test.sh first)"; exit 1; }
[ -n "${EXT:-}" ] || { echo "no acme extension without a console user"; exit 1; }
info "call $CALL (${SECS}s), agent extension $EXT"

TAG="p2r$(date +%s)$RANDOM"
SC=""; SUP=""; AGENT=""; OTHER=""; CLIP=""; PLAN=""; MOMENT=""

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
newuser() {  # name role [subscriber id] -> prints the user id; signs the user in
  local pw email body c
  pw=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  email="$1.$TAG@acme.local"
  body=$(jq -nc --arg e "$email" --arg n "Coaching test $1" --arg r "$2" --arg p "$pw" --arg s "${3:-}" \
    '{email: $e, display_name: $n, roles: [$r], password: $p} + (if $s == "" then {} else {sip_subscriber_id: $s} end)')
  c=$(http admin POST "/tenants/$TA/users" "$body")
  [ "$c" = 201 ] || { echo "creating $1 failed ($c: $(cat "$WORK/out"))" >&2; return 1; }
  jq -r .id "$WORK/out"
  signin "$1" "$email" "$pw" || { echo "sign-in of $1 failed" >&2; return 1; }
}

cleanup() {
  sql >/dev/null 2>&1 <<SQL
DELETE FROM coach_plans WHERE tenant_id = '$TA' AND title LIKE '$TAG%';
DELETE FROM coach_clips WHERE tenant_id = '$TA' AND call_id = '$CALL';
DELETE FROM coach_moments WHERE tenant_id = '$TA' AND call_id = '$CALL';
DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id = '$CALL';
DELETE FROM insight_scorecards WHERE tenant_id = '$TA' AND name = '$TAG';
SQL
  local u c
  for u in "$SUP" "$AGENT" "$OTHER"; do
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
SUP=$(newuser sup supervisor) && AGENT=$(newuser agent agent "$SUBID") && OTHER=$(newuser other agent) || exit 1

# The scored conversation: one missed criterion with evidence at 3 s.
SC=$(sql <<SQL | tail -1
INSERT INTO insight_scorecards (tenant_id, name, is_default) VALUES ('$TA', '$TAG', false) RETURNING id;
SQL
)
sql >/dev/null <<SQL || { echo "setup failed"; exit 1; }
INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition) VALUES ('$TA', '$SC', 1,
  '{"name": "Coaching test", "pass_pct": 80, "sections": [{"id": "open", "name": "Opening", "weight": 1,
    "criteria": [{"id": "verify", "label": "Verified the caller''s identity", "method": "ai", "weight": 1}]}]}');
WITH conv AS (
  INSERT INTO insight_conversations (tenant_id, call_id, status, agent_extension, started_at)
  VALUES ('$TA', '$CALL', 'ended', '$EXT', now() - interval '10 minutes') RETURNING id)
INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version, agent_extension, score_pct, passed,
                                 auto_fail, needs_review, answers, sections)
SELECT '$TA', conv.id, '$SC', 1, '$EXT', 50, false, false, false,
  '[{"criterion_id": "verify", "value": "no", "score": 0, "source": "ai", "reason": "Account details before the identity check",
     "evidence": [{"at_ms": 3000, "quote": "your balance is"}]}]',
  '[{"id": "open", "name": "Opening", "score_pct": 50}]' FROM conv;
SQL

check_moment() {
  local i c m
  for ((i = 0; i < 35; i++)); do  # the list refreshes flags at most once a minute
    c=$(http sup GET "/tenants/$TA/coaching/moments?days=2&status=all")
    m=$(jq -c --arg call "$CALL" '[.items[] | select(.call_id == $call)] | first // empty' "$WORK/out" 2>/dev/null)
    [ -n "$m" ] && break; sleep 2
  done
  MOMENT=$(jq -r '.id // empty' <<<"$m")
  info "moment: $(jq -c '{kind, title, at_ms, status, recorded, agent: (.agent_user_id == "'"$AGENT"'")}' <<<"${m:-{\}}")"
  local ac; ac=$(http agent GET "/tenants/$TA/coaching/moments")
  if [ "$c" = 200 ] && [ -n "$MOMENT" ] && jq -e --arg a "$AGENT" '.kind == "missed" and .title == "Verified the caller'"'"'s identity"
       and .at_ms == 3000 and .agent_user_id == $a and .recorded == true and .status == "open"' <<<"$m" >/dev/null && [ "$ac" = 403 ]; then
    pass moment "missed criterion flagged with its label, evidence at 3 s and the agent; an agent gets $ac"
  else fail moment "list $c, moment ${m:-none}, agent $ac"; fi
}

check_clip() {
  local c late st
  late=$(http sup POST "/tenants/$TA/coaching/clips" "$(jq -nc --arg c "$CALL" --argjson s $(( (SECS + 2) * 1000 )) \
    '{call_id: $c, start_ms: $s, end_ms: ($s + 3000), title: "Too late"}')")
  c=$(http sup POST "/tenants/$TA/coaching/clips" "$(jq -nc --arg c "$CALL" --arg m "$MOMENT" \
    '{call_id: $c, moment_id: $m, start_ms: 1000, end_ms: 4000, title: "Identity check", note: "Listen for the order of questions"}')")
  CLIP=$(jq -r '.id // empty' "$WORK/out")
  st=$(q "SELECT status FROM coach_moments WHERE id = '$MOMENT'")
  if [ "$c" = 201 ] && [ -n "$CLIP" ] && [ "$st" = clipped ] && [ "$late" = 422 ]; then
    pass clip "1-4 s clip cut from the moment (201), moment $st; a clip past the end of the ${SECS}s call gets $late"
  else fail clip "clip $c ($(head -c 200 "$WORK/out")), moment $st, late $late"; fi
}

wavinfo() {  # file -> "<riff> <channels> <rate> <bits> <data bytes> <bytes per second>"
  python3 - "$1" <<'PY'
import struct, sys
b = open(sys.argv[1], "rb").read()
ok = b[:4] == b"RIFF" and b[8:12] == b"WAVE"
off, fmt, data = 12, None, None
while ok and off + 8 <= len(b):
    cid, size = b[off:off + 4], struct.unpack("<I", b[off + 4:off + 8])[0]
    if cid == b"fmt ": fmt = struct.unpack("<HHIIHH", b[off + 8:off + 24])
    if cid == b"data": data = size; break
    off += 8 + size + (size & 1)
if not ok or not fmt or data is None: print("bad"); sys.exit()
print("ok", fmt[1], fmt[2], fmt[5], data, fmt[3], len(b) - off - 8)
PY
}

check_audio() {
  local c r o info_
  c=$(curl -s -b "$WORK/agent.jar" -H 'X-Requested-With: zenconnect' -o "$WORK/clip.wav" -w '%{http_code}' "$WA/tenants/$TA/coaching/clips/$CLIP/audio")
  info_=$(wavinfo "$WORK/clip.wav")
  r=$(curl -s -b "$WORK/agent.jar" -H 'X-Requested-With: zenconnect' -H 'Range: bytes=0-99' -o /dev/null -w '%{http_code}' "$WA/tenants/$TA/coaching/clips/$CLIP/audio")
  o=$(http other GET "/tenants/$TA/coaching/clips/$CLIP/audio")
  info "clip WAV: $info_ (riff channels rate bits data bytes/s actual)"
  read -r ok ch rate bits data bps actual <<<"$info_"
  if [ "$c" = 200 ] && [ "$ok" = ok ] && [ "$data" = $(( bps * 3 )) ] && [ "$actual" = "$data" ] && [ "$r" = 206 ] && [ "$o" = 403 ]; then
    pass audio "the agent of the call hears exactly 3 s (${ch} ch, ${rate} Hz, ${bits} bit, $data bytes); range $r; the other agent gets $o"
  else fail audio "agent $c ($info_), range $r, other agent $o"; fi
}

check_share() {
  local c l p
  c=$(http sup POST "/tenants/$TA/coaching/clips/$CLIP/shares" "$(jq -nc --arg u "$OTHER" '{user_ids: [$u], note: "Good example"}')")
  l=$(http other GET "/tenants/$TA/coaching/clips"; echo -n " "; jq -r --arg k "$CLIP" '[.items[] | select(.id == $k)] | length' "$WORK/out")
  p=$(http other GET "/tenants/$TA/coaching/clips/$CLIP/audio")
  if [ "$c" = 200 ] && [ "$l" = "200 1" ] && [ "$p" = 200 ]; then
    pass share "shared with the other agent: listed ($l), plays ($p)"
  else fail share "share $c, list $l, play $p"; fi
}

check_plan() {
  local c seen task tick other done closed
  c=$(http sup POST "/tenants/$TA/coaching/plans" "$(jq -nc --arg a "$AGENT" --arg k "$CLIP" --arg t "$TAG identity checks" \
    '{agent_user_id: $a, title: $t, goal: "Verify every caller first", due_on: "2027-01-31",
      items: [{kind: "clip", clip_id: $k, text: "Listen to the identity check"}, {kind: "task", text: "Practise the opening with a team lead"}]}')")
  PLAN=$(jq -r '.id // empty' "$WORK/out"); task=$(jq -r '.items[1].id // empty' "$WORK/out")
  seen=$(http agent GET "/tenants/$TA/coaching/plans"; echo -n " "; jq -r --arg p "$PLAN" '[.items[] | select(.id == $p)] | length' "$WORK/out")
  other=$(http other POST "/tenants/$TA/coaching/plans/$PLAN/items/$task" '{"done": true}')
  tick=$(http agent POST "/tenants/$TA/coaching/plans/$PLAN/items/$task" '{"done": true}'; echo -n " "
    jq -r --arg a "$AGENT" '.items[1] | (.done_at != null and .done_by == $a)' "$WORK/out")
  done=$(http sup PATCH "/tenants/$TA/coaching/plans/$PLAN" '{"status": "completed"}'; echo -n " "; jq -r '.status' "$WORK/out")
  closed=$(http agent POST "/tenants/$TA/coaching/plans/$PLAN/items/$task" '{"done": false}')
  if [ "$c" = 201 ] && [ "$seen" = "200 1" ] && [ "$other" = 404 ] && [ "$tick" = "200 true" ] && [ "$done" = "200 completed" ] && [ "$closed" = 409 ]; then
    pass plan "plan (201) seen by the agent, task ticked by them; other agent $other; completed; tick on a closed plan $closed"
  else fail plan "create $c, seen $seen, other $other, tick $tick, complete $done, closed $closed"; fi
}

check_audit() {
  local got want
  got=$(q "SELECT string_agg(action || '@' || CASE actor_user_id::text WHEN '$SUP' THEN 'sup' WHEN '$AGENT' THEN 'agent'
      WHEN '$OTHER' THEN 'other' ELSE 'someone' END, ' ' ORDER BY id) FROM audit_log
    WHERE tenant_id = '$TA' AND (target IN ('coaching_clip:$CLIP', 'coaching_plan:$PLAN'))")
  info "audit: $got"
  want="coaching.clip.created@sup coaching.clip.played@agent coaching.clip.shared@sup coaching.clip.played@other coaching.plan.created@sup coaching.step.done@agent coaching.plan.updated@sup"
  if [ "$got" = "$want" ]; then pass audit "7 rows, each naming the person"
  else fail audit "want: $want"; fi
}

check_isolation() {
  local a b c d
  a=$(http sup GET "/tenants/$TG/coaching/moments")
  b=$(http sup GET "/tenants/$TG/coaching/clips/$CLIP/audio")
  c=$(http sup POST "/tenants/$TG/coaching/plans" "$(jq -nc --arg a "$AGENT" '{agent_user_id: $a, title: "x", items: [{kind: "task", text: "x"}]}')")
  d=$(http agent GET "/tenants/$TG/coaching/plans")
  if [[ $a =~ ^40[34]$ && $b =~ ^40[34]$ && $c =~ ^40[34]$ && $d =~ ^40[34]$ ]]; then
    pass isolation "another company's moments $a, clip audio $b, new plan $c, plans $d"
  else fail isolation "moments $a, audio $b, plan $c, plans $d"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "== Phase 2r summary"; printf '%s\n' "${SUMMARY[@]}"
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILED"
exit "$FAILED"
