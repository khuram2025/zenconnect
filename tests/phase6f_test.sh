#!/usr/bin/env bash
# ZenConnect Phase 6f: two-step sign-in and the access report (build plan P6-05 first part, ADR 0035, migration
# 111) on a running stack, in a throwaway company (zz-p6f-*) that the test creates and deletes. Never touches acme,
# globex or the demo companies, and never turns the rule on for any other company.
#   unchanged  people without the second step sign in exactly as before (platform admin, administrator, agent)
#   enrol      an administrator turns it on (password, first code), gets 10 recovery codes; the stored secret is
#              out of the app role's reach
#   signin     after the password only a waiting token comes back and it opens nothing; a wrong code is refused with
#              a new token; the code already used is refused (no replay); the next code signs in; a recovery code
#              works once; a native client needs the code with the password
#   required   with the company rule on, a second administrator must set it up while signing in, then is in;
#              agents are not affected; the owner cannot turn it off while required
#   reset      an administrator resets the second administrator's; agents cannot
#   report     the access report lists each person's capabilities as their role gives, two-step state and the
#              CSV; supervisors cannot read it
#   audit      enabled, failed, recovery used, rule changed, reset and report are in the audit log
#   tests/phase6f_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed). Codes are
# computed here from the set-up key (RFC 6238), as an authenticator app would.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6f.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(unchanged enrol signin required reset report audit)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6f$(date +%s)"
DOM="zz-p6f.test"
PW=$(python3 -c 'import secrets; print(secrets.token_urlsafe(18))')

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
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status; body in $WORK/out
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
# code SECRET_FILE -> a code for a 30-second step not used yet for that key (waits for the next step when needed).
code() {
  python3 - "$1" <<'PY'
import base64, hmac, struct, sys, time, os
f = sys.argv[1]
secret = open(f).read().strip()
last_f = f + ".last"
last = int(open(last_f).read()) if os.path.exists(last_f) else -1
while True:
    now = int(time.time() // 30)
    step = max(now, last + 1)
    if step <= now + 1:
        break
    time.sleep(1)
key = base64.b32decode(secret + "=" * (-len(secret) % 8))
h = hmac.new(key, struct.pack(">Q", step), "sha1").digest()
o = h[-1] & 15
print("%06d" % ((struct.unpack(">I", h[o:o + 4])[0] & 0x7fffffff) % 1000000))
open(last_f, "w").write(str(step))
PY
}
# the code of the step last handed out (to try a replay)
used_code() {
  python3 - "$1" <<'PY'
import base64, hmac, struct, sys
f = sys.argv[1]
secret = open(f).read().strip(); step = int(open(f + ".last").read())
key = base64.b32decode(secret + "=" * (-len(secret) % 8))
h = hmac.new(key, struct.pack(">Q", step), "sha1").digest(); o = h[-1] & 15
print("%06d" % ((struct.unpack(">I", h[o:o + 4])[0] & 0x7fffffff) % 1000000))
PY
}

cleanup() {
  sql -c "DELETE FROM web_users WHERE tenant_id = '$T'" -c "DELETE FROM tenants WHERE id = '$T'" >/dev/null </dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW
  # Leave the sign-in limit (10 a minute per address) clear for the next script in a chain.
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw"); ROOTB=$(jq -c . "$WORK/out" 2>/dev/null)
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6f-${T:0:8}', 'Two-step test', 'zz-p6f-${T:0:8}.test')" >/dev/null
for who in admin:tenant_admin admin2:tenant_admin agent:agent sup:supervisor dev:developer; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "${who%%:*}.$TAG@$DOM" --arg r "${who#*:}" --arg p "$PW" '{email: $e, display_name: ("Two-step " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create ${who%%:*} ($c)"; exit 1; }
done
A="admin.$TAG@$DOM"; A2="admin2.$TAG@$DOM"; AG="agent.$TAG@$DOM"; SUP="sup.$TAG@$DOM"

check_unchanged() {
  local a ag ab agb
  a=$(login admin "$A" "$PW"); ab=$(jq -c . "$WORK/out")
  ag=$(login agent "$AG" "$PW"); agb=$(jq -c . "$WORK/out")
  local me; me=$(http admin GET /auth/mfa); local mb; mb=$(jq -c . "$WORK/out")
  info "platform admin $ROOTB; admin $a $ab; agent $ag $agb; /auth/mfa $me $mb"
  [ "$ROOTB" = '{"ok":true}' ] && [ "$ab" = '{"ok":true}' ] && [ "$agb" = '{"ok":true}' ] &&
    [ "$mb" = '{"enrolled":false,"required":false,"setup_started":false,"recovery_codes_left":0}' ] &&
    pass unchanged "platform admin, administrator and agent without it sign in as before" ||
    fail unchanged "admin $ab, agent $agb, platform $ROOTB, state $mb"
}

check_enrol() {
  local wrong c n denied
  wrong=$(http admin POST /auth/mfa/setup '{"password": "not-the-password"}')
  c=$(http admin POST /auth/mfa/setup "$(jq -nc --arg p "$PW" '{password: $p}')")
  jq -r .secret "$WORK/out" > "$WORK/admin.key"; local uri; uri=$(jq -r .otpauth_uri "$WORK/out")
  local cc; cc=$(http admin POST /auth/mfa/confirm "$(jq -nc --arg c "$(code "$WORK/admin.key")" '{code: $c}')")
  jq -r '.recovery_codes[]' "$WORK/out" > "$WORK/admin.rc"; n=$(wc -l < "$WORK/admin.rc")
  denied=$(sql -c "SET ROLE zen_app" -c "SELECT secret FROM auth_mfa LIMIT 1" </dev/null 2>&1 | grep -c "permission denied")
  local st; st=$(q "SELECT confirmed_at IS NOT NULL, secret ~ '^(enc1:|[A-Z2-7]{32}$)' FROM auth_mfa m JOIN web_users u ON u.id = m.user_id WHERE u.email = '$A'")
  info "wrong password $wrong; setup $c (link $(sed -E 's/secret=[A-Z2-7]+/secret=…/' <<<"$uri")); confirm $cc, $n recovery codes; stored $st; app role reading the secret: denied=$denied"
  [ "$wrong" = 422 ] && [ "$c" = 200 ] && [ "$cc" = 200 ] && [ "$n" = 10 ] && [ "$st" = "t|t" ] && [ "$denied" = 1 ] &&
    [[ $uri == otpauth://totp/ZenConnect%3A* ]] &&
    pass enrol "password, then the first code turns it on; 10 recovery codes; the secret is unreadable to the app role" ||
    fail enrol "setup $c/$wrong, confirm $cc, codes $n, stored $st, denied $denied"
}

check_signin() {
  local l tok me bad tok2 replay ok rc rc2 nat natok
  l=$(login a2 "$A" "$PW"); tok=$(jq -r .mfa_token "$WORK/out"); local kind; kind=$(jq -r .mfa "$WORK/out")
  me=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$WA/auth/me")
  bad=$(http a2 POST /auth/login/mfa "$(jq -nc --arg t "$tok" '{mfa_token: $t, code: "000000"}')"); tok2=$(jq -r .mfa_token "$WORK/out"); local left; left=$(jq -r .attempts_left "$WORK/out")
  replay=$(http a2 POST /auth/login/mfa "$(jq -nc --arg t "$tok2" --arg c "$(used_code "$WORK/admin.key")" '{mfa_token: $t, code: $c}')"); local tok3; tok3=$(jq -r .mfa_token "$WORK/out")
  ok=$(http a2 POST /auth/login/mfa "$(jq -nc --arg t "$tok3" --arg c "$(code "$WORK/admin.key")" '{mfa_token: $t, code: $c}')")
  local who; who=$(http a2 GET /auth/me >/dev/null; jq -r .user.email "$WORK/out")
  local r1; r1=$(head -1 "$WORK/admin.rc")
  login a3 "$A" "$PW" >/dev/null; tok=$(jq -r .mfa_token "$WORK/out")
  rc=$(http a3 POST /auth/login/mfa "$(jq -nc --arg t "$tok" --arg r "$r1" '{mfa_token: $t, recovery_code: $r}')"); local rleft; rleft=$(jq -r .recovery_codes_left "$WORK/out")
  login a4 "$A" "$PW" >/dev/null; tok=$(jq -r .mfa_token "$WORK/out")
  rc2=$(http a4 POST /auth/login/mfa "$(jq -nc --arg t "$tok" --arg r "$r1" '{mfa_token: $t, recovery_code: $r}')")
  pace; nat=$(curl -s -o "$WORK/out" -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    --data-binary "$(jq -nc --arg e "$A" --arg p "$PW" '{email: $e, password: $p, client: "desktop"}')" "$WA/auth/token"); local natc; natc=$(jq -r .code "$WORK/out")
  pace; natok=$(curl -s -o "$WORK/out" -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    --data-binary "$(jq -nc --arg e "$A" --arg p "$PW" --arg c "$(code "$WORK/admin.key")" '{email: $e, password: $p, client: "desktop", code: $c}')" "$WA/auth/token")
  local nt; nt=$(jq -r .access_token "$WORK/out"); [ -n "$nt" ] && [ "$nt" != null ] && curl -s -o /dev/null -X POST -H "Authorization: Bearer $nt" "$WA/auth/token/revoke"
  info "login $l ($kind); waiting token on /auth/me $me; wrong code $bad (left $left); used code again $replay; next code $ok as $who"
  info "recovery code $rc (left $rleft), same again $rc2; native without code $nat $natc, with code $natok"
  [ "$l" = 200 ] && [ "$kind" = verify ] && [ "$me" = 401 ] && [ "$bad" = 401 ] && [ "$left" = 4 ] && [ "$replay" = 401 ] &&
    [ "$ok" = 200 ] && [ "$who" = "$A" ] && [ "$rc" = 200 ] && [ "$rleft" = 9 ] && [ "$rc2" = 401 ] && [ "$nat" = 401 ] &&
    [ "$natc" = mfa_required ] && [ "$natok" = 200 ] &&
    pass signin "password gives a token that opens nothing; wrong and replayed codes refused; next code in; recovery code once; native apps send the code" ||
    fail signin "login $l/$kind, me $me, wrong $bad/$left, replay $replay, ok $ok/$who, recovery $rc/$rleft/$rc2, native $nat/$natc/$natok"
}

check_required() {
  local put l kind st c ag agb off
  put=$(http admin PUT "/tenants/$T/security" '{"mfa_required_for_admins": true}')
  l=$(login b "$A2" "$PW"); kind=$(jq -r .mfa "$WORK/out"); local tok; tok=$(jq -r .mfa_token "$WORK/out")
  st=$(http b POST /auth/login/mfa/setup "$(jq -nc --arg t "$tok" '{mfa_token: $t}')"); jq -r .secret "$WORK/out" > "$WORK/admin2.key"
  c=$(http b POST /auth/login/mfa/setup/confirm "$(jq -nc --arg t "$tok" --arg c "$(code "$WORK/admin2.key")" '{mfa_token: $t, code: $c}')")
  local n; n=$(jq '.recovery_codes | length' "$WORK/out")
  local who; who=$(http b GET /auth/me >/dev/null; jq -r .user.email "$WORK/out")
  ag=$(login agent2 "$AG" "$PW"); agb=$(jq -c . "$WORK/out")
  off=$(http b POST /auth/mfa/disable "$(jq -nc --arg p "$PW" --arg c "$(code "$WORK/admin2.key")" '{password: $p, code: $c}')")
  info "rule on $put; second admin: login $l ($kind), set-up $st, confirm $c ($n codes) as $who; agent $agb; turning it off while required $off"
  [ "$put" = 200 ] && [ "$kind" = setup ] && [ "$st" = 200 ] && [ "$c" = 200 ] && [ "$n" = 10 ] && [ "$who" = "$A2" ] &&
    [ "$agb" = '{"ok":true}' ] && [ "$off" = 409 ] &&
    pass required "with the rule on, an administrator without it sets it up while signing in; agents unaffected; cannot be turned off" ||
    fail required "rule $put, login $l/$kind, setup $st, confirm $c/$n/$who, agent $agb, off $off"
}

check_reset() {
  local uid ag ad again l kind
  uid=$(q "SELECT id FROM web_users WHERE email = '$A2'")
  ag=$(http agent POST "/tenants/$T/users/$uid/mfa/reset")
  ad=$(http admin POST "/tenants/$T/users/$uid/mfa/reset")
  again=$(http admin POST "/tenants/$T/users/$uid/mfa/reset")
  l=$(login c "$A2" "$PW"); kind=$(jq -r .mfa "$WORK/out")
  info "agent $ag; administrator $ad; again $again; next sign-in: $kind"
  [ "$ag" = 403 ] && [ "$ad" = 204 ] && [ "$again" = 404 ] && [ "$kind" = setup ] &&
    pass reset "an administrator resets it (agents get 403); the person sets it up again at the next sign-in" ||
    fail reset "agent $ag, admin $ad, again $again, next $kind"
}

check_report() {
  local s c caps rows sp
  s=$(login sup "$SUP" "$PW") ; sp=$(http sup GET "/tenants/$T/access-report")
  c=$(http admin GET "/tenants/$T/access-report")
  caps=$(jq -c --arg d "$DOM" '[.people[] | select(.email | endswith($d)) | [(.email | split(".")[0]), (.can | length), .mfa_enabled]] | sort' "$WORK/out")
  local ncap; ncap=$(jq '.capabilities | length' "$WORK/out")
  # Counts per role come from the report's own capability table (routes/access.ts CAPABILITIES), so a capability
  # added for a role (e.g. quality_reviews for supervisors, 116) does not break the check.
  local nsup nag ndev
  read -r nsup nag ndev < <(jq -r '[("supervisor", "agent", "developer") as $r | [.capabilities[] | select(.roles | index($r))] | length] | @tsv' "$WORK/out")
  # The supervisor's own list must name every supervisor capability of the table, quality_reviews included.
  local supok; supok=$(jq -r --arg d "$DOM" '([.capabilities[] | select(.roles | index("supervisor")) | .key] | sort) as $want
    | [.people[] | select(.email | startswith("sup.") and endswith($d)) | (.can | sort) == $want and (.can | index("quality_reviews") != null)] == [true]' "$WORK/out")
  local csv; csv=$(http admin GET "/tenants/$T/access-report.csv")
  rows=$(tr -d '\r' < "$WORK/out" | grep -c "@$DOM")
  info "supervisor $sp; report $c: $ncap capabilities; people [name, capabilities, two-step] $caps; CSV $csv with $rows people"
  [ "$sp" = 403 ] && [ "$c" = 200 ] && [ "$csv" = 200 ] && [ "$rows" = 5 ] &&
    [ "$caps" = "[[\"admin\",$ncap,true],[\"admin2\",$ncap,false],[\"agent\",$nag,false],[\"dev\",$ndev,false],[\"sup\",$nsup,false]]" ] &&
    [ "$nag $ndev" = "3 2" ] && [ "$supok" = true ] &&
    pass report "who can do what: administrators all $ncap capabilities, supervisor $nsup, agent $nag, developer $ndev, with two-step state; CSV too; supervisors get 403" ||
    fail report "sup $sp, report $c, caps $caps (table: supervisor $nsup, agent $nag, developer $ndev; supervisor list matches $supok), csv $csv/$rows"
}

check_audit() {
  local got
  got=$(q "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log
           WHERE tenant_id = '$T' AND (action LIKE 'auth.mfa%' OR action LIKE 'security.%') GROUP BY 1) x")
  local leak; leak=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND detail::text ~* 'secret|otpauth|[A-Z2-7]{32}'")
  info "audit: $got; entries holding a key: $leak"
  [[ $got == *"auth.mfa_enabled=2"* && $got == *"auth.mfa_failed="* && $got == *"auth.mfa_recovery_code_used=1"* &&
     $got == *"auth.mfa_reset=1"* && $got == *"security.access_report=2"* && $got == *"security.mfa_policy_changed=1"* ]] && [ "$leak" = 0 ] &&
    pass audit "turned on, wrong codes, recovery code, rule change, reset and reports are audited, never the key" ||
    fail audit "$got, leak $leak"
}

for c in "${CHECKS[@]}"; do
  case $c in
    unchanged) check_unchanged ;; enrol) check_enrol ;; signin) check_signin ;; required) check_required ;;
    reset) check_reset ;; report) check_report ;; audit) check_audit ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6f SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
