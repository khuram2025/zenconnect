#!/usr/bin/env bash
# ZenConnect Phase 6o: which colleagues have a phone signed in (GET /tenants/:tid/agent/phones, P1-07), on a running
# stack, in a throwaway company (zz-p6o-*) that the test creates and deletes. Read only for every other company.
#   company   a member of the new company gets 200 with no phone online (pbx-control answered through NATS);
#             signed out 401; another company 404
#   live      for every company the phone system has a directory or a registration for, the platform admin's answer equals
#             FreeSWITCH's registrations for that company's SIP domain, minus hidden staff (read only)
#   tests/phase6o_test.sh            all checks
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6o.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(company live)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6o$(date +%s)"
DOM="zz-p6o.test"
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
# Statuses of several GETs as one string: who path...
gets() { local who=$1 p out=""; shift; for p in "$@"; do out+="$(http "$who" GET "${p//:t/$T}") "; done; echo "${out% }"; }

fs() { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }

cleanup() {
  q "DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6o-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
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

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6o-${T:0:8}', 'Phones test', 'zz-p6o-${T:0:8}.test')" >/dev/null
c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "agent.$TAG@$DOM" --arg p "$PW" '{email: $e, display_name: "Phones agent", roles: ["agent"], password: $p}')")
[ "$c" = 201 ] || { echo "could not create the agent ($c)"; exit 1; }
[ "$(login agent "agent.$TAG@$DOM" "$PW")" = 200 ] || { echo "agent sign-in failed"; exit 1; }

check_company() {
  local s body other anon
  s=$(http agent GET "/tenants/$T/agent/phones"); body=$(cat "$WORK/out")
  other=$(q "SELECT id FROM tenants WHERE id <> '$T' ORDER BY created_at LIMIT 1")
  other=$(http agent GET "/tenants/$other/agent/phones")
  anon=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$WA/tenants/$T/agent/phones")
  if [ "$s" = 200 ] && jq -e '.online == [] and (.checked_at | type) == "string"' <<<"$body" >/dev/null && [ "$other $anon" = "404 401" ]; then
    pass company "new company (no extensions on the phone system yet): 200, no phone online; another company 404; signed out 401"
  else fail company "status $s $(jq -c . <<<"$body" 2>/dev/null | head -c 200); other $other; signed out $anon"; fi
}

check_live() {
  local regs realms n=0 bad=0 realm tid want got
  regs=$(fs "show registrations as json")
  # Every company the phone system has a directory for, plus any realm with a registration.
  realms=$( { jq -r '(.rows // [])[] | .realm' <<<"$regs" 2>/dev/null
              "${DC[@]}" exec -T pbx-control sh -c 'ls /zen/directory' </dev/null | sed -n 's/\.xml$//p'; } | tr 'A-Z' 'a-z' | sort -u)
  for realm in $realms; do
    tid=$(q "SELECT id FROM tenants WHERE lower(sip_domain) = '$realm'")
    [ -n "$tid" ] || continue
    n=$((n + 1))
    local exts; exts=$(jq -r --arg r "$realm" '[(.rows // [])[] | select((.realm | ascii_downcase) == $r and ((.reg_user // "") | test("^[0-9]{2,8}$"))) | .reg_user] | unique | map("'"'"'" + . + "'"'"'") | join(",")' <<<"$regs")
    [ -n "$exts" ] || exts="'-'"
    want=$(q "SELECT coalesce(string_agg(s.username, ' ' ORDER BY s.username), '') FROM sip_subscribers s
              WHERE s.tenant_id = '$tid' AND s.username IN ($exts)
                AND NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)")
    [ "$(http root GET "/tenants/$tid/agent/phones")" = 200 ] || { bad=$((bad + 1)); info "company of $realm: status $(cat "$WORK/out" | head -c 120)"; continue; }
    got=$(jq -r '.online | join(" ")' "$WORK/out")
    info "$realm: phone system $(jq -r --arg r "$realm" '[(.rows // [])[] | select((.realm | ascii_downcase) == $r)] | length' <<<"$regs") registrations; online answer: ${got:-none}"
    [ "$got" = "$want" ] || { bad=$((bad + 1)); info "  expected: ${want:-none}"; }
  done
  if [ "$bad" = 0 ]; then
    pass live "$n companies on the phone system: every answer equals the phone system's registrations (hidden staff left out)"
  else fail live "$bad of $n companies differ"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo; echo "===== PHASE 6o SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
P=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); N=${#SUMMARY[@]}
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS ($P/$N)" || echo "RESULT: FAIL ($P/$N)"
exit $FAILED
