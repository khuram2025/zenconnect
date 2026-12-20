#!/usr/bin/env bash
# ZenConnect Phase 8a: phone app set-up by QR code (migration 125, routes/mobile.ts, /auth/mobile-setup), on a running
# stack, in a throwaway company (zz-p8a-*) the test creates and deletes. No phone needed: the app's calls are made with curl.
#   ca       GET /mobile/ca.pem (no sign-in) is the certificate only; its SHA-256 equals the QR code's fingerprint
#   code     an admin makes a one-time code: QR link, only a hash stored, no password or SIP secret in the answer
#   redeem   the code gives a bearer token for that person; the console lists the phone
#   once     a used code is refused
#   signout  the admin signs the phone out; its token stops working
#   cancel   cancelled and made-up codes are refused
#   tests/phase8a_test.sh [check...]
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p8a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(ca code redeem once signout cancel)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p8a$(date +%s)"
DOM="zz-p8a.test"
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
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p8a-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW TOKEN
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

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p8a-${T:0:8}', 'Phone app test', 'zz-p8a-${T:0:8}.test')" >/dev/null
SLUG="zz-p8a-${T:0:8}"
c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "admin.$TAG@$DOM" --arg p "$PW" '{email: $e, display_name: "Passwords admin", roles: ["tenant_admin"], password: $p}')")
[ "$c" = 201 ] || { echo "could not create the company admin ($c)"; exit 1; }
[ "$(login admin "admin.$TAG@$DOM" "$PW")" = 200 ] || { echo "company admin sign-in failed"; exit 1; }
c=$(http admin POST "/tenants/$T/users" "$(jq -nc --arg e "agent.$TAG@$DOM" '{email: $e, display_name: "Phone app agent", roles: ["agent"]}')")
[ "$c" = 201 ] || { echo "could not create the agent ($c)"; exit 1; }
AGENT_ID=$(jq -r .id "$WORK/out")
CODE=""; FP=""; DEV=""; TOKEN=""
redeem() {  # code -> status; body in $WORK/out
  curl -s -m 30 -X POST -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' -o "$WORK/out" -w '%{http_code}' \
    --data-binary "$(jq -nc --arg c "$1" '{code: $c, via: "qr", device_name: "Test Pixel", platform: "android", app_version: "0.1.0"}')" "$WA/auth/mobile-setup"
}
bearer() { curl -s -m 30 -H "Authorization: Bearer $TOKEN" -o "$WORK/out" -w '%{http_code}' "$WA$1"; }

check_ca() {
  local s fp_file
  s=$(curl -s -m 20 -o "$WORK/ca.pem" -w '%{http_code}' "$WA/mobile/ca.pem")
  fp_file=$(openssl x509 -in "$WORK/ca.pem" -outform der 2>/dev/null | sha256sum | cut -d' ' -f1)
  http admin GET "/tenants/$T/users/$AGENT_ID/mobile-setup" >/dev/null; FP=$(jq -r '.ca_fingerprint // empty' "$WORK/out")
  if [ "$s" = 200 ] && [ -n "$FP" ] && [ "$fp_file" = "$FP" ] && ! grep -q "PRIVATE KEY" "$WORK/ca.pem"; then
    pass ca "the install's CA is served without sign-in (certificate only) and its SHA-256 equals the fingerprint the console puts in QR codes"
  else fail ca "status $s, served ${fp_file:0:12}, console ${FP:0:12}"; fi
}

check_code() {
  local c body
  c=$(http admin POST "/tenants/$T/users/$AGENT_ID/mobile-setup" '{}'); body=$(cat "$WORK/out")
  CODE=$(jq -r '.code // empty' <<<"$body")
  local url; url=$(jq -r '.setup_url // empty' <<<"$body")
  local stored; stored=$(q "SELECT count(*) FROM mobile_setup_codes WHERE user_id = '$AGENT_ID' AND code_hash ~ '^[0-9a-f]{64}$' AND used_at IS NULL")
  local plain; plain=$(q "SELECT count(*) FROM mobile_setup_codes WHERE user_id = '$AGENT_ID' AND code_hash ILIKE '%$(tr -d - <<<"$CODE")%'")
  if [ "$c" = 201 ] && [ -n "$CODE" ] && [[ "$url" == *"/app/setup#c="* ]] && [ "$stored" = 1 ] && [ "$plain" = 0 ] \
     && ! jq -e 'has("password") or has("sip_password")' <<<"$body" >/dev/null; then
    pass code "admin makes a one-time set-up code: 201 with QR link; only its hash is stored; no password or SIP secret in the answer"
  else fail code "status $c, link ${url:0:40}, stored $stored, plain $plain"; fi
}

check_redeem() {
  local s me n
  s=$(redeem "$CODE"); TOKEN=$(jq -r '.access_token // empty' "$WORK/out"); DEV=$(jq -r '.device_id // empty' "$WORK/out")
  me=$(bearer /auth/me); local who; who=$(jq -r '.user.email // empty' "$WORK/out")
  http admin GET "/tenants/$T/users/$AGENT_ID/mobile-devices" >/dev/null; n=$(jq -r '[.devices[] | select(.signed_out_at == null)] | length' "$WORK/out")
  if [ "$s" = 200 ] && [ -n "$TOKEN" ] && [ "$me" = 200 ] && [ "$who" = "agent.$TAG@$DOM" ] && [ "$n" = 1 ]; then
    pass redeem "the phone app redeems the code: bearer token signs in as that person; the console lists one phone"
  else fail redeem "redeem $s, me $me as ${who:-nobody}, phones $n"; fi
}

check_once() {
  local s; s=$(redeem "$CODE")
  if [ "$s" = 401 ] && [ "$(jq -r .code "$WORK/out")" = setup_code_invalid ]; then
    pass once "the same code a second time: 401 setup_code_invalid"
  else fail once "second use $s"; fi
}

check_signout() {
  local s me
  s=$(http admin POST "/tenants/$T/users/$AGENT_ID/mobile-devices/$DEV/sign-out" '{}')
  me=$(bearer /auth/me)
  if [ "$s" = 204 ] && [ "$me" = 401 ]; then
    pass signout "admin signs the phone out from the console: its token stops working (401)"
  else fail signout "sign-out $s, phone token afterwards $me"; fi
}

check_cancel() {
  local c d s
  c=$(http admin POST "/tenants/$T/users/$AGENT_ID/mobile-setup" '{}'); local code2; code2=$(jq -r '.code // empty' "$WORK/out")
  d=$(http admin DELETE "/tenants/$T/users/$AGENT_ID/mobile-setup")
  s=$(redeem "$code2"); local g; g=$(redeem "ABCD-EFGH-JKLM")
  if [ "$c $d $s $g" = "201 204 401 401" ]; then
    pass cancel "a cancelled code and a made-up code are refused (401)"
  else fail cancel "new $c, cancel $d, cancelled code $s, made-up $g"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done

echo; echo "===== PHASE 8a SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
P=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); N=${#SUMMARY[@]}
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS ($P/$N)" || echo "RESULT: FAIL ($P/$N)"
exit $FAILED
