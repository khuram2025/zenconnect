#!/usr/bin/env bash
# ZenConnect Phase 6g: single sign-on over OpenID Connect (build plan P6-05 second part, ADR 0035 section 6,
# migration 112) on a running stack, against a mock identity provider (services/web-admin/scripts/mock-idp.mjs)
# in a throwaway container on the compose network, for a throwaway company (zz-p6g-*). Both are removed at the
# end. No outside service is called; the demo companies are not touched.
#   setup     an administrator adds the provider; the secret is never returned or readable by the app role;
#             "Test" reaches it; the appliance's sign-in page does not list another company's provider
#   signin    a person signs in through the provider and is added with their groups' roles; a person already
#             in Users is linked by e-mail and their roles follow their groups
#   refused   no mapped group, a domain not listed, a token for another audience or with a bad signature, and an
#             answer without the browser's state cookie are refused with their reason; nobody is added
#   records   the access report marks who signs in by single sign-on; the audit log has logins, people added,
#             role changes and refusals; the client secret is in no log
#   tests/phase6g_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6g.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(setup signin refused records)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
q() { sql -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6g$(date +%s)"
DOM="zz-p6g.test"
PW=$(python3 -c 'import secrets; print(secrets.token_urlsafe(18))')
CSECRET=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
IDP="zz-mock-idp-$TAG"
ISSUER="http://$IDP:8000"
T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)

http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() { rm -f "$WORK/$1.jar"; http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"; }
browser() { docker exec "$IDP" node /app/sso_browser.mjs http://web-admin:8090 "$PID" "$@"; }

cleanup() {
  docker rm -f "$IDP" >/dev/null 2>&1
  sql -c "DELETE FROM web_users WHERE tenant_id = '$T'" -c "DELETE FROM tenants WHERE id = '$T'" >/dev/null </dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company and mock provider removed" || echo "     WARNING: test company left"
  unset PW CSECRET
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
c=$(login root admin@zenconnect.local "$pw"); unset pw
[ "$c" = 200 ] || { echo "platform admin sign-in failed ($c)"; exit 1; }

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6g-${T:0:8}', 'SSO test', 'zz-p6g-${T:0:8}.test')" >/dev/null
for who in admin:tenant_admin existing:supervisor; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "${who%%:*}.$TAG@$DOM" --arg r "${who#*:}" --arg p "$PW" '{email: $e, display_name: ("SSO " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create ${who%%:*} ($c)"; exit 1; }
done
login admin "admin.$TAG@$DOM" "$PW" >/dev/null

# The mock provider: the web-admin image (it has node and jose), on web-admin's network.
NET=$(docker inspect "$("${DC[@]}" ps -q web-admin)" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')
USERS=$(jq -nc --arg t "$TAG" --arg d "$DOM" '{
  lead: {sub: ("lead-" + $t), email: ("lead." + $t + "@" + $d), name: "Lena Lead", groups: ["ZC Supervisors"]},
  existing: {sub: ("ex-" + $t), email: ("existing." + $t + "@" + $d), name: "Existing", groups: ["ZC Agents"]},
  nogroup: {sub: ("ng-" + $t), email: ("ng." + $t + "@" + $d), name: "No Group", groups: ["Sales"]},
  outsider: {sub: ("out-" + $t), email: ("out." + $t + "@elsewhere.test"), name: "Outsider", groups: ["ZC Agents"]},
  aud: {sub: ("aud-" + $t), email: ("aud." + $t + "@" + $d), name: "A", groups: ["ZC Agents"], tamper: "aud"},
  sig: {sub: ("sig-" + $t), email: ("sig." + $t + "@" + $d), name: "S", groups: ["ZC Agents"], tamper: "sig"}}')
docker run -d --rm --name "$IDP" --network "$NET" \
  -v "$ROOT/services/web-admin/scripts/mock-idp.mjs:/app/mock-idp.mjs:ro" -v "$ROOT/tests/tools/sso_browser.mjs:/app/sso_browser.mjs:ro" \
  -e MOCK_IDP_PORT=8000 -e MOCK_IDP_ISSUER="$ISSUER" -e MOCK_IDP_CLIENT_ID=zenconnect-test -e MOCK_IDP_CLIENT_SECRET="$CSECRET" -e MOCK_IDP_USERS="$USERS" \
  --entrypoint node zenconnect/web-admin:dev /app/mock-idp.mjs >/dev/null || { echo "could not start the mock provider"; exit 1; }
for _ in $(seq 1 20); do docker logs "$IDP" 2>&1 | grep -q listening && break; sleep 0.5; done
info "mock provider $ISSUER on network $NET"

check_setup() {
  local c t pub denied
  c=$(http admin POST "/tenants/$T/sso/providers" "$(jq -nc --arg i "$ISSUER" --arg s "$CSECRET" --arg d "$DOM" '{name: "Test provider", issuer: $i, client_id: "zenconnect-test", client_secret: $s,
      role_map: [{group: "ZC Supervisors", roles: ["supervisor", "agent"]}, {group: "ZC Agents", roles: ["agent"]}], create_users: true, email_domains: [$d]}')")
  PID=$(jq -r .id "$WORK/out"); local hs; hs=$(jq -r .has_secret "$WORK/out"); local leak; leak=$(grep -c -- "$CSECRET" "$WORK/out")
  t=$(http admin POST "/tenants/$T/sso/providers/$PID/test"); local keys; keys=$(jq -r .keys "$WORK/out")
  pub=$(curl -s "$WA/auth/sso/providers" | jq -c --arg p "$PID" '[.items[] | select(.id == $p)] | length')
  denied=$(sql -c "SET ROLE zen_app" -c "SET app.tenant_id = '$T'" -c "SELECT client_secret FROM auth_sso_providers" </dev/null 2>&1 | grep -c "permission denied")
  info "added $c (has_secret $hs, secret in the answer: $leak); test $t ($keys keys); listed on this appliance's sign-in page: $pub; app role reading the secret: denied=$denied"
  [ "$c" = 201 ] && [ "$hs" = true ] && [ "$leak" = 0 ] && [ "$t" = 200 ] && [ "$keys" = 1 ] && [ "$pub" = 0 ] && [ "$denied" = 1 ] &&
    pass setup "provider added with a write-only secret; Test reaches it; not listed for the appliance's own company" ||
    fail setup "add $c/$hs/$leak, test $t/$keys, public $pub, denied $denied"
}

check_signin() {
  local a b
  a=$(browser lead); b=$(browser existing)
  info "new person: $a"
  info "person already in Users: $b"
  [ "$(jq -c '[.callback, .signed_in, .roles]' <<<"$a")" = '[200,true,["supervisor","agent"]]' ] && [ "$(jq -r .email <<<"$a")" = "lead.$TAG@$DOM" ] &&
    [ "$(jq -c '[.signed_in, .roles]' <<<"$b")" = '[true,["agent"]]' ] && [ "$(jq -r .email <<<"$b")" = "existing.$TAG@$DOM" ] &&
    pass signin "signed in through the provider: a new person added with their groups' roles; an existing person linked, roles from groups" ||
    fail signin "$a / $b"
}

check_refused() {
  local r1 r2 r3 r4 r5 added
  r1=$(browser nogroup | jq -r .sso_error); r2=$(browser outsider | jq -r .sso_error)
  r3=$(browser aud | jq -r .sso_error); r4=$(browser sig | jq -r .sso_error)
  r5=$(browser lead --no-cookie | jq -r .sso_error)
  added=$(q "SELECT count(*) FROM web_users WHERE email LIKE '%.$TAG@%' AND split_part(email, '.', 1) IN ('ng', 'out', 'aud', 'sig')")
  info "no group: $r1; other domain: $r2; other audience: $r3; bad signature: $r4; without the state cookie: $r5; people added: $added"
  [ "$r1 $r2 $r3 $r4 $r5 $added" = "refused_no_role refused_domain failed failed expired 0" ] &&
    pass refused "no role, unlisted domain, wrong audience, bad signature and a missing state cookie are refused with their reason; nobody added" ||
    fail refused "$r1 $r2 $r3 $r4 $r5 added $added"
}

check_records() {
  local c sso audits logleak
  c=$(http admin GET "/tenants/$T/access-report")
  sso=$(jq -c '[.people[] | select(.sso) | (.email | split(".")[0])] | sort' "$WORK/out")
  audits=$(q "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log
              WHERE tenant_id = '$T' AND (action LIKE 'auth.sso%' OR action LIKE 'security.sso%') GROUP BY 1) x")
  logleak=$( { "${DC[@]}" logs --since "$T0" web-admin 2>&1; docker logs "$IDP" 2>&1; q "SELECT detail::text FROM audit_log WHERE tenant_id = '$T'"; } | grep -cF -- "$CSECRET")
  info "report $c, single sign-on: $sso; audit: $audits; client secret in logs or audit: $logleak"
  [ "$c" = 200 ] && [ "$sso" = '["existing","lead"]' ] && [ "$logleak" = 0 ] &&
    [[ $audits == *"auth.sso_login=1"* && $audits == *"auth.sso_roles_changed=1"* && $audits == *"auth.sso_user_created=1"* &&
       $audits == *"auth.sso_refused=4"* && $audits == *"security.sso_provider_created=1"* ]] &&
    pass records "access report marks single sign-on; logins, people added, role changes and refusals audited; the secret is in no log" ||
    fail records "report $c $sso, audit $audits, leak $logleak"
}

for c in "${CHECKS[@]}"; do
  case $c in
    setup) check_setup ;; signin) check_signin ;; refused) check_refused ;; records) check_records ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6g SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
