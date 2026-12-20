#!/usr/bin/env bash
# ZenConnect Phase 6l: single sign-on over SAML 2.0 (build plan P6-05, ADR 0035 section 14, migration 118) on a
# running stack, against a mock identity provider shaped like Microsoft Entra ID
# (services/web-admin/scripts/mock-saml-idp.mjs) in a throwaway container on the compose network, for a throwaway
# company (zz-p6l-*). Both are removed at the end. No outside service is called; the demo companies are not touched.
#   setup     an administrator adds the provider (entity ID, sign-in address, signing key); "Test" reads the key;
#             ZenConnect's metadata names its entity ID and reply address; not listed for the appliance's company
#   signin    a person signs in through the provider and is added with their groups' roles (Entra's groups
#             attribute); a person already in Users is linked by e-mail and their roles follow their groups
#   refused   no mapped group; an answer changed after signing, for another audience, signed by another key, or
#             answering no request; the same answer posted twice; and finishing without the browser's cookie
#             are refused with their reason; nobody is added
#   records   the access report marks who signs in by single sign-on; the audit log has logins, people added,
#             role changes and refusals with their reason
#   tests/phase6l_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6l.XXXXXX)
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
TAG="p6l$(date +%s)"
DOM="zz-p6l.test"
PW=$(python3 -c 'import secrets; print(secrets.token_urlsafe(18))')
IDP="zz-mock-saml-$TAG"
ENTITY="urn:zz:mock-entra:$TAG"
SP="urn:zz:zenconnect:$TAG"
T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)

http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() { rm -f "$WORK/$1.jar"; http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"; }
browser() { docker exec "$IDP" node /app/saml_browser.mjs http://web-admin:8090 "$PID" "$@"; }

cleanup() {
  docker rm -f "$IDP" >/dev/null 2>&1
  sql -c "DELETE FROM web_users WHERE tenant_id = '$T'" -c "DELETE FROM tenants WHERE id = '$T'" >/dev/null </dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company and mock provider removed" || echo "     WARNING: test company left"
  unset PW
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
c=$(login root admin@zenconnect.local "$pw"); unset pw
[ "$c" = 200 ] || { echo "platform admin sign-in failed ($c)"; exit 1; }

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6l-${T:0:8}', 'SAML test', 'zz-p6l-${T:0:8}.test')" >/dev/null
for who in admin:tenant_admin existing:supervisor; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "${who%%:*}.$TAG@$DOM" --arg r "${who#*:}" --arg p "$PW" '{email: $e, display_name: ("SSO " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create ${who%%:*} ($c)"; exit 1; }
done
login admin "admin.$TAG@$DOM" "$PW" >/dev/null

# The mock provider: the web-admin image (it has node and xml-crypto), on web-admin's network.
NET=$(docker inspect "$("${DC[@]}" ps -q web-admin)" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')
USERS=$(jq -nc --arg t "$TAG" --arg d "$DOM" '{
  lead: {sub: ("lead-" + $t), email: ("lead." + $t + "@" + $d), name: "Lena Lead", groups: ["ZC Supervisors"]},
  existing: {sub: ("ex-" + $t), email: ("existing." + $t + "@" + $d), name: "Existing", groups: ["ZC Agents"]},
  nogroup: {sub: ("ng-" + $t), email: ("ng." + $t + "@" + $d), name: "No Group", groups: ["Sales"]},
  sig: {sub: ("sig-" + $t), email: ("sig." + $t + "@" + $d), name: "S", groups: ["ZC Agents"], tamper: "sig"},
  aud: {sub: ("aud-" + $t), email: ("aud." + $t + "@" + $d), name: "A", groups: ["ZC Agents"], tamper: "aud"},
  key: {sub: ("key-" + $t), email: ("key." + $t + "@" + $d), name: "K", groups: ["ZC Agents"], tamper: "key"},
  unsolicited: {sub: ("uns-" + $t), email: ("uns." + $t + "@" + $d), name: "U", groups: ["ZC Agents"], tamper: "unsolicited"}}')
docker run -d --rm --name "$IDP" --network "$NET" \
  -v "$ROOT/services/web-admin/scripts/mock-saml-idp.mjs:/app/mock-saml-idp.mjs:ro" -v "$ROOT/tests/tools/saml_browser.mjs:/app/saml_browser.mjs:ro" \
  -e MOCK_SAML_PORT=8000 -e MOCK_SAML_ENTITY="$ENTITY" -e MOCK_SAML_SP="$SP" -e MOCK_SAML_USERS="$USERS" \
  --entrypoint node zenconnect/web-admin:dev /app/mock-saml-idp.mjs >/dev/null || { echo "could not start the mock provider"; exit 1; }
for _ in $(seq 1 20); do docker logs "$IDP" 2>&1 | grep -q listening && break; sleep 0.5; done
KEY=$(docker exec "$IDP" node -e 'fetch("http://127.0.0.1:8000/key").then((r) => r.text()).then((t) => process.stdout.write(t))')
[[ $KEY == *"BEGIN PUBLIC KEY"* ]] || { echo "could not read the mock provider's key"; exit 1; }
info "mock provider $ENTITY at http://$IDP:8000 on network $NET"

check_setup() {
  local c t pub md mdok
  c=$(http admin POST "/tenants/$T/sso/providers" "$(jq -nc --arg i "$ENTITY" --arg sp "$SP" --arg u "http://$IDP:8000/sso" --arg k "$KEY" --arg d "$DOM" '{name: "Test SAML provider",
      protocol: "saml", issuer: $i, client_id: $sp, saml_sso_url: $u, saml_certificate: $k,
      groups_claim: "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups",
      role_map: [{group: "ZC Supervisors", roles: ["supervisor", "agent"]}, {group: "ZC Agents", roles: ["agent"]}], create_users: true, email_domains: [$d]}')")
  PID=$(jq -r .id "$WORK/out"); local proto; proto=$(jq -r .protocol "$WORK/out"); local acs; acs=$(jq -r .acs_url "$WORK/out")
  t=$(http admin POST "/tenants/$T/sso/providers/$PID/test"); local kind; kind=$(jq -r .certificate "$WORK/out")
  pub=$(curl -s "$WA/auth/sso/providers" | jq -c --arg p "$PID" '[.items[] | select(.id == $p)] | length')
  md=$(curl -s -o "$WORK/md.xml" -w '%{http_code}' "$WA/auth/sso/$PID/metadata")
  mdok=$(grep -c "entityID=\"$SP\"" "$WORK/md.xml"); local mdacs; mdacs=$(grep -c "/api/v1/auth/sso/saml/acs" "$WORK/md.xml")
  info "added $c ($proto, reply address $acs); test $t ($kind); metadata $md (entity ID $mdok, reply address $mdacs); listed on this appliance's sign-in page: $pub"
  [ "$c" = 201 ] && [ "$proto" = saml ] && [ "$t" = 200 ] && [ "$kind" = public_key ] && [ "$md" = 200 ] && [ "$mdok" = 1 ] && [ "$mdacs" = 1 ] && [ "$pub" = 0 ] &&
    pass setup "SAML provider added; Test reads its key; ZenConnect's metadata names its entity ID and reply address; not listed for the appliance's own company" ||
    fail setup "add $c/$proto, test $t/$kind, metadata $md/$mdok/$mdacs, public $pub"
}

check_signin() {
  local a b
  a=$(browser lead); b=$(browser existing)
  info "new person: $a"
  info "person already in Users: $b"
  [ "$(jq -c '[.acs, .finish, .signed_in, .roles]' <<<"$a")" = '[200,200,true,["supervisor","agent"]]' ] && [ "$(jq -r .email <<<"$a")" = "lead.$TAG@$DOM" ] &&
    [ "$(jq -c '[.signed_in, .roles]' <<<"$b")" = '[true,["agent"]]' ] && [ "$(jq -r .email <<<"$b")" = "existing.$TAG@$DOM" ] &&
    pass signin "signed in over SAML: a new person added with their groups' roles; an existing person linked, roles from groups" ||
    fail signin "$a / $b"
}

check_refused() {
  local r1 r2 r3 r4 r5 tw r6 added
  r1=$(browser nogroup | jq -r .sso_error); r2=$(browser sig | jq -r .sso_error)
  r3=$(browser aud | jq -r .sso_error); r4=$(browser key | jq -r .sso_error); r5=$(browser unsolicited | jq -r .sso_error)
  tw=$(browser lead --twice | jq -r '[.acs, .again_error] | join(" ")')
  r6=$(browser lead --no-cookie | jq -r .sso_error)
  added=$(q "SELECT count(*) FROM web_users WHERE email LIKE '%.$TAG@%' AND split_part(email, '.', 1) IN ('ng', 'sig', 'aud', 'key', 'uns')")
  info "no group: $r1; changed after signing: $r2; other audience: $r3; other key: $r4; unsolicited: $r5; posted twice: $tw; without the cookie: $r6; people added: $added"
  [ "$r1 $r2 $r3 $r4 $r5 | $tw | $r6 $added" = "refused_no_role failed failed failed failed | 200 expired | expired 0" ] &&
    pass refused "no role, a changed answer, another audience, another key, an unsolicited answer, a second post of one answer and a missing cookie are refused; nobody added" ||
    fail refused "$r1 $r2 $r3 $r4 $r5 | $tw | $r6 added $added"
}

check_records() {
  local c sso audits reasons
  c=$(http admin GET "/tenants/$T/access-report")
  sso=$(jq -c '[.people[] | select(.sso) | (.email | split(".")[0])] | sort' "$WORK/out")
  audits=$(q "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log
              WHERE tenant_id = '$T' AND (action LIKE 'auth.sso%' OR action LIKE 'security.sso%') GROUP BY 1) x")
  reasons=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND action = 'auth.sso_refused' AND detail->>'outcome' = 'token_rejected' AND detail->>'reason' <> ''")
  info "report $c, single sign-on: $sso; audit: $audits; refusals with a reason: $reasons"
  [ "$c" = 200 ] && [ "$sso" = '["existing","lead"]' ] && [ "$reasons" = 4 ] &&
    [[ $audits == *"auth.sso_login="* && $audits == *"auth.sso_roles_changed=1"* && $audits == *"auth.sso_user_created=1"* &&
       $audits == *"auth.sso_refused=5"* && $audits == *"security.sso_provider_created=1"* ]] &&
    pass records "access report marks single sign-on; logins, people added, role changes and refusals (with their reason) audited" ||
    fail records "report $c $sso, audit $audits, reasons $reasons"
}

for c in "${CHECKS[@]}"; do
  case $c in
    setup) check_setup ;; signin) check_signin ;; refused) check_refused ;; records) check_records ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6l SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
