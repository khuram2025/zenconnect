#!/usr/bin/env bash
# ZenConnect Phase 6p: a company admin sets a person's sign-in password (console "Add user" password field and
# "Set password", routes/users.ts), on a running stack, in a throwaway company (zz-p6p-*) the test creates and deletes.
#   create     add a person with extension 301 and a typed 5-character password; they sign in by e-mail
#   extension  the same password signs in by company code + extension; a wrong one is refused
#   set        Set password with a typed one: old password refused, new one works by e-mail and by extension; audited
#   short      4 characters are refused on Set password and on Add user (password field)
#   generate   nothing typed still generates a password
#   tests/phase6p_test.sh [check...]
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6p.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(create extension set short generate)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6p$(date +%s)"
DOM="zz-p6p.test"
PW="Rl$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-8m"

# Sign-ins are limited to 10 a minute per address: pace them (count kept in a file; logins run inside $(...)).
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


cleanup() {
  q "DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM sip_subscribers WHERE tenant_id = '$T'" >/dev/null || echo "could not delete test extensions"
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6p-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW PW5 PW6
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

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6p-${T:0:8}', 'Passwords test', 'zz-p6p-${T:0:8}.test')" >/dev/null
SLUG="zz-p6p-${T:0:8}"
c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "admin.$TAG@$DOM" --arg p "$PW" '{email: $e, display_name: "Passwords admin", roles: ["tenant_admin"], password: $p}')")
[ "$c" = 201 ] || { echo "could not create the company admin ($c)"; exit 1; }
[ "$(login admin "admin.$TAG@$DOM" "$PW")" = 200 ] || { echo "company admin sign-in failed"; exit 1; }
c=$(http admin POST "/tenants/$T/extensions" '{"extension": "301", "display_name": "Passwords agent"}')
[ "$c" = 201 ] || { echo "could not create extension 301 ($c $(head -c 200 "$WORK/out"))"; exit 1; }
EXT_ID=$(jq -r .id "$WORK/out")
# A 5-character password the company admin types (the default minimum), and a second one for "Set password".
PW5=$(python3 -c 'import secrets, string; print("".join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(5)))')
PW6=$(python3 -c 'import secrets, string; print("".join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(6)))')
AGENT="agent.$TAG@$DOM"
AGENT_ID=""
ext_login() {  # jar extension password -> status (company code + extension)
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg t "$SLUG" --arg x "$2" --arg p "$3" '{tenant: $t, extension: $x, password: $p}')"
}

check_create() {
  local c body
  c=$(http admin POST "/tenants/$T/users" "$(jq -nc --arg e "$AGENT" --arg p "$PW5" --arg s "$EXT_ID" '{email: $e, display_name: "Passwords agent", roles: ["agent"], sip_subscriber_id: $s, password: $p}')")
  body=$(cat "$WORK/out"); AGENT_ID=$(jq -r '.id // empty' <<<"$body")
  local e; e=$(login a1 "$AGENT" "$PW5")
  if [ "$c" = 201 ] && ! jq -e 'has("initial_password")' <<<"$body" >/dev/null && [ "$e" = 200 ]; then
    pass create "company admin adds a person with a typed 5-character password: 201, no generated password returned; signs in by e-mail"
  else fail create "add $c (initial_password returned: $(jq -r 'has("initial_password")' <<<"$body" 2>/dev/null)), e-mail sign-in $e"; fi
}

check_extension() {
  local ok bad me
  ok=$(ext_login a2 301 "$PW5"); http a2 GET /auth/me >/dev/null; me=$(jq -r '.user.email // empty' "$WORK/out")
  bad=$(ext_login a3 301 "wrong-$PW5")
  if [ "$ok" = 200 ] && [ "$me" = "$AGENT" ] && [ "$bad" = 401 ]; then
    pass extension "same password by company code + extension 301: 200 as that person; a wrong password 401"
  else fail extension "extension sign-in $ok (as ${me:-nobody}), wrong password $bad"; fi
}

check_set() {
  local c body old new_e new_x
  c=$(http admin POST "/tenants/$T/users/$AGENT_ID/reset_password" "$(jq -nc --arg p "$PW6" '{password: $p}')"); body=$(cat "$WORK/out")
  old=$(login a4 "$AGENT" "$PW5"); new_e=$(login a5 "$AGENT" "$PW6"); new_x=$(ext_login a6 301 "$PW6")
  local audit; audit=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND action = 'admin.user_password_reset'")
  if [ "$c" = 200 ] && jq -e '. == {custom: true}' <<<"$body" >/dev/null && [ "$old $new_e $new_x" = "401 200 200" ] && [ "$audit" -ge 1 ]; then
    pass set "Set password with a typed one: {custom:true}, audited; old password 401, new one 200 by e-mail and by extension"
  else fail set "set $c $(head -c 120 <<<"$body"); old $old, new e-mail $new_e, new extension $new_x, audit rows $audit"; fi
}

check_short() {
  local a b
  a=$(http admin POST "/tenants/$T/users/$AGENT_ID/reset_password" '{"password": "abcd"}'); local fa; fa=$(jq -r '[.errors[]?.field] | join(",")' "$WORK/out")
  b=$(http admin POST "/tenants/$T/users" "$(jq -nc --arg e "short.$TAG@$DOM" '{email: $e, display_name: "Short", roles: ["agent"], password: "abcd"}')"); local fb; fb=$(jq -r '[.errors[]?.field] | join(",")' "$WORK/out")
  if [ "$a $fa $b $fb" = "422 password 422 password" ]; then
    pass short "4 characters refused on Set password and on Add user (422 on the password field)"
  else fail short "set $a ($fa), add $b ($fb)"; fi
}

check_generate() {
  local c n
  c=$(http admin POST "/tenants/$T/users/$AGENT_ID/reset_password" '{}')
  n=$(jq -r '.initial_password | length' "$WORK/out" 2>/dev/null)
  if [ "$c" = 200 ] && [ "${n:-0}" -ge 12 ]; then
    pass generate "Set password with nothing typed still generates one (returned once, not printed here)"
  else fail generate "status $c, length ${n:-none}"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo; echo "===== PHASE 6p SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
P=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); N=${#SUMMARY[@]}
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS ($P/$N)" || echo "RESULT: FAIL ($P/$N)"
exit $FAILED
