#!/usr/bin/env bash
# ZenConnect Phase 6n: audit receipts, the outside copy of the audit chain (ADR 0027 s5) on a running stack, in a
# throwaway company (zz-p6n-*) that the test creates and deletes. Never touches acme, globex or the demo companies.
#   receipt   the receipt names the chain head (position, fingerprint); checking it says it matches, also after newer
#             entries; a receipt with another fingerprint says "changed"; a malformed one is refused (422)
#   rewrite   a database superuser edits the test company's first entry and recomputes every hash and the head:
#             the chain check passes, the receipt from before says "changed" and the check is in the audit log
#   access    auditor reads and checks receipts; agent 403; another company's admin 404
#   tests/phase6n_test.sh            all checks
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6n.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(receipt rewrite access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6n$(date +%s)"
DOM="zz-p6n.test"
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

cleanup() {
  q "DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6n-%'" >/dev/null || echo "could not delete test company $T"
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

q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6n-${T:0:8}', 'Receipt test', 'zz-p6n-${T:0:8}.test')" >/dev/null
for r in tenant_admin auditor agent; do
  c=$(http root POST "/tenants/$T/users" "$(jq -nc --arg e "$r.$TAG@$DOM" --arg r "$r" --arg p "$PW" '{email: $e, display_name: ("Receipt " + $r), roles: [$r], password: $p}')")
  [ "$c" = 201 ] || { echo "could not create $r ($c: $(jq -c '.errors // .detail' "$WORK/out"))"; exit 1; }
done
[ "$(login admin "tenant_admin.$TAG@$DOM" "$PW")" = 200 ] || { echo "admin sign-in failed"; exit 1; }
# The user rows above are audit entries; seal them now instead of waiting for the minute job.
seal() { q "SELECT audit_seal()" >/dev/null; }
seal
RECEIPT=""

check_receipt() {
  local s o1 o2 o3 bad
  s=$(http admin GET "/tenants/$T/audit/integrity/receipt"); [ "$s" = 200 ] || { fail receipt "receipt $s"; return; }
  RECEIPT=$(cat "$WORK/out")
  [ "$(jq -r '.format + " " + .company_id' <<<"$RECEIPT")" = "zenconnect-audit-receipt/1 $T" ] && jq -e '.seq >= 3 and (.hash | test("^[0-9a-f]{64}$"))' <<<"$RECEIPT" >/dev/null \
    || { fail receipt "receipt $(jq -c '{format, seq}' <<<"$RECEIPT")"; return; }
  http admin POST "/tenants/$T/audit/integrity/receipt-check" "$RECEIPT" >/dev/null; o1=$(jq -r .outcome "$WORK/out")
  seal
  http admin POST "/tenants/$T/audit/integrity/receipt-check" "$RECEIPT" >/dev/null; o2=$(jq -r .outcome "$WORK/out")
  http admin POST "/tenants/$T/audit/integrity/receipt-check" "$(jq -c '.hash = ("0" * 64)' <<<"$RECEIPT")" >/dev/null; o3=$(jq -r .outcome "$WORK/out")
  bad=$(http admin POST "/tenants/$T/audit/integrity/receipt-check" '{"seq": "x", "hash": "y"}')
  if [ "$o1 $o2 $o3 $bad" = "matches matches changed 422" ]; then
    pass receipt "receipt at position $(jq -r .seq <<<"$RECEIPT") matches, still after newer entries; another fingerprint: changed; malformed: 422"
  else fail receipt "$o1 $o2 $o3 $bad"; fi
}

check_rewrite() {
  [ -n "$RECEIPT" ] || { fail rewrite "no receipt (run with receipt)"; return; }
  local first ok out
  first=$(q "SELECT id FROM audit_log WHERE tenant_id = '$T' AND seal_seq = 1")
  q "UPDATE audit_log SET detail = detail || '{\"note\":\"rewritten by phase6n\"}' WHERE id = $first" >/dev/null
  q "DO \$\$ DECLARE r record; prev text := repeat('0', 64); h text; BEGIN
       FOR r IN SELECT * FROM audit_log WHERE tenant_id = '$T' AND seal_seq IS NOT NULL ORDER BY seal_seq LOOP
         h := audit_row_hash(prev, audit_row_canon(r.id, r.tenant_id, r.actor_user_id, r.action, r.target, r.detail, r.at));
         UPDATE audit_log SET prev_hash = prev, row_hash = h WHERE id = r.id; prev := h;
       END LOOP;
       UPDATE audit_chain_heads SET last_hash = prev WHERE tenant_id = '$T'; END \$\$" >/dev/null
  http admin POST "/tenants/$T/audit/integrity/check" >/dev/null; ok=$(jq -r .ok "$WORK/out")
  http admin POST "/tenants/$T/audit/integrity/receipt-check" "$RECEIPT" >/dev/null; out=$(jq -r '"\(.outcome) chain_ok=\(.chain_ok)"' "$WORK/out")
  local logged; logged=$(q "SELECT detail->>'outcome' FROM audit_log WHERE tenant_id = '$T' AND action = 'audit.receipt_checked' ORDER BY id DESC LIMIT 1")
  if [ "$ok" = true ] && [ "$out" = "changed chain_ok=true" ] && [ "$logged" = changed ]; then
    pass rewrite "chain rewritten from scratch: chain check passes, the earlier receipt says changed, and that is in the audit log"
  else fail rewrite "chain check ok=$ok receipt $out logged $logged"; fi
}

check_access() {
  local a b c d nw
  [ "$(login auditor "auditor.$TAG@$DOM" "$PW")" = 200 ] && [ "$(login agent "agent.$TAG@$DOM" "$PW")" = 200 ] || { fail access "sign-in failed"; return; }
  a=$(http auditor GET "/tenants/$T/audit/integrity/receipt")
  b=$(http auditor POST "/tenants/$T/audit/integrity/receipt-check" "$(cat "$WORK/out")")
  c=$(http agent GET "/tenants/$T/audit/integrity/receipt")
  nw=$(q "SELECT id FROM tenants WHERE slug = 'northwind'"); d=""
  [ -n "$nw" ] && d=$(http admin GET "/tenants/$nw/audit/integrity/receipt")
  if [ "$a $b $c" = "200 200 403" ] && { [ -z "$nw" ] || [ "$d" = 404 ] || [ "$d" = 403 ]; }; then
    pass access "auditor reads and checks receipts; agent 403; another company's admin $d"
  else fail access "auditor $a/$b agent $c other $d"; fi
}

for c in "${CHECKS[@]}"; do
  case $c in
    receipt) check_receipt ;; rewrite) check_rewrite ;; access) check_access ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6n SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
