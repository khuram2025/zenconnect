#!/usr/bin/env bash
# ZenConnect Phase 3b: public API, API keys and signed webhooks (build plan P3-13, ADR 0028, migration 085).
# An outside script (curl from the host) uses an API key to ask for a callback; ZenConnect delivers the
# signed callback.requested webhook to a receiver on the host, which checks the Standard Webhooks signature.
#   portal    the developer guide (/api/public/docs) and /api/public/v1/openapi.json are served, generated
#             from services/web-admin/openapi-public.json (the file CI lints and the tests check)
#   callback  the script creates a callback with its key; the receiver gets callback.requested, signed
#             with the subscription's secret, within 30 s
#   retry     the same external_ref again returns the first request and sends no second webhook
#   scope     a read-only key may list callbacks but not create them (403); another company's key sees nothing
#   rate      a key limited to 2 requests a minute gets 429 with Retry-After on the 3rd
#   stats     the webhook's 24-hour statistics and delivery log show the delivery and its answer time
#   revoke    a revoked key stops working within 60 s
#   tests/phase3b_test.sh        all checks (in order; each builds on the one before)
# Run as the stack's owner (docker access). Signs in as the platform admin from secrets/web-admin-logins.txt
# (read by this script only). Two throwaway companies are deleted at the end. Nothing leaves the host.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p3b.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
KEYS="$COMPOSE_DIR/secrets/acd-dev-keys"
WA=${P3B_WEB_ADMIN:-http://127.0.0.1:8090}
PUB="$WA/api/public/v1"
PORT=${P3B_RECEIVER_PORT:-18197}

ALL=(portal callback retry scope rate stats revoke)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }

TID=$(python3 -c 'import uuid; print(uuid.uuid4())'); SLUG="zz-p3b-${TID:0:8}"
TID2=$(python3 -c 'import uuid; print(uuid.uuid4())'); SLUG2="zz-p3b-${TID2:0:8}"
JAR="$WORK/jar"
console() {  # method path [json] -> body in $WORK/out.json, prints the HTTP status
  curl -s -m 15 -X "$1" -b "$JAR" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out.json" -w '%{http_code}' ${3:+--data-binary "$3"} "$WA/api/v1$2"
}
pub() {  # key method path [json] -> body in $WORK/pub.json and headers in $WORK/pub.h, prints the HTTP status
  curl -s -m 15 -X "$2" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -D "$WORK/pub.h" \
    -o "$WORK/pub.json" -w '%{http_code}' ${4:+--data-binary "$4"} "$PUB$3"
}
tok() { "$KEYS/devtoken" -keys "$KEYS" -tid "$TID" -sub zc-test-admin -roles tenant_admin -aud integrations; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TID/integrations"
int_api() {  # method path [json] -> body
  curl -s -m 15 -X "$1" -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "$INT$2"
}
new_key() {  # tenant name scopes_json rate -> key (console)
  local c; c=$(console POST "/tenants/$1/api-keys" "$(jq -nc --arg n "$2" --argjson s "$3" --argjson r "$4" '{name: $n, scopes: $s, rate_per_minute: $r}')")
  [ "$c" = 201 ] && jq -r .key "$WORK/out.json" || { info "new key $2 -> $c $(cat "$WORK/out.json")" >&2; echo ""; }
}

RECV_PID=""
cleanup() {
  [ -n "$RECV_PID" ] && kill "$RECV_PID" 2>/dev/null
  sql -c "DELETE FROM tenants WHERE id IN ('$TID', '$TID2')" >/dev/null </dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
code=$(jq -nc --arg e admin@zenconnect.local --arg p "$pw" '{email: $e, password: $p}' |
  curl -s -c "$JAR" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' --data-binary @- "$WA/api/v1/auth/login")
unset pw
[ "$code" = 200 ] || { echo "platform admin sign-in failed ($code)"; exit 1; }
sql >/dev/null <<SQL || { echo "setup failed"; exit 1; }
INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$TID', '$SLUG', 'phase 3b test', '$SLUG.test'), ('$TID2', '$SLUG2', 'phase 3b other', '$SLUG2.test');
INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$TID', 'zz_callbacks', 'Phase 3b callbacks', '8001');
SQL

# Webhook receiver on the host: records each delivery and checks its signature with the secret in $WORK/secret.
cat >"$WORK/recv.py" <<'PY'
import base64, hashlib, hmac, json, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
work, port = sys.argv[1], int(sys.argv[2])
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", "0")))
        try:
            secret = open(work + "/secret").read().strip()
            key = base64.b64decode(secret.removeprefix("whsec_"))
            mid, ts = self.headers["webhook-id"], self.headers["webhook-timestamp"]
            want = base64.b64encode(hmac.new(key, f"{mid}.{ts}.".encode() + body, hashlib.sha256).digest()).decode()
            valid = any(hmac.compare_digest(s.removeprefix("v1,"), want) for s in self.headers["webhook-signature"].split()) and abs(time.time() - int(ts)) < 300
        except Exception as e:
            valid, mid = False, str(e)
        ev = json.loads(body or b"{}")
        with open(work + "/hooks.jsonl", "a") as f:
            f.write(json.dumps({"id": mid, "valid": valid, "type": ev.get("type"), "data": ev.get("data"), "at": time.time()}) + "\n")
        self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
HTTPServer(("0.0.0.0", port), H).serve_forever()
PY
: >"$WORK/hooks.jsonl"
python3 "$WORK/recv.py" "$WORK" "$PORT" & RECV_PID=$!
# The integrations container reaches the host through its network's gateway address.
GWIP=$(docker inspect "$("${DC[@]}" ps -q integrations)" -f '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}' | awk '{print $1}')
[ -n "$GWIP" ] || { echo "no gateway address for the integrations container"; exit 1; }
int_api POST /egress_allow "$(jq -nc --arg c "$GWIP/32" '{cidr: $c, note: "phase 3b receiver on the host"}')" >/dev/null
SUB=$(int_api POST /webhooks "$(jq -nc --arg u "http://$GWIP:$PORT/hook" '{name: "phase 3b receiver", url: $u, events: ["callback.requested", "callback.cancelled"]}')")
SUB_ID=$(jq -r '.id // empty' <<<"$SUB"); jq -r '.secret // empty' <<<"$SUB" >"$WORK/secret"
[ -n "$SUB_ID" ] && [ -s "$WORK/secret" ] || { echo "webhook subscription not created: ${SUB:0:300}"; exit 1; }
info "companies $TID / $TID2, receiver http://$GWIP:$PORT/hook (allowed), subscription $SUB_ID"
KEY=$(new_key "$TID" "phase 3b script" '["callbacks:write"]' 60)
[ -n "$KEY" ] || { echo "API key not created"; exit 1; }

hooks_for() { jq -sc --arg id "$1" --arg t "$2" '[.[] | select(.type == $t and .data.callback_id == $id)]' "$WORK/hooks.jsonl"; }

check_portal() {
  local d o same
  d=$(curl -s -m 10 -o "$WORK/docs.html" -w '%{http_code}' "$WA/api/public/docs")
  o=$(curl -s -m 10 -o "$WORK/openapi.json" -w '%{http_code}' "$PUB/openapi.json")
  same=$(cmp -s <(jq -S . "$WORK/openapi.json") <(jq -S . "$ROOT/services/web-admin/openapi-public.json") && echo yes || echo no)
  info "docs $d ($(wc -c <"$WORK/docs.html") bytes), openapi.json $o, same as services/web-admin/openapi-public.json: $same"
  if [ "$d" = 200 ] && grep -q "Ask for a callback" "$WORK/docs.html" && grep -q "webhook-signature" "$WORK/docs.html" && [ "$o" = 200 ] && [ "$same" = yes ]; then
    pass portal "developer guide and OpenAPI document served from the file CI tests"
  else fail portal "docs=$d openapi=$o same=$same"; fi
}

check_callback() {
  local c t0 got
  REF="p3b-$$-$RANDOM"
  t0=$(date +%s%N)
  c=$(pub "$KEY" POST /callbacks "$(jq -nc --arg r "$REF" '{phone: "+999555010203", name: "Sample Customer", queue_number: "8001", note: "Order ZC100004", external_ref: $r}')")
  CB=$(jq -r '.id // empty' "$WORK/pub.json")
  for ((i = 0; i < 60; i++)); do got=$(hooks_for "$CB" zc.callback.requested); [ "$(jq length <<<"$got")" -ge 1 ] && break; sleep 0.5; done
  info "POST /callbacks -> $c $(jq -c '{id, status}' "$WORK/pub.json"); webhook $(jq -c '.[0] | {id, valid, type}' <<<"$got") after $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  if [ "$c" = 201 ] && [ -n "$CB" ] && [ "$(jq -r '.[0].valid' <<<"$got")" = true ] && [ "$(jq -r '.[0].data.phone' <<<"$got")" = "+999555010203" ]; then
    pass callback "outside script made callback $CB; signed webhook received and verified in $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  else fail callback "create=$c webhook=$got"; fi
}

check_retry() {
  local c id n
  c=$(pub "$KEY" POST /callbacks "$(jq -nc --arg r "$REF" '{phone: "+999555010203", external_ref: $r}')"); id=$(jq -r '.id // empty' "$WORK/pub.json")
  sleep 5; n=$(hooks_for "$CB" zc.callback.requested | jq length)
  info "same external_ref -> $c $id; requested webhooks for it: $n"
  if [ "$c" = 200 ] && [ "$id" = "$CB" ] && [ "$n" = 1 ]; then pass retry "a retried request returns the first one and sends no second webhook"
  else fail retry "status=$c id=$id webhooks=$n"; fi
}

check_scope() {
  local rk ok_list no_create other
  rk=$(new_key "$TID" "phase 3b reader" '["callbacks:read"]' 60)
  ok_list=$(pub "$rk" GET "/callbacks?limit=5")
  no_create=$(pub "$rk" POST /callbacks '{"phone":"+999555010204"}')
  local ok2; ok2=$(new_key "$TID2" "phase 3b other company" '["callbacks:write"]' 60)
  other=$(pub "$ok2" GET "/callbacks/$CB")
  info "reader: list $ok_list, create $no_create; other company's key reads $CB -> $other"
  if [ "$ok_list" = 200 ] && [ "$no_create" = 403 ] && [ "$other" = 404 ]; then pass scope "scopes and companies are enforced"
  else fail scope "list=$ok_list create=$no_create other=$other"; fi
}

check_rate() {
  local k a b c ra
  k=$(new_key "$TID" "phase 3b slow" '["callbacks:read"]' 2)
  # Start at the beginning of a minute window so all three calls share it.
  local s; s=$(date +%S); s=${s#0}; [ "$s" -gt 50 ] && sleep $((61 - s))
  a=$(pub "$k" GET /me); b=$(pub "$k" GET /me); c=$(pub "$k" GET /me)
  ra=$(awk 'tolower($1) == "retry-after:" {print $2}' "$WORK/pub.h" | tr -d '\r')
  info "limit 2/min: $a $b $c, Retry-After ${ra:-none}"
  if [ "$a" = 200 ] && [ "$b" = 200 ] && [ "$c" = 429 ] && [ -n "$ra" ]; then pass rate "third request in a minute refused with Retry-After ${ra}s"
  else fail rate "$a $b $c retry-after=$ra"; fi
}

check_stats() {
  local s d
  s=$(int_api GET /webhooks | jq -c --arg id "$SUB_ID" '.items[] | select(.id == $id) | .stats_24h')
  d=$(int_api GET "/webhooks/$SUB_ID/deliveries?limit=5" | jq -c '[.items[] | {event_type, status, response_status, latency_ms}] | .[0]')
  info "stats $s; latest delivery $d"
  if [ "$(jq -r .delivered <<<"$s")" -ge 1 ] && [ "$(jq -r .last_response_status <<<"$s")" = 200 ] && [ "$(jq -r .status <<<"$d")" = delivered ]; then
    pass stats "delivery statistics: $(jq -r .delivered <<<"$s") delivered, average $(jq -r .avg_latency_ms <<<"$s") ms"
  else fail stats "stats=$s delivery=$d"; fi
}

check_revoke() {
  local id c t0 took=-1
  console GET "/tenants/$TID/api-keys" >/dev/null
  id=$(jq -r '.items[] | select(.name == "phase 3b script") | .id' "$WORK/out.json")
  [ "$(pub "$KEY" GET /me)" = 200 ] || info "key did not work before revoking"
  c=$(console POST "/tenants/$TID/api-keys/$id/revoke" '{}'); t0=$(date +%s)
  for ((i = 0; i < 35; i++)); do
    if [ "$(pub "$KEY" GET /me)" = 401 ]; then took=$(( $(date +%s) - t0 )); break; fi
    sleep 2
  done
  info "revoke -> $c; refused after ${took}s ($(jq -r .detail "$WORK/pub.json"))"
  if [ "$c" = 200 ] && [ "$took" -ge 0 ] && [ "$took" -le 60 ]; then pass revoke "revoked key refused after ${took}s"
  else fail revoke "revoke=$c took=$took"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "== phase 3b summary =="; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
