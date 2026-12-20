#!/usr/bin/env bash
# ZenConnect Phase 9e: the Recordings library (Calls > Recordings) on a running stack. In a throwaway company (zz-p9e-*)
# that the test creates and deletes, with a stereo WAV it writes into the recordings volume and removes again;
# read only for every other company.
#   library   GET /tenants/:t/recordings/library lists the recorded calls newest first with agent, queue, mood, AI score,
#             summary, legal hold; filters (mood, score, flags, agent, words said with the matching line); deleted only on
#             request; an agent gets 403, signed out 401, another company 404
#   summary   GET .../recordings/library/summary totals the filtered set with its agents and topics
#   waveform  GET /tenants/:t/cdrs/:id/recording/peaks: two channels at the levels written, not audited as a playback;
#             an agent who was not on the call 403
#   console   /calls?view=recordings serves the console, and the built console has the new page
#   demo      when the Northwind demo company exists: its 30-day library and totals answer for the platform admin, in time
#   tests/phase9e_test.sh [check...]            all checks, or the ones named
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p9e.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WEB=http://127.0.0.1:8090
WA=$WEB/api/v1
NORTHWIND=4e4f5254-4857-4e44-8000-000000000001

ALL=(library summary waveform console demo)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
want() { local c; for c in "${CHECKS[@]}"; do [ "$c" = "$1" ] && return 0; done; return 1; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
G=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p9e$(date +%s)"
SIP="zz-p9e-${T:0:8}.test"
PW="Rl$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-9e"

PACE="$WORK/pace"; echo "0 $(date +%s)" > "$PACE"
pace() {
  local n t0; read -r n t0 < "$PACE"
  if [ "$n" -ge 8 ]; then
    local wait=$(( 62 - ($(date +%s) - t0) )); [ $wait -gt 0 ] && { info "(waiting ${wait}s for the sign-in limit)" >&2; sleep $wait; }
    n=0; t0=$(date +%s)
  fi
  [ "$n" -eq 0 ] && t0=$(date +%s)
  echo "$((n + 1)) $t0" > "$PACE"
}
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
fsx() { "${DC[@]}" exec -T freeswitch "$@"; }

cleanup() {
  fsx rm -rf "/var/lib/freeswitch/recordings/$SIP" </dev/null >/dev/null 2>&1
  for t in "$T" "$G"; do
    q "DELETE FROM web_users WHERE tenant_id = '$t'" >/dev/null
    q "DELETE FROM tenants WHERE id = '$t' AND slug LIKE 'zz-p9e-%'" >/dev/null || echo "could not delete test company $t"
  done
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id IN ('$T', '$G')")
  [ "$left" = 0 ] && echo "     test companies removed" || echo "     WARNING: test company left"
  unset PW
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

# ---- the test company: an admin, two agents, a queue, four recorded calls (one deleted) and one not recorded ----
q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p9e-${T:0:8}', 'Recordings test', '$SIP'),
     ('$G', 'zz-p9e-${G:0:8}', 'Recordings other', 'zz-p9e-${G:0:8}.test')" >/dev/null
ext() { http root POST "/tenants/$T/extensions" "$(jq -nc --arg e "$1" --arg n "$2" '{extension: $e, display_name: $n}')" >/dev/null; jq -r .id "$WORK/out"; }
E1=$(ext 7101 "P9e Alice"); E2=$(ext 7102 "P9e Bob")
user() {  # tenant email roles-json [sip id]
  http root POST "/tenants/$1/users" "$(jq -nc --arg e "$2" --arg p "$PW" --argjson r "$3" --arg s "${4:-}" \
    '{email: $e, display_name: ($e | split("@")[0]), roles: $r, password: $p} + (if $s == "" then {} else {sip_subscriber_id: $s} end)')"
}
[ "$(user "$T" "admin.$TAG@p9e.test" '["tenant_admin"]')" = 201 ] || { echo "could not create the admin"; exit 1; }
user "$T" "alice.$TAG@p9e.test" '["agent"]' "$E1" >/dev/null
user "$T" "bob.$TAG@p9e.test" '["agent"]' "$E2" >/dev/null
user "$G" "admin.$TAG@p9e-other.test" '["tenant_admin"]' >/dev/null
q "UPDATE web_users SET recording_playback_allowed = true WHERE tenant_id IN ('$T', '$G')" >/dev/null
Q=$(q "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$T', 'p9e', 'P9e support', '8099') RETURNING id")

DIR="/var/lib/freeswitch/recordings/$SIP/$(date -u +%Y%m%d)"
python3 - "$WORK/call.wav" <<'PY'
import struct, sys
rate, secs = 8000, 12
data = bytearray()
for i in range(rate * secs):
    s = 1 if i % 2 else -1
    data += struct.pack("<hh", int(s * 0.9 * 32767), int(s * 0.2 * 32767))  # customer loud, agent quiet
hdr = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 2, rate, rate * 4, 4, 16) + b"data" + struct.pack("<I", len(data))
open(sys.argv[1], "wb").write(hdr + bytes(data))
PY
fsx sh -c "mkdir -p '$DIR' && chmod 755 '/var/lib/freeswitch/recordings/$SIP' '$DIR' && cat > '$DIR/p9e.wav' && chmod 644 '$DIR/p9e.wav'" < "$WORK/call.wav"

SC=$(q "INSERT INTO insight_scorecards (tenant_id, name, is_default) VALUES ('$T', 'P9e', true) RETURNING id")
q "INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition) VALUES ('$T', '$SC', 1, '{\"name\":\"P9e\",\"sections\":[]}')" >/dev/null
call() {  # key minutes-ago caller ext secs path|'' sentiment|'' score|'' review summary reason lines-json rec-status|'' hold
  local uuid; uuid=$(python3 -c 'import uuid; print(uuid.uuid4())')
  local path=${6:+"'$6'"}; path=${path:-NULL}
  q "INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec, recording_path)
     VALUES ('$T', '$uuid', '$3', '+97145559000', now() - interval '$2 minutes', now() - interval '$2 minutes', now() - interval '$2 minutes' + interval '$5 seconds', $5, $5, $path);
     INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions, answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
     VALUES ('$T', '$uuid', 'inbound', '$3', 'Caller $1', '+97145559000', ARRAY['$4'], '$4', '$Q', now() - interval '$2 minutes', now() - interval '$2 minutes', now(), $5)" >/dev/null
  if [ -n "${13}" ]; then
    q "INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, channel_roles, channels, duration_sec, agent_extension, legal_hold, legal_hold_reason, deleted_at, deleted_reason)
       VALUES ('$T', '$uuid', '${6#/var/lib/freeswitch/recordings/}', '${13}', 'inbound', ARRAY['customer','agent'], 2, $5, '$4', ${14}, CASE WHEN ${14} THEN 'P9e case' END,
               CASE WHEN '${13}' = 'deleted' THEN now() END, CASE WHEN '${13}' = 'deleted' THEN 'manual' END)" >/dev/null
  fi
  if [ -n "$7" ]; then
    local conv; conv=$(q "INSERT INTO insight_conversations (tenant_id, call_id, status, agent_extension, direction, language, started_at, ended_at, customer_sentiment, post_call_status)
      VALUES ('$T', '$uuid', 'ended', '$4', 'inbound', 'en', now() - interval '$2 minutes', now(), $7, 'done') RETURNING id")
    q "INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, method, reason) VALUES ('$conv', '$T', '${10}', 'follow_up', 'model', '${11}');
       INSERT INTO insight_call_insights (tenant_id, conversation_id, agent_talk_ratio, reason, topics, method) VALUES ('$T', '$conv', 0.5, '${11}', ARRAY[lower('${11}')], 'rules');
       INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
         SELECT '$T', '$conv', ord::int, l->>0, l->>1, (ord::int - 1) * 3000, (ord::int - 1) * 3000 + 2500 FROM jsonb_array_elements('${12}'::jsonb) WITH ORDINALITY AS x(l, ord)" >/dev/null
    [ -n "$8" ] && q "INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version, agent_extension, score_pct, passed, auto_fail, needs_review, answers, sections)
       VALUES ('$T', '$conv', '$SC', 1, '$4', $8, $8 >= 80, false, $9, '[]', '[]')" >/dev/null
  fi
  echo "$uuid"
}
C_REFUND=$(call refund 300 +971500000001 7101 12 "$DIR/p9e.wav" -0.6 55 true "Customer chased a refund." "Refund status" '[["customer","I am still waiting for my refund"],["agent","Let me check that refund"]]' ready true)
C_SETUP=$(call setup 120 +971500000002 7102 240 "$DIR/setup.wav" 0.7 92 false "Customer set up a TV." "Product setup" '[["customer","The television shows no picture"]]' "" false)
C_GONE=$(call gone 60 +971500000003 7101 30 "$DIR/gone.wav" "" "" false "" "" "[]" deleted false)
C_PLAIN=$(call plain 30 +971500000004 7102 45 "$DIR/plain.wav" "" "" false "" "" "[]" "" false)
C_NONE=$(call none 20 +971500000005 7101 50 "" "" "" false "" "" "[]" "" false)
CDR_REFUND=$(q "SELECT id FROM cdrs WHERE call_uuid = '$C_REFUND'")

[ "$(login admin "admin.$TAG@p9e.test" "$PW")" = 200 ] || { echo "admin sign-in failed"; exit 1; }
[ "$(login alice "alice.$TAG@p9e.test" "$PW")" = 200 ] || { echo "alice sign-in failed"; exit 1; }
[ "$(login bob "bob.$TAG@p9e.test" "$PW")" = 200 ] || { echo "bob sign-in failed"; exit 1; }
[ "$(login other "admin.$TAG@p9e-other.test" "$PW")" = 200 ] || { echo "other admin sign-in failed"; exit 1; }
L="/tenants/$T/recordings/library"
ids() { http admin GET "$L?$1" >/dev/null; jq -r '[.items[].call_id] | join(",")' "$WORK/out"; }

if want library; then
  c=$(http admin GET "$L")
  got=$(jq -r '[.items[].call_id] | join(",")' "$WORK/out")
  [ "$c" = 200 ] && [ "$got" = "$C_PLAIN,$C_SETUP,$C_REFUND" ] && pass library "lists the three available recordings newest first" || fail library "list ($c): $got"
  r=$(jq -c --arg id "$C_REFUND" '.items[] | select(.call_id == $id) | [.agent.extension, .queue.name, .mood, .score_pct, .needs_review, .reason, .summary, .transcript, .recording.legal_hold, .recording.stereo, .cdr_id]' "$WORK/out")
  [ "$r" = "[\"7101\",\"P9e support\",\"negative\",55,true,\"Refund status\",\"Customer chased a refund.\",\"ready\",true,true,\"$CDR_REFUND\"]" ] \
    && pass library "a row carries agent, queue, mood, score, review flag, reason, summary, transcript and legal hold" || fail library "row: $r"
  [ "$(ids sentiment=negative)" = "$C_REFUND" ] && [ "$(ids score=high)" = "$C_SETUP" ] && [ "$(ids flag=legal_hold)" = "$C_REFUND" ] \
    && [ "$(ids flag=no_transcript)" = "$C_PLAIN" ] && [ "$(ids agent=7102)" = "$C_PLAIN,$C_SETUP" ] && [ "$(ids "queue=$Q&sort=longest")" = "$C_SETUP,$C_PLAIN,$C_REFUND" ] \
    && pass library "filters on mood, score, flags, agent, queue and sorts by length" || fail library "filters"
  http admin GET "$L?text=refund" >/dev/null
  m=$(jq -r '[(.items | map(.call_id) | join(",")), .items[0].match.text] | join("|")' "$WORK/out")
  [ "${m%%|*}" = "$C_REFUND" ] && [[ "$m" == *"«refund»"* ]] && pass library "\"words said\" finds the call and highlights the line" || fail library "text search: $m"
  [ "$(ids status=deleted)" = "$C_GONE" ] && [[ "$(ids status=all)" == *"$C_GONE"* ]] && [[ "$(ids "")" != *"$C_NONE"* ]] \
    && pass library "deleted recordings only on request, unrecorded calls never" || fail library "status filter"
  a=$(http alice GET "$L"); o=$(http other GET "$L"); rm -f "$WORK/anon.jar"; n=$(http anon GET "$L")
  [ "$a $o $n" = "403 404 401" ] && pass library "agent 403, other company 404, signed out 401" || fail library "access: $a $o $n"
  b=$(http admin GET "$L?direction=sideways")
  [ "$b" = 422 ] && pass library "an unknown filter value is refused (422)" || fail library "bad filter: $b"
fi

if want summary; then
  c=$(http admin GET "$L/summary")
  s=$(jq -c '[.recordings, .seconds, .transcribed, .scored, .avg_score_pct, .negative, .positive, .needs_review, .legal_hold, ([.agents[].extension] | join(",")), ([.topics[].label] | sort | join(","))]' "$WORK/out")
  [ "$c" = 200 ] && [ "$s" = '[3,297,2,2,73.5,1,1,1,1,"7102,7101","Product setup,Refund status"]' ] && pass summary "totals, agents and topics of the filtered set" || fail summary "($c) $s"
fi

if want waveform; then
  P="/tenants/$T/cdrs/$CDR_REFUND/recording/peaks?n=100"
  c=$(http admin GET "$P")
  w=$(jq -c '[.channels, .duration_sec, .buckets, (.peaks[0] | max), (.peaks[1] | max), (.channel_roles | join(","))]' "$WORK/out")
  [ "$c" = 200 ] && [ "$w" = '[2,12,100,90,20,"customer,agent"]' ] && pass waveform "two channels at the written levels, labelled customer and agent" || fail waveform "($c) $w"
  played=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND action = 'recording.played'")
  [ "$played" = 0 ] && pass waveform "drawing the waveform is not logged as a playback" || fail waveform "audited $played"
  a=$(http alice GET "$P"); b=$(http bob GET "$P")
  [ "$a $b" = "200 403" ] && pass waveform "the agent on the call may, another agent may not" || fail waveform "access: $a $b"
fi

if want console; then
  c=$(curl -s -m 30 -o "$WORK/index.html" -w '%{http_code}' "$WEB/calls?view=recordings")
  js=$(grep -o 'assets/[^"]*\.js' "$WORK/index.html" | head -1)
  found=0
  if [ -n "$js" ]; then
    for f in $(curl -s -m 30 "$WEB/$js" | grep -o 'assets/[A-Za-z0-9_-]*\.js' | sort -u) "$js"; do
      curl -s -m 30 "$WEB/${f#/}" | grep -q 'recording-library' && { found=1; break; }
    done
  fi
  [ "$c" = 200 ] && [ "$found" = 1 ] && pass console "/calls?view=recordings serves the console with the Recordings library" || fail console "page $c, library in bundle: $found"
fi

if want demo; then
  if [ "$(q "SELECT count(*) FROM tenants WHERE id = '$NORTHWIND'")" = 1 ]; then
    from=$(date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ); to=$(date -u -d 'tomorrow' +%Y-%m-%dT00:00:00Z)
    t0=$(date +%s%N); c=$(http root GET "/tenants/$NORTHWIND/recordings/library?from=$from&to=$to&limit=40"); t1=$(date +%s%N)
    n=$(jq '.items | length' "$WORK/out")
    c2=$(http root GET "/tenants/$NORTHWIND/recordings/library/summary?from=$from&to=$to"); t2=$(date +%s%N)
    total=$(jq '.recordings' "$WORK/out")
    info "Northwind 30 days: $total recordings; list $(( (t1 - t0) / 1000000 )) ms, totals $(( (t2 - t1) / 1000000 )) ms"
    [ "$c $c2" = "200 200" ] && [ "$n" -gt 0 ] && [ $(( (t1 - t0) / 1000000 )) -lt 3000 ] && [ $(( (t2 - t1) / 1000000 )) -lt 10000 ] \
      && pass demo "Northwind's 30-day library and totals answer in time" || fail demo "($c $c2) $n rows"
  else
    info "no Northwind demo company: skipped"
    pass demo "skipped (no Northwind)"
  fi
fi

echo
echo "Phase 9e summary:"
printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
