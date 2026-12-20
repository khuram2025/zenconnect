#!/usr/bin/env bash
# ZenConnect Phase 3a: no-code REST actions and writes that survive an outage (build plan P3-10, P3-14;
# ADR 0023 sections 10 and 11, migrations 083-084). Offline: a synthetic courier/payments API (the
# integrations image's /mockcourier) runs inside the integrations container for the test, and the
# built-in sandbox connector stands in for Oracle. Nothing leaves the stack.
#   blocked   before any address is allowed, a courier action on 127.0.0.1 is blocked; cloud metadata
#             (169.254.169.254) is blocked and cannot be allowed; an unlisted 10.x address is blocked
#   build     the courier-status action is built by API the way the console wizard does (template, token,
#             allow 127.0.0.1), tested with a tracking number, and answers with the mapped fields
#   secret    the token is stored AES-GCM encrypted: not in the database in clear, never returned
#   ai        an AI agent runs it through the gateway (custom_action_read, policy allow) and gets the
#             fields; time from creating the action to the AI's answer is reported (done when < 20 min)
#   outage    with the sandbox (Oracle stand-in) and the payments API down for P3A_OUTAGE_SECONDS (600):
#             reads fail fast with a sentence for the caller and offer_person; bookings, a case update and
#             a payment link made by the AI are queued, each answer says so and offers a person
#   drain     once both systems are back, every queued write is sent exactly once (bookings counted in
#             the sandbox, the case changed, one payment link at the payments API), none lost, audited
#   tests/phase3a_test.sh                 all checks (in order; each builds on the one before)
#   P3A_OUTAGE_SECONDS=60 tests/phase3a_test.sh    shorter outage for a quick run
# A throwaway company is created and deleted at the end. Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p3a.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
OUTAGE=${P3A_OUTAGE_SECONDS:-600}
MOCK=http://127.0.0.1:18096   # inside the integrations container

ALL=(blocked build secret ai outage drain)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }

TID=$(python3 -c 'import uuid; print(uuid.uuid4())')
SLUG="zz-p3a-${TID:0:8}"
KEYS="$COMPOSE_DIR/secrets/acd-dev-keys"
tok() { "$KEYS/devtoken" -keys "$KEYS" -tid "$TID" -sub "$3" -roles "$1" -aud "$2"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TID/integrations"
GW="http://127.0.0.1:8091/api/v1/tenants/$TID"
api() {  # method path who(ADMIN|RT) [json] -> "status body"; tokens live 5 min, so mint one per call
  local t out
  case "$3" in ADMIN) t=$(tok tenant_admin integrations zc-test-admin) ;; RT) t=$(tok agent integrations service:voice-agent) ;; *) t=$3 ;; esac
  out=$(curl -s -m 30 -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $t" -H 'Content-Type: application/json' \
                   ${4:+--data-binary "$4"} "$INT$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
CONV="p3a-$$-$RANDOM"
authorize() {  # tool tool_call_id args_json -> the gateway's reply (caller confirmed)
  curl -s -m 15 -X POST -H "Authorization: Bearer $(tok agent ai-gateway service:voice-agent)" -H 'Content-Type: application/json' \
    --data-binary "$(jq -nc --arg c "$CONV-$2" --arg id "$2" --arg n "$1" --argjson a "$3" \
      '{conversation_id: $c, tool_call: {id: $id, name: $n, arguments: $a}, context: {caller_confirmed: true}}')" \
    "$GW/ai/tool_authorizations"
}
ai_call() {  # tool tool_call_id args_json -> "status body" (authorized by the gateway, run by integrations)
  local a g; a=$(authorize "$1" "$2" "$3"); g=$(jq -r '.grant // empty' <<<"$a")
  [ -n "$g" ] || { echo "000 {\"gateway\":$(jq -c '.policy // .' <<<"$a" 2>/dev/null || echo null)}"; return; }
  api POST "/tools/$1/invoke" RT "$(jq -nc --argjson a "$3" --arg g "$g" --arg c "$CONV-$2" --arg id "$2" \
    '{arguments: $a, grant: $g, conversation_id: $c, tool_call_id: $id}')"
}
read_tool() { api POST "/tools/$1/invoke" RT "{\"arguments\":$2}"; }
action() {  # name json-definition -> id (creates or replaces)
  local r; r=$(api POST /custom_actions ADMIN "$2"); jq -r '.id // empty' <<<"$(body "$r")"
  [ "$(code "$r")" = 201 ] || info "create $1 -> ${r:0:300}" >&2
}
try_action() {  # id input_json -> test result (sent)
  api POST "/custom_actions/$1/test" ADMIN "$(jq -nc --argjson i "$2" '{input: $i, send: true}')" | cut -d' ' -f2-
}

CONN=""; MOCK_STARTED=""
cleanup() {
  if [ -n "$MOCK_STARTED" ] && [ -n "${STOP_ID:-}" ]; then try_action "$STOP_ID" '{}' >/dev/null 2>&1; fi
  sql -c "DELETE FROM tenants WHERE id = '$TID'" >/dev/null </dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

sql -c "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$TID', '$SLUG', 'phase 3a test', '$SLUG.test')" >/dev/null </dev/null \
  || { echo "setup failed"; exit 1; }
"${DC[@]}" exec -d -e MOCK_COURIER_ADDR=127.0.0.1:18096 -e MOCK_COURIER_TTL=45m integrations /mockcourier \
  || { echo "could not start /mockcourier in the integrations container (image older than this branch?)"; exit 1; }
MOCK_STARTED=1; sleep 1
info "company $TID ($SLUG), outage ${OUTAGE}s, conversation $CONV"

# Helper actions against the mock's own controls, through the product (the mock only listens inside the container).
STOP_ID=$(action mock_shutdown "$(jq -nc --arg u "$MOCK/mock/shutdown" '{name: "zz_mock_shutdown", label: "Stop mock", description: "test helper", kind: "write",
  method: "POST", url: $u, body: {}, auth: {type: "none"}, input_fields: [], output_fields: [], enabled: false}')")
OUTAGE_ID=$(action mock_outage "$(jq -nc --arg u "$MOCK/mock/outage" '{name: "zz_mock_outage", label: "Mock outage", description: "test helper", kind: "write",
  method: "POST", url: $u, body: {down: "{{input.down}}", status: 503}, auth: {type: "none"},
  input_fields: [{name: "down", type: "boolean", required: true}], output_fields: [], enabled: false}')")
STATS_ID=$(action mock_stats "$(jq -nc --arg u "$MOCK/mock/stats" '{name: "zz_mock_stats", label: "Mock stats", description: "test helper", kind: "read",
  method: "GET", url: $u, auth: {type: "none"}, input_fields: [], output_fields: [{name: "payment_links", path: "$.payment_links"}], enabled: false}')")
[ -n "$STOP_ID" ] && [ -n "$OUTAGE_ID" ] && [ -n "$STATS_ID" ] || { echo "helper actions not created"; exit 1; }

COURIER_DEF=$(jq -nc --arg u "$MOCK/v1/shipments/{{input.tracking_number}}" '{name: "courier_status", label: "Courier shipment status",
  description: "Status, expected delivery date and last scan of a shipment, by tracking number.", kind: "read", method: "GET", url: $u,
  auth: {type: "bearer"}, secrets: {token: "courier-demo"},
  input_fields: [{name: "tracking_number", label: "Tracking number", type: "string", required: true, pattern: "[A-Za-z0-9-]{6,40}"}],
  output_fields: [{name: "status", path: "$.shipment.status"}, {name: "eta", path: "$.shipment.eta"}, {name: "last_city", path: "$.shipment.last_scan.city"}],
  unavailable_message: "I cannot check the parcel right now."}')

check_blocked() {
  local r1 r2 r3 al meta ten
  blocked() { jq -e --arg ip "$2" '.ok == false and .error_kind == "config_error" and (.error | contains("destination " + $ip))' <<<"$1" >/dev/null; }
  T_START=$(date +%s)
  COURIER_ID=$(action courier_status "$COURIER_DEF")
  r1=$(try_action "$COURIER_ID" '{"tracking_number":"ZC100004"}')
  meta=$(action zz_meta "$(jq -nc '{name: "zz_meta", label: "Metadata", description: "must be blocked", kind: "read", method: "GET",
    url: "http://169.254.169.254/latest/meta-data/", auth: {type: "none"}, input_fields: [], output_fields: []}')")
  ten=$(action zz_ten "$(jq -nc '{name: "zz_ten", label: "Unlisted LAN", description: "must be blocked", kind: "read", method: "GET",
    url: "http://10.255.255.1/x", auth: {type: "none"}, input_fields: [], output_fields: []}')")
  r2=$(try_action "$meta" '{}'); r3=$(try_action "$ten" '{}')
  al=$(api POST /egress_allow ADMIN '{"cidr":"169.254.169.254/32","note":"metadata"}' | cut -d' ' -f1)
  api DELETE "/custom_actions/$meta" ADMIN >/dev/null; api DELETE "/custom_actions/$ten" ADMIN >/dev/null
  for r in "$r1" "$r2" "$r3"; do info "$(jq -r '.error // "no error"' <<<"$r" | cut -c1-150)"; done
  info "allow 169.254.169.254/32 -> $al"
  if [ -n "$COURIER_ID" ] && blocked "$r1" 127.0.0.1 && blocked "$r2" 169.254.169.254 && blocked "$r3" 10.255.255.1 && [ "$al" = 422 ]; then
    pass blocked "internal addresses outside the allow-list are blocked; metadata can never be allowed"
  else fail blocked "127.0.0.1: ${r1:0:120} | metadata: ${r2:0:120} | 10.x: ${r3:0:120} | allow=$al"; fi
}

check_build() {
  local a r
  a=$(api POST /egress_allow ADMIN '{"cidr":"127.0.0.1/32","note":"phase 3a mock courier"}' | cut -d' ' -f1)
  r=$(try_action "$COURIER_ID" '{"tracking_number":"ZC100004"}')
  info "allow 127.0.0.1/32 -> $a; test -> $(jq -c '{ok, status, latency_ms, found, fields}' <<<"$r")"
  if [ "$a" = 201 ] && [ "$(jq -r .ok <<<"$r")" = true ] && [ -n "$(jq -r '.fields.status // empty' <<<"$r")" ]; then
    pass build "courier action answers through the allow-list: $(jq -c .fields <<<"$r")"
  else fail build "allow=$a test=${r:0:300}"; fi
}

check_secret() {
  local clear kid got
  clear=$(sql -c "SELECT count(*) FROM integration_custom_actions WHERE tenant_id = '$TID' AND position(convert_to('courier-demo', 'UTF8') in secret_cipher) > 0" </dev/null)
  kid=$(sql -c "SELECT coalesce(secret_key_id, '') FROM integration_custom_actions WHERE id = '$COURIER_ID'" </dev/null)
  got=$(api GET "/custom_actions/$COURIER_ID" ADMIN | cut -d' ' -f2-)
  info "cipher holds clear token: $clear; key id '$kid'; API secrets_set $(jq -c .secrets_set <<<"$got")"
  if [ "$clear" = 0 ] && [ -n "$kid" ] && ! grep -q courier-demo <<<"$got" && [ "$(jq -c .secrets_set <<<"$got")" = '["token"]' ]; then
    pass secret "token stored encrypted (key $kid), never returned"
  else fail secret "clear=$clear kid=$kid"; fi
}

check_ai() {
  local r took
  r=$(ai_call custom_action_read p3a-track '{"action":"courier_status","input":{"tracking_number":"ZC100007"}}')
  took=$(( $(date +%s) - ${T_START:-$(date +%s)} ))
  info "AI call -> ${r:0:300}"
  if [ "$(code "$r")" = 200 ] && [ -n "$(body "$r" | jq -r '.result.fields.status // empty')" ] && [ "$took" -lt 1200 ]; then
    pass ai "the AI agent used the new action through the gateway ${took}s after it was created"
  else fail ai "after ${took}s: ${r:0:200}"; fi
}

QUEUED=0; BOOKINGS=0; PHONE="+99955501$((RANDOM % 9000 + 1000))"
queued_ok() {  # response -> 0 when queued with a sentence and an offer of a person
  [ "$(code "$1")" = 200 ] && [ "$(body "$1" | jq -r '.queued')" = true ] && [ "$(body "$1" | jq -r '.result.offer_person')" = true ] \
    && [ -n "$(body "$1" | jq -r '.result.say // empty')" ]
}
check_outage() {
  local r c ok=1 rd
  r=$(api POST /connections ADMIN "$(jq -nc --arg n "p3a sandbox $$" '{connector: "sandbox", name: $n, config: {}}')")
  CONN=$(body "$r" | jq -r '.id // empty')
  PAY_ID=$(action payment_link "$(jq -nc --arg u "$MOCK/v1/payment-links" '{name: "payment_link", label: "Create payment link", kind: "write", risk: "medium",
    description: "Creates a payment link for the amount and currency.", method: "POST", url: $u, auth: {type: "header", name: "X-Api-Key"},
    secrets: {api_key: "payments-demo"}, body: {amount: "{{input.amount}}", currency: "{{input.currency}}", reference: "{{input.reference}}"},
    input_fields: [{name: "amount", type: "number", required: true}, {name: "currency", type: "enum", enum: ["SAR", "AED", "USD"], required: true},
                   {name: "reference", type: "string"}],
    output_fields: [{name: "url", path: "$.payment_link.url"}], queue_when_down: true}')")
  [ -n "$PAY_ID" ] || ok=0
  # Both systems go down.
  c=$(api PATCH "/connections/$CONN" ADMIN '{"config":{"simulate_outage":true}}' | cut -d' ' -f1)
  try_action "$OUTAGE_ID" '{"down":true}' >/dev/null
  T_DOWN=$(date +%s)
  rd=$(read_tool get_record '{"object":"case","id":"CS-7001"}')
  info "sandbox $CONN outage -> $c; read while down -> $(code "$rd") $(body "$rd" | jq -c '{code, offer_person, customer_message}')"
  [ "$(code "$rd")" = 502 ] && [ "$(body "$rd" | jq -r .offer_person)" = true ] || ok=0
  for i in 1 2; do
    r=$(ai_call create_booking "p3a-book-$i" "$(jq -nc --arg p "$PHONE" --arg s "2026-12-2${i}T10:00:00Z" '{customer_phone: $p, service: "router installation", start: $s}')")
    info "booking $i -> $(code "$r") $(body "$r" | jq -c '{queued, reference: .result.reference, offer_person: .result.offer_person}')"
    queued_ok "$r" && { QUEUED=$((QUEUED + 1)); BOOKINGS=$((BOOKINGS + 1)); } || ok=0
  done
  r=$(ai_call update_case p3a-case '{"case_id":"CS-7001","status":"pending","note":"phase 3a outage"}')
  info "case update -> $(code "$r") $(body "$r" | jq -c '{queued, say: .result.say}' | cut -c1-160)"
  queued_ok "$r" && QUEUED=$((QUEUED + 1)) || ok=0
  r=$(ai_call custom_action_write p3a-pay '{"action":"payment_link","input":{"amount":125,"currency":"SAR","reference":"P3A-1"}}')
  info "payment link -> $(code "$r") $(body "$r" | jq -c '{queued, offer_person: .result.offer_person}')"
  queued_ok "$r" && QUEUED=$((QUEUED + 1)) || ok=0
  # Halfway through, one more booking.
  local half=$(( OUTAGE / 2 - ($(date +%s) - T_DOWN) )); [ "$half" -gt 0 ] && sleep "$half"
  r=$(ai_call create_booking p3a-book-3 "$(jq -nc --arg p "$PHONE" '{customer_phone: $p, service: "router installation", start: "2026-12-23T10:00:00Z"}')")
  queued_ok "$r" && { QUEUED=$((QUEUED + 1)); BOOKINGS=$((BOOKINGS + 1)); } || ok=0
  local w; w=$(api GET /write_queue ADMIN | cut -d' ' -f2- | jq -r .waiting)
  info "queued writes after $(( $(date +%s) - T_DOWN ))s: $w (made $QUEUED)"
  [ "$w" = "$QUEUED" ] || ok=0
  local rest=$(( OUTAGE - ($(date +%s) - T_DOWN) )); [ "$rest" -gt 0 ] && { info "keeping both systems down ${rest}s more"; sleep "$rest"; }
  w=$(api GET /write_queue ADMIN | cut -d' ' -f2- | jq -r .waiting)
  info "still queued after $(( $(date +%s) - T_DOWN ))s down: $w"
  [ "$w" = "$QUEUED" ] || ok=0
  if [ "$ok" = 1 ] && [ "$QUEUED" = 5 ]; then
    pass outage "systems down $(( $(date +%s) - T_DOWN ))s: reads offer a person, $QUEUED writes queued with a sentence and an offer of a person"
  else fail outage "queued=$QUEUED waiting=$w"; fi
}

check_drain() {
  local t0 w left n st links aud
  api PATCH "/connections/$CONN" ADMIN '{"config":{"simulate_outage":false}}' >/dev/null
  try_action "$OUTAGE_ID" '{"down":false}' >/dev/null
  t0=$(date +%s)
  for ((i = 0; i < 90; i++)); do
    left=$(api GET "/write_queue" ADMIN | cut -d' ' -f2- | jq -r '.waiting')
    [ "$left" = 0 ] && break; sleep 5
  done
  w=$(api GET "/write_queue" ADMIN | cut -d' ' -f2- | jq -c '[.items[] | .status] | group_by(.) | map({(.[0]): length}) | add')
  n=$(read_tool search_records "$(jq -nc --arg p "$PHONE" '{object: "booking", customer_phone: $p, limit: 10}')" | cut -d' ' -f2- | jq -r '.result.count')
  st=$(read_tool get_record '{"object":"case","id":"CS-7001"}' | cut -d' ' -f2- | jq -r '.result.record.fields.status // "-"')
  links=$(try_action "$STATS_ID" '{}' | jq -r '.fields.payment_links // "-"')
  aud=$(sql -c "SELECT count(*) FILTER (WHERE action = 'ai.action.queued') || '/' || count(*) FILTER (WHERE action = 'ai.action.executed' AND detail->>'queued' = 'true')
                FROM audit_log WHERE tenant_id = '$TID'" </dev/null)
  info "drained in $(( $(date +%s) - t0 ))s: $w; bookings for $PHONE $n (made $BOOKINGS); case CS-7001 $st; payment links at the API $links; audit queued/executed-from-queue $aud"
  if [ "$left" = 0 ] && [ "$w" = '{"done":5}' ] && [ "$n" = "$BOOKINGS" ] && [ "$st" = pending ] && [ "$links" = 1 ]; then
    pass drain "every queued write sent exactly once after the outage ($(( $(date +%s) - t0 ))s), none lost"
  else fail drain "left=$left states=$w bookings=$n/$BOOKINGS case=$st links=$links"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "== phase 3a summary =="; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
