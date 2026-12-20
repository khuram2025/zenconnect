#!/usr/bin/env bash
# ZenConnect Phase 2j: the Integrations page backend (build plan P3-11).
#   green     a new webhook connection to a throw-away receiver on the compose network turns green by
#             itself (health check, no Test button)
#   red       the receiver stops: the connection turns red within 1 minute (limit 60 s)
#   recover   the receiver is back: green again within 1 minute
#   activity  look-ups by an AI service on the sandbox connector show in the overview (today, the
#             connection's 12-hour line, the AI share of this hour); integration_activity holds counts only
#   access    agents cannot read the overview; another company's overview does not show these systems
#   tests/phase2j_test.sh         all checks (in order)
# Tenant acme; both connections and the receiver container are removed at the end. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(green red recover activity access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }

TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${4:-$TA}" -sub "$3" -roles "$1" -aud "$2"; }
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
ADMIN=$(tok tenant_admin integrations zc-test-admin)
SUP=$(tok supervisor integrations "$(python3 -c 'import uuid; print(uuid.uuid4())')")
RT=$(tok agent integrations service:voice-agent)

# A throw-away webhook receiver on the compose network (the voice agent's image has Python).
HOOK="zc-p2j-hook-$$"
INT_CID=$("${DC[@]}" ps -q integrations)
NET=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$INT_CID" | awk '{print $1}')
IMG=$(docker inspect -f '{{.Config.Image}}' "$("${DC[@]}" ps -q voice-agent)")
RECEIVER='
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0)); self.send_response(204); self.end_headers()
    def log_message(self, *a): pass
HTTPServer(("0.0.0.0", 8080), H).serve_forever()'
start_hook() { docker run -d --rm --name "$HOOK" --network "$NET" --network-alias "$HOOK" --entrypoint python "$IMG" -c "$RECEIVER" >/dev/null; }
HOOK_CONN=""; SB_CONN=""
cleanup() {
  [ -n "$HOOK_CONN" ] && api DELETE "$INT/connections/$HOOK_CONN" "$ADMIN" >/dev/null
  [ -n "$SB_CONN" ] && api DELETE "$INT/connections/$SB_CONN" "$ADMIN" >/dev/null
  docker rm -f "$HOOK" >/dev/null 2>&1
}
trap cleanup EXIT
start_hook || { echo "receiver did not start (image $IMG, network $NET)"; exit 1; }
SECRET="whsec_$(head -c 32 /dev/urandom | base64)"
r=$(api POST "$INT/connections" "$ADMIN" "{\"connector\":\"webhook\",\"name\":\"p2j ticketing $$\",\"config\":{\"url\":\"http://$HOOK:8080/hook\",\"live_events\":false},\"secrets\":{\"signing_secret\":\"$SECRET\"}}")
HOOK_CONN=$(body "$r" | jq -r '.id // empty')
[ -n "$HOOK_CONN" ] || { echo "webhook connection not created: ${r:0:200}"; exit 1; }
INTERVAL=$(body "$(api GET "$INT/overview" "$SUP")" | jq -r '.health_interval_seconds')
info "tenant acme=$TA, webhook connection $HOOK_CONN -> $HOOK on $NET, health check every ${INTERVAL}s"

status_of() { body "$(api GET "$INT/overview" "$SUP")" | jq -r --arg id "$1" '.connections[] | select(.id == $id) | .status'; }
wait_status() {  # id regex limit -> seconds taken, or empty
  local t0=$SECONDS s
  while [ $((SECONDS - t0)) -le "$3" ]; do
    s=$(status_of "$1"); [[ "$s" =~ $2 ]] && { echo $((SECONDS - t0)); return 0; }
    sleep 2
  done
  return 1
}

check_green() {
  local t
  if t=$(wait_status "$HOOK_CONN" '^ok$' 75); then pass green "new connection turned green by itself in ${t}s (nobody pressed Test)"
  else fail green "status still $(status_of "$HOOK_CONN") after 75 s"; fi
}
check_red() {
  local t
  docker stop -t 1 "$HOOK" >/dev/null 2>&1
  if t=$(wait_status "$HOOK_CONN" '^(unreachable|error|auth_failed)$' 60); then
    pass red "receiver stopped: the card turned red ($(status_of "$HOOK_CONN")) in ${t}s (limit 60)"
  else fail red "status $(status_of "$HOOK_CONN") 60 s after the receiver stopped"; fi
}
check_recover() {
  local t
  start_hook
  if t=$(wait_status "$HOOK_CONN" '^ok$' 60); then pass recover "receiver back: green again in ${t}s (limit 60)"
  else fail recover "status $(status_of "$HOOK_CONN") 60 s after the receiver came back"; fi
}
check_activity() {
  local r before after h0 h1 rows i
  r=$(api POST "$INT/connections" "$ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p2j sandbox $$\",\"config\":{}}")
  SB_CONN=$(body "$r" | jq -r '.id // empty')
  [ -n "$SB_CONN" ] || { fail activity "sandbox connection not created: ${r:0:160}"; return; }
  before=$(body "$(api GET "$INT/overview" "$SUP")")
  h0=$(jq -r '.hours[23].ai' <<<"$before")
  for i in 1 2 3; do
    r=$(api POST "$INT/tools/search_records/invoke" "$RT" '{"arguments":{"object":"booking","customer_phone":"+15550199"}}')
    [ "$(code "$r")" = 200 ] || info "search_records $i: ${r:0:140}"
  done
  sleep 13  # counters are written every 10 s
  after=$(body "$(api GET "$INT/overview" "$SUP")")
  h1=$(jq -r '.hours[23].ai' <<<"$after")
  local sb; sb=$(jq -c --arg id "$SB_CONN" '.connections[] | select(.id == $id) | {today, last: .hourly[11]}' <<<"$after")
  rows=$(admin_sql "SELECT count(*) || ' rows, columns ' || (SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name = 'integration_activity') FROM integration_activity WHERE tenant_id = '$TA' AND connection_id = '$SB_CONN'")
  info "sandbox $sb; AI this hour $h0 -> $h1; $rows"
  if [ "$(jq -r '.today.reads' <<<"$sb")" = 3 ] && [ "$(jq -r '.last' <<<"$sb")" = 3 ] && [ $((h1 - h0)) -ge 3 ] \
     && [[ "$rows" == *"columns tenant_id,connection_id,hour,kind,actor,n" ]]; then
    pass activity "3 AI look-ups show on the sandbox card (today and its 12-hour line) and in this hour's AI bar; the table keeps counts only"
  else fail activity "sandbox $sb, AI this hour $h0 -> $h1, $rows"; fi
}
check_access() {
  local a g
  a=$(code "$(api GET "$INT/overview" "$(tok agent integrations "$(python3 -c 'import uuid; print(uuid.uuid4())')")")")
  g=$(body "$(api GET "http://127.0.0.1:8095/api/v1/tenants/$TG/integrations/overview" "$(tok supervisor integrations zc-test-sup "$TG")")" \
      | jq -r --arg id "$HOOK_CONN" '[.connections[] | select(.id == $id)] | length')
  if [ "$a" = 403 ] && [ "$g" = 0 ]; then pass access "agent refused (403); globex's overview does not list acme's systems"
  else fail access "agent $a, globex sees $g"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2j summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
