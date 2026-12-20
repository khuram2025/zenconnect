#!/usr/bin/env bash
# ZenConnect Phase 9g: the Team page, Teams-style (migrations 133-134, services/collab teams, channels, threads,
# Activity and Saved) on a running stack, through the console's /api/v1/svc/collab proxy. In throwaway companies
# (zz-p9g-*) that the test creates and deletes; read only for every other company.
#   schema    133 + 134 applied: collab_teams, collab_team_members, collab_saved with forced row-level security,
#             channel kind, thread_root / subject / priority on messages
#   teams     anyone can make a team (General made with it); a private team is hidden from others (404), a public one
#             can be found and joined; owners add people (they get every channel); older apps' chat list has no channels
#   channels  a member adds a channel; General can't be renamed or deleted; members can't delete channels (403)
#   threads   a post with a subject and importance; replies go under it and move it to the bottom of Posts; a reply to a
#             reply and a thread in a direct chat are refused (422); one post can be read on its own
#   activity  a mention and a reply in your thread show in Activity as unread until seen; Saved keeps a message
#   access    signed out 401, another company 404
#   console   /team serves the console, and the built console has the new rail
#   tests/phase9g_test.sh [check...]            all checks, or the ones named
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p9g.XXXXXX)
set -a; . "${ENV_FILE:-$COMPOSE_DIR/.env}"; set +a
LOGINS=${LOGINS:-$COMPOSE_DIR/secrets/web-admin-logins.txt}
WEB=${WEB:-http://127.0.0.1:8090}
WA=$WEB/api/v1

ALL=(schema teams channels threads activity access console)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
want() { local c; for c in "${CHECKS[@]}"; do [ "$c" = "$1" ] && return 0; done; return 1; }
# PSQL="psql <url>" runs the SQL without compose (a lab stack).
q() {
  if [ -n "${PSQL:-}" ]; then $PSQL -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null
  else "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; fi
}

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
G=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p9g$(date +%s)"
PW="Rl$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-9g"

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
C="/svc/collab/tenants/$T"
col() { http "$1" "$2" "$C/$3" "${4:-}"; }   # jar method path-under-company [json]
j() { jq -r "$1" "$WORK/out"; }

cleanup() {
  for t in "$T" "$G"; do
    q "DELETE FROM web_users WHERE tenant_id = '$t'" >/dev/null
    q "DELETE FROM tenants WHERE id = '$t' AND slug LIKE 'zz-p9g-%'" >/dev/null || echo "could not delete test company $t"
  done
  local left; left=$(q "SELECT (SELECT count(*) FROM tenants WHERE id IN ('$T', '$G')) + (SELECT count(*) FROM collab_teams WHERE tenant_id IN ('$T', '$G'))")
  [ "$left" = 0 ] && echo "     test companies removed" || echo "     WARNING: test data left"
  unset PW
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

if want schema; then
  s=$(q "SELECT string_agg(c.relname || ':' || (c.relrowsecurity AND c.relforcerowsecurity), ',' ORDER BY c.relname) FROM pg_class c
         WHERE c.relname IN ('collab_teams', 'collab_team_members', 'collab_saved') AND c.relkind = 'r'")
  [ "$s" = "collab_saved:true,collab_team_members:true,collab_teams:true" ] && pass schema "teams, members and saved tables with forced row-level security" || fail schema "tables: $s"
  cols=$(q "SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns
            WHERE table_name = 'collab_messages' AND column_name IN ('thread_root', 'bumped_seq', 'subject', 'priority')")
  kinds=$(q "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'collab_conversations_kind_check'")
  [ "$cols" = "bumped_seq,priority,subject,thread_root" ] && [[ "$kinds" == *channel* ]] && pass schema "messages carry thread, subject and importance; conversations can be channels" || fail schema "cols $cols kinds $kinds"
fi

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

# ---- two throwaway companies: an owner and two colleagues, and an admin elsewhere ----
q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p9g-${T:0:8}', 'Team chat test', 'zz-p9g-${T:0:8}.test'),
     ('$G', 'zz-p9g-${G:0:8}', 'Team chat other', 'zz-p9g-${G:0:8}.test')" >/dev/null
user() {  # tenant email roles-json -> id
  http root POST "/tenants/$1/users" "$(jq -nc --arg e "$2" --arg p "$PW" --argjson r "$3" '{email: $e, display_name: ($e | split("@")[0]), roles: $r, password: $p}')" >/dev/null
  j .id
}
OWNER=$(user "$T" "owner.$TAG@p9g.test" '["agent","tenant_admin"]')
AMY=$(user "$T" "amy.$TAG@p9g.test" '["agent"]')
BEN=$(user "$T" "ben.$TAG@p9g.test" '["agent"]')
user "$G" "admin.$TAG@p9g-other.test" '["tenant_admin"]' >/dev/null
for x in owner amy ben; do
  [ "$(login $x "$x.$TAG@p9g.test" "$PW")" = 200 ] || { echo "$x sign-in failed"; exit 1; }
done
[ "$(login other "admin.$TAG@p9g-other.test" "$PW")" = 200 ] || { echo "other admin sign-in failed"; exit 1; }

c=$(col owner POST teams "$(jq -nc --arg a "$AMY" '{name: "Care desk", description: "Front line", visibility: "public", color: "teal", user_ids: [$a]}')")
TEAM=$(j .id)
c2=$(col owner POST teams '{"name": "Leads", "visibility": "private", "color": "violet"}')
PRIV=$(j .id)
col owner GET "conversations?include_channels=true" >/dev/null
GENERAL=$(jq -r --arg t "$TEAM" '.items[] | select(.kind == "channel" and .team_id == $t and .is_general) | .id' "$WORK/out")

if want teams; then
  [ "$c $c2" = "201 201" ] && [ -n "$GENERAL" ] && pass teams "anyone can make a team; it gets a General channel" || fail teams "create $c $c2 general '$GENERAL'"
  a=$(col amy GET "teams/$PRIV"); b=$(col ben GET teams); bl=$(j '[.items[].name] | join(",")')
  d=$(col ben GET "teams?discover=true"); dl=$(j '[.items[] | select(.my_role == null) | .name] | join(",")')
  [ "$a" = 404 ] && [ "$b" = 200 ] && [ -z "$bl" ] && [ "$d" = 200 ] && [ "$dl" = "Care desk" ] \
    && pass teams "a private team is hidden (404); a public one can be found by people outside it" || fail teams "private $a, ben $b '$bl', discover $d '$dl'"
  jn=$(col ben POST "teams/$TEAM/join"); col ben GET "conversations?include_channels=true" >/dev/null
  inGeneral=$(jq -r --arg g "$GENERAL" '[.items[] | select(.id == $g)] | length' "$WORK/out")
  col ben GET conversations >/dev/null; plain=$(j '[.items[] | select(.kind == "channel")] | length')
  [ "$jn" = 200 ] && [ "$inGeneral" = 1 ] && [ "$plain" = 0 ] && pass teams "joining a public team adds its channels; older apps' chat list still has none" || fail teams "join $jn general $inGeneral plain $plain"
  ad=$(col amy POST "teams/$PRIV/members" "$(jq -nc --arg b "$BEN" '{user_ids: [$b]}')"); ao=$(col owner POST "teams/$PRIV/members" "$(jq -nc --arg b "$BEN" '{user_ids: [$b]}')")
  [ "$ad $ao" = "404 200" ] && pass teams "only the team's owners add people (outsider 404)" || fail teams "add members: $ad $ao"
fi

if want channels; then
  c=$(col amy POST "teams/$TEAM/channels" '{"name": "Escalations", "description": "Needs a supervisor"}'); CH=$(j .id)
  col ben GET "conversations?include_channels=true" >/dev/null; seen=$(jq -r --arg c "$CH" '[.items[] | select(.id == $c)] | length' "$WORK/out")
  [ "$c" = 201 ] && [ "$seen" = 1 ] && pass channels "a member adds a channel and every member of the team is in it" || fail channels "create $c seen $seen"
  r=$(col owner PATCH "conversations/$GENERAL" '{"title": "Lobby"}'); dg=$(col owner DELETE "conversations/$GENERAL"); dm=$(col amy DELETE "conversations/$CH")
  [ "$r $dg $dm" = "403 403 403" ] && pass channels "General keeps its name and can't be deleted; members can't delete channels" || fail channels "rename $r delete-general $dg member-delete $dm"
  d=$(col owner DELETE "conversations/$CH")
  [ "$d" = 204 ] && pass channels "the owner deletes a channel" || fail channels "owner delete $d"
fi

if want threads; then
  c=$(col amy POST "conversations/$GENERAL/messages" '{"subject": "Shift handover", "priority": "important", "body": "Billing queue is busy"}'); P1=$(j .id)
  col ben POST "conversations/$GENERAL/messages" '{"body": "Second post"}' >/dev/null
  r=$(col ben POST "conversations/$GENERAL/messages" "$(jq -nc --arg p "$P1" '{thread_root: $p, body: "On it"}')"); R1=$(j .id)
  col owner GET "conversations/$GENERAL/messages?posts=true&limit=10" >/dev/null
  last=$(j '[.items[] | select(.kind != "system")] | last | [.id, .subject, .priority, .thread.count] | @tsv')
  [ "$c $r" = "201 201" ] && [ "$last" = "$P1	Shift handover	important	1" ] \
    && pass threads "a post with subject and importance; a reply goes under it and moves it to the bottom" || fail threads "post $c reply $r last '$last'"
  col owner GET "conversations/$GENERAL/messages?thread=$P1" >/dev/null; th=$(j '[.items[].id] | join(",")')
  g=$(col owner GET "conversations/$GENERAL/messages/$P1"); gp=$(j .id)
  [ "$th" = "$R1" ] && [ "$g" = 200 ] && [ "$gp" = "$P1" ] && pass threads "the thread lists its replies; one post can be read on its own" || fail threads "thread '$th' get $g"
  rr=$(col amy POST "conversations/$GENERAL/messages" "$(jq -nc --arg p "$R1" '{thread_root: $p, body: "nested"}')")
  col owner POST conversations "$(jq -nc --arg a "$AMY" '{kind: "direct", user_ids: [$a]}')" >/dev/null; DM=$(j .id)
  dt=$(col owner POST "conversations/$DM/messages" '{"subject": "Hi", "body": "x"}')
  [ "$rr $dt" = "422 422" ] && pass threads "a reply to a reply and a subject in a direct chat are refused (422)" || fail threads "nested $rr direct $dt"
fi

if want activity; then
  col ben POST "conversations/$GENERAL/messages" "$(jq -nc --arg o "$OWNER" '{body: ("<@" + $o + "> can you check the rota?")}')" >/dev/null; M=$(j .id)
  col owner POST "conversations/$GENERAL/messages" '{"body": "My post"}' >/dev/null; MINE=$(j .id)
  col amy POST "conversations/$GENERAL/messages" "$(jq -nc --arg p "$MINE" '{thread_root: $p, body: "Replying to you"}')" >/dev/null
  a=$(col owner GET activity); types=$(j '[.items[] | select(.unread) | .type] | sort | join(",")'); un=$(j .unread)
  [ "$a" = 200 ] && [[ "$types" == *mention* ]] && [[ "$types" == *reply* ]] && [ "$un" -ge 2 ] \
    && pass activity "a mention and a reply to my post show in Activity as unread" || fail activity "($a) types '$types' unread $un"
  s=$(col owner POST activity/seen '{}'); col owner GET activity >/dev/null; un2=$(j .unread)
  { [ "$s" = 204 ] || [ "$s" = 200 ]; } && [ "$un2" = 0 ] && pass activity "marking Activity seen clears the count" || fail activity "seen $s unread $un2"
  sv=$(col owner PUT "conversations/$GENERAL/messages/$M/saved"); col owner GET saved >/dev/null; sl=$(j '[.items[].id] | join(",")')
  col amy GET saved >/dev/null; other=$(j '.items | length')
  [ "$sv" = 204 ] && [ "$sl" = "$M" ] && [ "$other" = 0 ] && pass activity "Saved keeps a message for that person only" || fail activity "save $sv list '$sl' amy $other"
fi

if want access; then
  rm -f "$WORK/anon.jar"; n=$(col anon GET teams); o=$(col other GET teams)
  { [ "$n $o" = "401 404" ] || [ "$n $o" = "401 403" ]; } && pass access "signed out 401, another company's admin refused ($o)" || fail access "anon $n other $o"
fi

if want console; then
  slug="zz-p9g-${T:0:8}"
  c=$(curl -s -m 30 -o "$WORK/index.html" -w '%{http_code}' "$WEB/$slug/team")
  js=$(grep -o 'assets/[^"]*\.js' "$WORK/index.html" | head -1)
  found=0
  if [ -n "$js" ]; then
    for f in $(curl -s -m 30 "$WEB/$js" | grep -o 'assets/[A-Za-z0-9_-]*\.js' | sort -u) "$js"; do
      curl -s -m 30 "$WEB/${f#/}" | grep -q 'team-rail' && { found=1; break; }
    done
  fi
  [ "$c" = 200 ] && [ "$found" = 1 ] && pass console "/team serves the console with the Teams-style rail" || fail console "page $c, rail in bundle: $found"
fi

echo
printf '%s\n' "${SUMMARY[@]}"
P=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); F=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^FAIL')
echo "phase9g: $P passed, $F failed"
exit $FAILED
