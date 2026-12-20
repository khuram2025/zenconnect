#!/usr/bin/env bash
# ZenConnect Phase 6h: password and session rules (build plan P6-05 third part, ADR 0035 s7, migration 113) on a
# running stack, in a throwaway company (zz-p6h-*) that the test creates and deletes. Never touches acme, globex or
# the demo companies, and never changes the rules of any other company.
#   defaults   a company without rules behaves as before: a 5-character password is accepted
#   rules      the administrator sets stricter rules (agents get 403); short, unmixed, well-known and name-based
#              passwords are refused with the reason; generated ones meet the rules
#   reuse      a person's current and recent passwords are refused; a new one ends their other sessions and keeps
#              this one; the password history is out of the app role's reach
#   lock       wrong passwords lock the account (423 only with the right password, 401 otherwise); an administrator
#              unlocks it; a lock past its time lets the person in
#   sessions   the idle rule becomes the session's lifetime in the session store; a session older than the longest
#              session is signed out at its next request
#   everywhere "Sign out everywhere else" ends the other browser and app sessions and keeps this one; an
#              administrator signs a person out of everything; agents cannot
#   audit      rule changes, locks, unlock, password changes and sign-outs are audited, never a password
#   history    the rule changes are in the settings history (who, before, after; migration 114) and in the
#              company's settings export
#   tests/phase6h_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed). The session
# store is read with the password from .env passed by environment, never on a command line.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6h.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(defaults rules reuse lock sessions everywhere audit history)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }
# valkey-cli inside its container; the password comes from the container's own environment.
vk() { "${DC[@]}" exec -T valkey sh -c 'REDISCLI_AUTH="$VALKEY_PASSWORD" VALKEYCLI_AUTH="$VALKEY_PASSWORD" valkey-cli --no-auth-warning "$@"' vk "$@" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6h$(date +%s)"
DOM="zz-p6h.test"
# Strong enough for the strict rules below, and different from any name in the test.
PW="Kp$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-7q"
PW2="Rv$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-3w"
PW3="Tz$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-9e"

# Sign-ins (password and app token alike) are limited to 10 a minute per address: pace them. The count is kept in a
# file because sign-ins run inside $(...), where a shell variable would not survive.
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
# A burst that must not meet the limit (the lock check: 11 sign-ins whose answers are checked one by one)
# starts in a fresh minute: 62 s after this script's current window began, so neither our own sign-ins nor
# those of the script before (same address, not in our count) are still counted. Seen in the 2026-12-17 sweep.
fresh_window() {
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ $wait -gt 0 ] && { info "(waiting ${wait}s for a fresh sign-in minute)"; sleep $wait; }
  echo "0 $(date +%s)" > "$PACE"
}
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status; body in $WORK/out
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
token() {  # email password client -> access token (or empty)
  pace
  curl -s -m 60 -o "$WORK/tok" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    --data-binary "$(jq -nc --arg e "$1" --arg p "$2" --arg c "$3" '{email: $e, password: $p, client: $c}')" "$WA/auth/token" >/dev/null
  jq -r '.access_token // empty' "$WORK/tok"
}
as_token() { curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" "$WA/auth/me"; }
# The session store key of a browser's session cookie (only a hash of the cookie is stored).
sesskey() { printf 'zc:sess:%s' "$(awk '$6 == "zc_session" {print $7}' "$WORK/$1.jar" | tr -d '\n' | sha256sum | cut -d' ' -f1)"; }

cleanup() {
  sql -c "DELETE FROM web_users WHERE tenant_id = '$T'" -c "DELETE FROM tenants WHERE id = '$T'" >/dev/null </dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW PW2 PW3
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

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6h-${T:0:8}', 'Rules test', 'zz-p6h-${T:0:8}.test')" >/dev/null
for who in admin:tenant_admin agent:agent person:agent; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "${who%%:*}.$TAG@$DOM" --arg r "${who#*:}" --arg p "$PW" '{email: $e, display_name: ("Rules " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create ${who%%:*} ($c)"; exit 1; }
done
A="admin.$TAG@$DOM"; AG="agent.$TAG@$DOM"; P="person.$TAG@$DOM"
AGID=$(q "SELECT id FROM web_users WHERE email = '$AG'"); PID_=$(q "SELECT id FROM web_users WHERE email = '$P'")
[ "$(login admin "$A" "$PW")" = 200 ] || { echo "administrator sign-in failed"; exit 1; }

check_defaults() {
  local g weak
  g=$(http admin GET "/tenants/$T/sign-in-policy"); local gb; gb=$(jq -c '{min_length, require_mix, block_common, history_count, lockout_attempts, idle_minutes, max_session_hours, locked: (.locked | length)}' "$WORK/out")
  weak=$(http admin POST "/tenants/$T/users" "$(jq -nc --arg e "weak.$TAG@$DOM" '{email: $e, display_name: "Weak", roles: ["agent"], password: "hello"}')")
  info "rules $g $gb; a 5-character password for a new person: $weak"
  [ "$g" = 200 ] && [ "$gb" = '{"min_length":5,"require_mix":false,"block_common":false,"history_count":0,"lockout_attempts":0,"idle_minutes":null,"max_session_hours":null,"locked":0}' ] && [ "$weak" = 201 ] &&
    pass defaults "no rules yet: the defaults, and a 5-character password is accepted as before" ||
    fail defaults "get $g $gb, weak $weak"
}

check_rules() {
  local ag put short mix common name gen gp
  login agent "$AG" "$PW" >/dev/null; ag=$(http agent PUT "/tenants/$T/sign-in-policy" '{"min_length": 12}')
  put=$(http admin PUT "/tenants/$T/sign-in-policy" '{"min_length": 12, "require_mix": true, "block_common": true, "history_count": 3}')
  local pb; pb=$(jq -c '{min_length, require_mix, block_common, history_count}' "$WORK/out")
  mk() { http admin POST "/tenants/$T/users" "$(jq -nc --arg e "$1.$TAG@$DOM" --arg p "$2" '{email: $e, display_name: "Dana Rules", roles: ["agent"], password: $p}')" >/dev/null; jq -r '.errors[0].message // .detail // "accepted"' "$WORK/out"; }
  short=$(mk r1 "Ab1!short"); mix=$(mk r2 "onlylowercaseletters"); common=$(mk r3 "Password12345!"); name=$(mk r4 "Dana-Family-2026")
  gen=$(http admin POST "/tenants/$T/users" "$(jq -nc --arg e "gen.$TAG@$DOM" '{email: $e, display_name: "Generated", roles: ["agent"]}')")
  gp=$(jq -r '.initial_password // ""' "$WORK/out")
  local glen=${#gp} gmix; gmix=$(python3 -c 'import re,sys; p=sys.argv[1]; print(sum(bool(re.search(r, p)) for r in ["[a-z]","[A-Z]","[0-9]","[^A-Za-z0-9]"]))' "$gp")
  unset gp
  info "agent changing rules $ag; admin $put $pb; refused: short \"$short\", unmixed \"$mix\", common \"$common\", name \"$name\"; generated $gen (length $glen, kinds $gmix)"
  [ "$ag" = 403 ] && [ "$put" = 200 ] && [ "$pb" = '{"min_length":12,"require_mix":true,"block_common":true,"history_count":3}' ] &&
    [[ $short == *"at least 12"* && $mix == *"three of"* && $common == *"too common"* && $name == *"your name"* ]] &&
    [ "$gen" = 201 ] && [ "$glen" -ge 16 ] && [ "$gmix" -ge 3 ] &&
    pass rules "stricter rules set by the administrator (agents 403); short, unmixed, common and name-based passwords refused with the reason; generated ones meet the rules" ||
    fail rules "agent $ag, put $put $pb, $short / $mix / $common / $name, gen $gen $glen $gmix"
}

check_reuse() {
  local same new here there back denied
  login p1 "$P" "$PW" >/dev/null; login p2 "$P" "$PW" >/dev/null
  same=$(http p1 POST /auth/password "$(jq -nc --arg p "$PW" '{current_password: $p, new_password: $p}')"); local sm; sm=$(jq -r '.errors[0].message // ""' "$WORK/out")
  new=$(http p1 POST /auth/password "$(jq -nc --arg c "$PW" --arg p "$PW2" '{current_password: $c, new_password: $p}')")
  here=$(http p1 GET /auth/me); there=$(http p2 GET /auth/me)
  back=$(http p1 POST /auth/password "$(jq -nc --arg c "$PW2" --arg p "$PW" '{current_password: $c, new_password: $p}')")
  denied=$(sql -c "SET ROLE zen_app" -c "SELECT count(*) FROM auth_password_history" </dev/null 2>&1 | grep -c "permission denied")
  local hist; hist=$(q "SELECT count(*) FROM auth_password_history WHERE user_id = '$PID_'")
  info "same password $same \"$sm\"; new $new; this browser $here, the other $there; the old one back $back; history rows $hist; app role reading it: denied=$denied"
  [ "$same" = 422 ] && [[ $sm == *"not used recently"* ]] && [ "$new" = 204 ] && [ "$here" = 200 ] && [ "$there" = 401 ] && [ "$back" = 422 ] && [ "$hist" = 1 ] && [ "$denied" = 1 ] &&
    pass reuse "current and recent passwords refused; a new one ends the other sessions and keeps this one; history unreadable by the app role" ||
    fail reuse "same $same, new $new, here $here, there $there, back $back, hist $hist, denied $denied"
}

check_lock() {
  local put w1 w2 w3 right wrong until un ok again past
  put=$(http admin PUT "/tenants/$T/sign-in-policy" '{"lockout_attempts": 3, "lockout_minutes": 10}')
  fresh_window
  w1=$(login x "$AG" "wrong-password-1"); w2=$(login x "$AG" "wrong-password-2"); w3=$(login x "$AG" "wrong-password-3")
  right=$(login x "$AG" "$PW"); local rd; rd=$(jq -r '.detail // ""' "$WORK/out")
  wrong=$(login x "$AG" "wrong-password-4")
  until=$(q "SELECT round(extract(epoch FROM locked_until - now()) / 60) FROM web_users WHERE id = '$AGID'")
  local listed; http admin GET "/tenants/$T/sign-in-policy" >/dev/null; listed=$(jq -r --arg id "$AGID" '[.locked[] | select(.id == $id)] | length' "$WORK/out")
  un=$(http admin POST "/tenants/$T/users/$AGID/unlock"); ok=$(login x "$AG" "$PW")
  # Lock again, then let the lock run out (moved to just past its end in the database).
  login x "$AG" "wrong-password-5" >/dev/null; login x "$AG" "wrong-password-6" >/dev/null; login x "$AG" "wrong-password-7" >/dev/null
  again=$(login x "$AG" "$PW")
  q "UPDATE web_users SET locked_until = now() - interval '1 second' WHERE id = '$AGID'" >/dev/null
  past=$(login agent "$AG" "$PW")
  info "rule $put; wrong x3 $w1 $w2 $w3; right password while locked $right \"$rd\"; wrong while locked $wrong; locked for ${until} min, listed $listed; unlock $un, then $ok; locked again $again; after the lock time $past"
  [ "$put" = 200 ] && [ "$w1$w2$w3" = 401401401 ] && [ "$right" = 423 ] && [[ $rd =~ Try\ again\ in\ (9|10)\ minutes ]] && [ "$wrong" = 401 ] &&
    [ "${until:-0}" -ge 8 ] && [ "${until:-0}" -le 10 ] && [ "$listed" = 1 ] && [ "$un" = 204 ] && [ "$ok" = 200 ] && [ "$again" = 423 ] && [ "$past" = 200 ] &&
    pass lock "3 wrong passwords lock the account (423 only with the right one); an administrator unlocks it; the lock runs out" ||
    fail lock "put $put, $w1 $w2 $w3, right $right, wrong $wrong, until $until, listed $listed, unlock $un/$ok, again $again, past $past"
}

check_sessions() {
  local put ttl k me old
  put=$(http admin PUT "/tenants/$T/sign-in-policy" '{"idle_minutes": 5, "max_session_hours": 1}')
  login s1 "$P" "$PW2" >/dev/null; k=$(sesskey s1)
  ttl=$(vk TTL "$k" | tr -d '\r')
  me=$(http s1 GET /auth/me)
  # Make the session look two hours old (its start time is in the stored session); the next request signs it out.
  local data; data=$(vk GET "$k" | python3 -c 'import json,sys,time; d=json.load(sys.stdin); d["created_at"]=int(time.time()*1000)-2*3600*1000; print(json.dumps(d))')
  vk SET "$k" "$data" KEEPTTL >/dev/null; unset data
  old=$(http s1 GET /auth/me)
  local gone; gone=$(vk EXISTS "$k" | tr -d '\r')
  local reset; reset=$(http admin PUT "/tenants/$T/sign-in-policy" '{"idle_minutes": null, "max_session_hours": null}')
  info "rules $put; new session lifetime in the store ${ttl}s (5 minutes); in use $me; two hours after its start $old, still stored: $gone; rules back to defaults $reset"
  [ "$put" = 200 ] && [ "$ttl" -gt 280 ] && [ "$ttl" -le 300 ] && [ "$me" = 200 ] && [ "$old" = 401 ] && [ "$gone" = 0 ] && [ "$reset" = 200 ] &&
    pass sessions "idle rule is the session's lifetime in the store (300 s); a session past the longest lifetime is signed out and removed" ||
    fail sessions "put $put, ttl $ttl, me $me, old $old, gone $gone, reset $reset"
}

check_everywhere() {
  local tk here there app self ag other appafter
  login e1 "$P" "$PW2" >/dev/null; login e2 "$P" "$PW2" >/dev/null
  tk=$(token "$P" "$PW2" android)
  self=$(http e1 POST /auth/sessions/revoke)
  here=$(http e1 GET /auth/me); there=$(http e2 GET /auth/me); app=$(as_token "$tk")
  login e3 "$P" "$PW2" >/dev/null; tk=$(token "$P" "$PW2" desktop)
  ag=$(http agent POST "/tenants/$T/users/$PID_/sign-out")
  other=$(http admin POST "/tenants/$T/users/$PID_/sign-out")
  local e3s; e3s=$(http e3 GET /auth/me); appafter=$(as_token "$tk")
  local adm; adm=$(http admin GET /auth/me)
  info "sign out everywhere else $self: this browser $here, the other $there, the phone app $app; agent signing someone out $ag; administrator $other: browser $e3s, app $appafter; administrator still in $adm"
  [ "$self" = 204 ] && [ "$here" = 200 ] && [ "$there" = 401 ] && [ "$app" = 401 ] && [ "$ag" = 403 ] && [ "$other" = 204 ] &&
    [ "$e3s" = 401 ] && [ "$appafter" = 401 ] && [ "$adm" = 200 ] &&
    pass everywhere "sign out everywhere else keeps this browser and ends the others and the app; an administrator signs a person out of everything (agents 403)" ||
    fail everywhere "self $self here $here there $there app $app, agent $ag, admin $other e3 $e3s app $appafter, adm $adm"
}

check_audit() {
  local got leak
  got=$(q "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log WHERE tenant_id = '$T'
           AND action IN ('security.sign_in_policy_changed', 'auth.account_locked', 'admin.user_unlocked', 'auth.password_changed',
                          'auth.signed_out_everywhere', 'admin.user_signed_out') GROUP BY 1) x")
  # The passwords go to grep through a pipe, never on a command line.
  leak=$(q "SELECT detail::text FROM audit_log WHERE tenant_id = '$T'" | grep -cFf <(printf '%s\n' "$PW" "$PW2" "$PW3"))
  info "audit: $got; entries holding a password: $leak"
  [[ $got == *"admin.user_signed_out=1"* && $got == *"admin.user_unlocked=1"* && $got == *"auth.account_locked=2"* && $got == *"auth.password_changed=1"* &&
     $got == *"auth.signed_out_everywhere=1"* && $got == *"security.sign_in_policy_changed=4"* ]] && [ "$leak" = 0 ] &&
    pass audit "rule changes, locks, unlock, password change and sign-outs are audited, never a password" ||
    fail audit "$got, leak $leak"
}

check_history() {
  local n who ex row
  n=$(q "SELECT count(*) FROM cfg_changes WHERE tenant_id = '$T' AND table_name = 'auth_sign_in_policy'")
  who=$(q "SELECT count(*) FROM cfg_changes c JOIN web_users u ON u.id = c.actor_user WHERE c.tenant_id = '$T' AND c.table_name = 'auth_sign_in_policy' AND u.email = '$A'")
  local first; first=$(q "SELECT new_row->>'min_length' || '/' || coalesce(old_row->>'min_length', '-') FROM cfg_changes WHERE tenant_id = '$T' AND table_name = 'auth_sign_in_policy' ORDER BY id LIMIT 1")
  ex=$(http admin GET "/svc/ops/tenants/$T/config/export")
  row=$(jq -c '[.tables[] | select(.table == "auth_sign_in_policy") | .rows[] | {min_length, history_count}]' "$WORK/out" 2>/dev/null)
  info "settings history rows for the rules: $n (by the administrator: $who; first change min_length new/old $first); export $ex: $row"
  [ "${n:-0}" -ge 4 ] && [ "$who" = "$n" ] && [ "$first" = "12/-" ] && [ "$ex" = 200 ] && [ "$row" = '[{"min_length":12,"history_count":3}]' ] &&
    pass history "rule changes are in the settings history with who made them, and in the settings export" ||
    fail history "n $n who $who first $first export $ex $row"
}

for c in "${CHECKS[@]}"; do
  case $c in
    defaults) check_defaults ;; rules) check_rules ;; reuse) check_reuse ;; lock) check_lock ;;
    sessions) check_sessions ;; everywhere) check_everywhere ;; audit) check_audit ;; history) check_history ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6h SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
