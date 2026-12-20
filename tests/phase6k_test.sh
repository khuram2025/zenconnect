#!/usr/bin/env bash
# ZenConnect Phase 6k: directory sync over SCIM 2.0 (build plan P6-05 "directory sync", ADR 0035 s13, migration 117)
# on a running stack, driven the way Microsoft Entra ID provisions, in two throwaway companies (zz-p6k-*) that the
# test creates and deletes. Never touches acme, globex or the demo companies.
#   key        SCIM needs an API key with directory:write (none 401, another scope 403, SCIM error format)
#   create     match by userName first (none), create, filter finds it, a second create is 409 uniqueness
#   disable    an existing person is taken over at the first change; PATCH active "False" ends their console session
#   groups     with "groups set roles", a group's members get its roles, removal gives the default roles back,
#              and the last administrator is never demoted or disabled
#   delete     DELETE disables, the directory forgets them; everything is in the audit log with the key's id
#   isolation  the other company's key sees none of it and cannot use an e-mail of this company
#   tests/phase6k_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6k.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1
SCIM=http://127.0.0.1:8090/api/public/scim/v2
PATCHOP='urn:ietf:params:scim:api:messages:2.0:PatchOp'

ALL=(key create disable groups delete isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }

T=$(uuid); T2=$(uuid)
TAG="p6k$(date +%s)"
DOM="zz-p6k-${T:0:8}.test"
PW="Dk$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-7q"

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
scim() {  # keyfile method path [json] -> body in $WORK/out, prints the status (the key is read from a file, never echoed)
  local auth=(); [ -n "$1" ] && auth=(-H "@$WORK/$1.hdr")
  curl -s -m 60 -X "$2" "${auth[@]}" ${4:+-H 'Content-Type: application/scim+json'} -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$SCIM$3"
}
filter() { python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1]))' "$1"; }
roles() { q "SELECT array_to_string(roles, ',') || CASE WHEN disabled THEN ' disabled' ELSE '' END FROM web_users WHERE email = '$1'"; }

cleanup() {
  for t in "$T" "$T2"; do
    q "DELETE FROM web_users WHERE tenant_id = '$t'" >/dev/null
    q "DELETE FROM tenants WHERE id = '$t' AND slug LIKE 'zz-p6k-%'" >/dev/null || echo "could not delete test company $t"
  done
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id IN ('$T', '$T2')")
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

# --- two throwaway companies, an administrator each, a supervisor to take over, and the keys ---------------------
q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6k-${T:0:8}', 'Directory test', '$DOM'),
     ('$T2', 'zz-p6k-${T2:0:8}', 'Directory test 2', 'zz-p6k-${T2:0:8}.test')" >/dev/null || { echo "could not create the companies"; exit 1; }
for who in "$T:admin:tenant_admin" "$T:old:supervisor" "$T2:other:tenant_admin"; do
  IFS=: read -r t n r <<<"$who"
  body=$(jq -nc --arg m "$n.$TAG@$DOM" --arg n "Dir $n" --arg r "$r" --arg p "$PW" '{email: $m, display_name: $n, roles: [$r], password: $p}')
  c=$(http root POST "/tenants/$t/users" "$body"); [ "$c" = 201 ] || { echo "could not create $n ($c)"; exit 1; }
done
for n in admin other; do [ "$(login "$n" "$n.$TAG@$DOM" "$PW")" = 200 ] || { echo "$n sign-in failed"; exit 1; }; done
mkkey() {  # jar tid scope file
  local c; c=$(http "$1" POST "/tenants/$2/api-keys" "$(jq -nc --arg s "$3" '{name: "Directory test", scopes: [$s]}')")
  [ "$c" = 201 ] || { echo "could not create a key ($c)"; exit 1; }
  jq -r '"Authorization: Bearer " + .key' "$WORK/out" > "$WORK/$4.hdr"; chmod 600 "$WORK/$4.hdr"; : > "$WORK/out"
}
mkkey admin "$T" directory:write dir; mkkey admin "$T" callbacks:read cb; mkkey other "$T2" directory:write dir2
OLD="old.$TAG@$DOM"; LENA="lena.$TAG@$DOM"; ADMIN="admin.$TAG@$DOM"
user_json() { jq -nc --arg u "$1" --arg d "$2" '{schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: $u, active: true, externalId: ("ext-" + $u),
  displayName: $d, name: {givenName: ($d | split(" ")[0]), familyName: "Test"}, emails: [{primary: true, type: "work", value: $u}]}'; }
find_id() { scim dir GET "/Users?filter=$(filter "userName eq \"$1\"")" >/dev/null; jq -r '.Resources[0].id // empty' "$WORK/out"; }

check_key() {
  local none cb err cfg
  none=$(scim "" GET /Users); cb=$(scim cb GET /Users); err=$(jq -c '{schemas, status}' "$WORK/out")
  cfg=$(scim dir GET /ServiceProviderConfig); local patch; patch=$(jq -r .patch.supported "$WORK/out")
  info "no key $none; a callbacks key $cb $err; ServiceProviderConfig $cfg (patch $patch)"
  [ "$none" = 401 ] && [ "$cb" = 403 ] && [ "$err" = '{"schemas":["urn:ietf:params:scim:api:messages:2.0:Error"],"status":"403"}' ] && [ "$cfg" = 200 ] && [ "$patch" = true ] &&
    pass key "SCIM needs a key with directory:write (none 401, another scope 403, SCIM errors)" || fail key "none $none cb $cb $err cfg $cfg"
}

check_create() {
  local miss c again hit r
  scim dir GET "/Users?filter=$(filter "userName eq \"$LENA\"")" >/dev/null; miss=$(jq -r .totalResults "$WORK/out")
  c=$(scim dir POST /Users "$(user_json "$LENA" "Lena Brooks")"); local active; active=$(jq -r .active "$WORK/out")
  again=$(scim dir POST /Users "$(user_json "$LENA" "Lena Brooks")"); local st; st=$(jq -r .scimType "$WORK/out")
  hit=$(find_id "$LENA"); r=$(roles "$LENA")
  info "before: $miss found; create $c (active $active); again $again $st; filter finds ${hit:0:8}; roles $r"
  [ "$miss" = 0 ] && [ "$c" = 201 ] && [ "$active" = true ] && [ "$again" = 409 ] && [ "$st" = uniqueness ] && [ -n "$hit" ] && [ "$r" = agent ] &&
    pass create "matched by userName (none), created with the default role, a second create is 409 uniqueness" ||
    fail create "miss $miss create $c again $again $st hit $hit roles $r"
}

check_disable() {
  local id me p me2 st again
  id=$(find_id "$OLD")
  [ "$(login old "$OLD" "$PW")" = 200 ] || { fail disable "old sign-in failed"; return; }
  me=$(http old GET /auth/me)
  p=$(scim dir PATCH "/Users/$id" "$(jq -nc --arg s "$PATCHOP" '{schemas: [$s], Operations: [{op: "Replace", path: "active", value: "False"}]}')")
  st=$(jq -r .active "$WORK/out"); me2=$(http old GET /auth/me); again=$(login old2 "$OLD" "$PW")
  local taken; taken=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND action = 'directory.user_taken_over'")
  info "existing supervisor found ${id:0:8}; signed in $me; PATCH active \"False\" $p -> active $st; their session now $me2; new sign-in $again; taken over $taken"
  [ -n "$id" ] && [ "$me" = 200 ] && [ "$p" = 200 ] && [ "$st" = false ] && [ "$me2" = 401 ] && [ "$again" != 200 ] && [ "$taken" = 1 ] &&
    pass disable "an existing person is taken over at the first change; PATCH active \"False\" ends their session and sign-in" ||
    fail disable "id $id me $me patch $p $st me2 $me2 again $again taken $taken"
}

check_groups() {
  local lena admin put g a r1 r2 r3 kept off
  lena=$(find_id "$LENA"); admin=$(find_id "$ADMIN")
  put=$(http admin PUT "/tenants/$T/directory-sync" '{"manage_roles": true, "default_roles": ["agent"], "role_map": [{"group": "ZC Supervisors", "roles": ["supervisor", "agent"]}, {"group": "g-admins", "roles": ["tenant_admin"]}]}')
  g=$(scim dir POST /Groups "$(jq -nc --arg l "$lena" '{displayName: "ZC Supervisors", externalId: "g-sup", members: [{value: $l}]}')"); local gid; gid=$(jq -r .id "$WORK/out")
  r1=$(roles "$LENA")
  a=$(scim dir POST /Groups '{"displayName": "Admins", "externalId": "g-admins", "members": []}'); local aid; aid=$(jq -r .id "$WORK/out")
  scim dir PATCH "/Groups/$gid" "$(jq -nc --arg s "$PATCHOP" --arg l "$lena" '{schemas: [$s], Operations: [{op: "Remove", path: ("members[value eq \"" + $l + "\"]")}]}')" >/dev/null
  r2=$(roles "$LENA")
  # The company's administrator, taken over and in no admin group, is its last administrator: kept.
  scim dir PATCH "/Users/$admin" "$(jq -nc --arg s "$PATCHOP" '{schemas: [$s], Operations: [{op: "Replace", path: "externalId", value: "ext-admin"}]}')" >/dev/null
  scim dir PATCH "/Groups/$gid" "$(jq -nc --arg s "$PATCHOP" --arg a "$admin" '{schemas: [$s], Operations: [{op: "Add", path: "members", value: [{value: $a}]}]}')" >/dev/null
  r3=$(roles "$ADMIN"); kept=$(q "SELECT count(*) FROM audit_log WHERE tenant_id = '$T' AND action = 'directory.roles_kept'")
  off=$(scim dir PATCH "/Users/$admin" "$(jq -nc --arg s "$PATCHOP" '{schemas: [$s], Operations: [{op: "Replace", path: "active", value: "False"}]}')")
  info "rules $put; group $g -> Lena $r1; Admins group $a; removed from ZC Supervisors -> Lena $r2; last administrator in ZC Supervisors -> $r3 (kept $kept); disabling them $off"
  [ "$put" = 200 ] && [ "$g" = 201 ] && [ "$r1" = "supervisor,agent" ] && [ "$a" = 201 ] && [ "$r2" = agent ] && [ "$r3" = tenant_admin ] && [ "${kept:-0}" -ge 1 ] && [ "$off" = 409 ] &&
    pass groups "groups set roles (added: the group's roles; removed: the default), and the last administrator is kept (roles kept, disable 409)" ||
    fail groups "put $put g $g r1 $r1 a $a r2 $r2 r3 $r3 kept $kept off $off"
}

check_delete() {
  local c id d r gone acts
  c=$(scim dir POST /Users "$(user_json "temp.$TAG@$DOM" "Temp Person")"); id=$(jq -r .id "$WORK/out")
  d=$(scim dir DELETE "/Users/$id"); r=$(roles "temp.$TAG@$DOM"); gone=$(scim dir GET "/Users/$id")
  acts=$(q "SELECT string_agg(DISTINCT action, ',' ORDER BY action) FROM audit_log WHERE tenant_id = '$T' AND action LIKE 'directory.%' AND actor_user_id IS NULL AND detail ? 'api_key_id'")
  info "create $c, DELETE $d -> $r, GET then $gone; audit: $acts"
  [ "$c" = 201 ] && [ "$d" = 204 ] && [ "$r" = "agent disabled" ] && [ "$gone" = 404 ] &&
    [[ "$acts" == *directory.user_created* ]] && [[ "$acts" == *directory.user_disabled* ]] && [[ "$acts" == *directory.user_removed* ]] && [[ "$acts" == *directory.roles_changed* ]] &&
    pass delete "DELETE disables and the directory forgets them; every change audited with the key's id" || fail delete "c $c d $d r $r gone $gone acts $acts"
}

check_isolation() {
  local lena u g dup
  lena=$(find_id "$LENA")
  u=$(scim dir2 GET "/Users/$lena"); g=$(scim dir2 GET /Groups); local gn; gn=$(jq -r .totalResults "$WORK/out")
  dup=$(scim dir2 POST /Users "$(user_json "$LENA" "Lena Again")")
  info "the other company's key: Lena $u, groups $g ($gn), creating Lena's e-mail $dup"
  [ "$u" = 404 ] && [ "$g" = 200 ] && [ "$gn" = 0 ] && [ "$dup" = 409 ] &&
    pass isolation "another company's key sees none of it and cannot take this company's e-mail" || fail isolation "u $u g $g $gn dup $dup"
}

for c in "${CHECKS[@]}"; do
  case "$c" in
    key) check_key ;; create) check_create ;; disable) check_disable ;; groups) check_groups ;; delete) check_delete ;; isolation) check_isolation ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6k SUMMARY ====="
for l in "${SUMMARY[@]}"; do echo "$l"; done
n=0; for l in "${SUMMARY[@]}"; do [[ "$l" == PASS* ]] && n=$((n + 1)); done
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS ($n/${#SUMMARY[@]})" || echo "RESULT: FAILURES ($n/${#SUMMARY[@]} passed)"
exit "$FAILED"
