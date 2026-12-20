#!/usr/bin/env bash
# ZenConnect Phase 4d: reminders over SMS, WhatsApp template or e-mail (build plan P4-06, ADR 0009 section 9,
# ADR 0023 section 12) on a running stack. A local stand-in for Twilio (bound to the Docker bridge, never
# the LAN) takes the SMS; numbers are fictional +1 NPA 555-01xx.
#   send      a reminder from another system (channels API) and one an AI agent arranges (integrations
#             schedule_reminder with a gateway grant) both reach the SMS provider within 1 minute of their time
#   quiet     a send time in the company's quiet hours moves to the end of quiet hours, and is refused when
#             that is after the booking it belongs to
#   booking   an AI reminder for a sandbox booking is linked to it; moving the booking (change_booking with a
#             grant) cancels the reminder
#   optout    the customer texts STOP: SMS and WhatsApp reminders to the number are skipped as opted out
#             (nothing reaches the provider); START clears it
#   tests/phase4d_test.sh         all checks (in order)
# Tenant acme. The test's SMS account, customers, conversations, reminders and sandbox connection are
# deleted at the end and the company's reminder settings restored. Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(send quiet booking optout)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
iso() { date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ; }

CH="http://127.0.0.1:8106/api/v1/tenants/$TA"
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
CADMIN=$(tok tenant_admin,supervisor channels "$(uuid)")
CSVC=$(tok agent channels service:zc-test)
IADMIN=$(tok tenant_admin integrations zc-test-admin)
RT=$(tok agent integrations service:voice-agent)
CONV="p4d-$$-$RANDOM"
N1="+15550100401"; N2="+15550100402"; N3="+15550100403"; N4="+15550100404"
NUMS="'$N1','$N2','$N3','$N4'"
WORK=$(mktemp -d /tmp/zen_p4d.XXXXXX)

# ---- Twilio stand-in on the Docker bridge (the channels container reaches the host there) ----
NET=$(docker inspect "$("${DC[@]}" ps -q channels)" -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')
GW=$(docker network inspect "$NET" -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null)
[[ "$GW" =~ ^[0-9.]+$ ]] || { echo "no Docker bridge gateway for the channels container (network '$NET')"; exit 1; }
cat >"$WORK/fake.py" <<'PY'
import json, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
log, portfile, host = sys.argv[1], sys.argv[2], sys.argv[3]
lock = threading.Lock(); n = [0]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code)
        self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self): self._send(200, {"sid": "ACfake", "status": "active"})
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
        f = {k: v[0] for k, v in parse_qs(raw).items()}
        with lock:
            n[0] += 1; sid = "SMp4d%06d" % n[0]
            with open(log, "a") as fh: fh.write(json.dumps({"to": f.get("To"), "body": f.get("Body"), "path": self.path}) + "\n")
        self._send(201, {"sid": sid, "status": "queued"})
s = ThreadingHTTPServer((host, 0), H)
open(portfile, "w").write(str(s.server_address[1]))
s.serve_forever()
PY
: >"$WORK/sent.jsonl"
python3 "$WORK/fake.py" "$WORK/sent.jsonl" "$WORK/port" "$GW" & FAKE=$!
for _ in $(seq 20); do [ -s "$WORK/port" ] && break; sleep 0.2; done
PORT=$(cat "$WORK/port" 2>/dev/null)

ACC=""; SB=""; HAD_SETTINGS=""; ORIG=""; TOKEN="p4d-$RANDOM$RANDOM"
cleanup() {
  kill "$FAKE" 2>/dev/null
  local chats
  chats=$(admin_sql "SELECT coalesce(string_agg(quote_literal(c.id::text), ','), '') FROM chn_conversations c WHERE c.tenant_id = '$TA'
                     AND (c.account_id::text = '$ACC' OR c.customer_id IN (SELECT customer_id FROM chn_customer_identities WHERE tenant_id = '$TA' AND value IN ($NUMS)))")
  [ -n "$chats" ] && admin_sql "DELETE FROM acd_contacts WHERE tenant_id = '$TA' AND conversation_id IN ($chats);
                                DELETE FROM rpt_conversations WHERE tenant_id = '$TA' AND conversation_id::text IN ($chats)" >/dev/null
  admin_sql "DELETE FROM chn_reminders WHERE tenant_id = '$TA' AND to_address IN ($NUMS);
             DELETE FROM chn_customers WHERE tenant_id = '$TA' AND id IN (SELECT customer_id FROM chn_customer_identities WHERE tenant_id = '$TA' AND value IN ($NUMS))" >/dev/null
  [ -n "$ACC" ] && admin_sql "DELETE FROM chn_accounts WHERE tenant_id = '$TA' AND id = '$ACC'" >/dev/null
  if [ "$HAD_SETTINGS" = 0 ]; then admin_sql "DELETE FROM chn_reminder_settings WHERE tenant_id = '$TA'" >/dev/null
  elif [ -n "$ORIG" ]; then api PUT "$CH/reminder_settings" "$CADMIN" "$ORIG" >/dev/null; fi
  [ -n "$SB" ] && api DELETE "$INT/connections/$SB" "$IADMIN" >/dev/null
  local left; left=$(admin_sql "SELECT (SELECT count(*) FROM chn_reminders WHERE tenant_id = '$TA' AND to_address IN ($NUMS))
                                 + (SELECT count(*) FROM chn_customer_identities WHERE tenant_id = '$TA' AND value IN ($NUMS))")
  echo "     cleanup: ${left:-?} test rows left"
  [ -n "${KEEP_WORK:-}" ] || rm -rf "$WORK"
}
trap cleanup EXIT
[ -n "$PORT" ] || { echo "Twilio stand-in did not start on $GW"; exit 1; }

HAD_SETTINGS=$(admin_sql "SELECT count(*) FROM chn_reminder_settings WHERE tenant_id = '$TA'")
ORIG=$(body "$(api GET "$CH/reminder_settings" "$CADMIN")")
settings() {  # quiet_start quiet_end
  api PUT "$CH/reminder_settings" "$CADMIN" "{\"enabled\":true,\"time_zone\":\"UTC\",\"quiet_start\":\"$1\",\"quiet_end\":\"$2\",\"sms_account_id\":\"$ACC\",\"whatsapp_template\":\"appointment_reminder\",\"whatsapp_language\":\"en\"}"
}
r=$(api POST "$CH/channel_accounts" "$CADMIN" "{\"kind\":\"sms\",\"name\":\"p4d reminders $$\",\"config\":{\"provider\":\"twilio\",\"account_sid\":\"AC$(printf '%032d' 4)\",\"from_number\":\"+15550100400\",\"api_base\":\"http://$GW:$PORT\",\"queue_name\":\"p4d_unrouted\"},\"secrets\":{\"auth_token\":\"$TOKEN\"}}")
ACC=$(body "$r" | jq -r '.id // empty')
[ -n "$ACC" ] || { echo "SMS account not created: ${r:0:300}"; exit 1; }
r=$(api POST "$INT/connections" "$IADMIN" "{\"connector\":\"sandbox\",\"name\":\"p4d bookings $$\",\"config\":{}}")
SB=$(body "$r" | jq -r '.id // empty')
[ -n "$SB" ] || { echo "sandbox connection not created: ${r:0:200}"; exit 1; }
r=$(settings 00:00 00:00); [ "$(code "$r")" = 200 ] || { echo "settings not saved: ${r:0:300}"; exit 1; }
info "tenant acme=$TA, SMS account $ACC -> stand-in $GW:$PORT, sandbox $SB, conversation $CONV"

authorize() {  # tool tool_call_id args_json -> grant
  curl -s -X POST -H "Authorization: Bearer $(tok agent ai-gateway service:voice-agent)" -H 'Content-Type: application/json' \
    --data-binary "{\"conversation_id\":\"$CONV\",\"tool_call\":{\"id\":\"$2\",\"name\":\"$1\",\"arguments\":$3},\"context\":{\"caller_confirmed\":true}}" \
    "http://127.0.0.1:8091/api/v1/tenants/$TA/ai/tool_authorizations" | jq -r '.grant // empty'
}
act() {  # tool args_json -> "status body" (grant first)
  local id="p4d-$1-$RANDOM" g; g=$(authorize "$1" "$id" "$2")
  api POST "$INT/tools/$1/invoke" "$RT" "{\"arguments\":$2,\"grant\":\"$g\",\"conversation_id\":\"$CONV\",\"tool_call_id\":\"$id\"}"
}
reminder() { body "$(api GET "$CH/reminders?limit=200" "$CADMIN")" | jq -c --arg id "$1" '.items[] | select(.id == $id)'; }
wait_status() {  # id status max_seconds -> the reminder once it has the status (or last seen)
  local i rem; for i in $(seq 1 $(( $3 / 2 ))); do rem=$(reminder "$1"); [ "$(jq -r .status <<<"$rem")" = "$2" ] && break; sleep 2; done; echo "$rem"
}
secs() { python3 -c "from datetime import datetime as d; f=lambda s: d.fromisoformat(s.replace('Z','+00:00')); print(round((f('$2')-f('$1')).total_seconds(), 1))"; }

check_send() {
  local at r1 r2 id1 id2 s1 s2 d1 d2 got1 got2
  at=$(iso "+20 seconds")
  r1=$(api POST "$CH/reminders" "$CSVC" "{\"channel\":\"sms\",\"to\":\"$N1\",\"customer_name\":\"Pat Example\",\"text\":\"P4d visit reminder one\",\"send_at\":\"$at\",\"idempotency_key\":\"p4d-$$-1\"}")
  r2=$(act schedule_reminder "{\"channel\":\"sms\",\"customer_phone\":\"$N2\",\"customer_name\":\"Sam Example\",\"send_at\":\"$at\",\"message\":\"P4d visit reminder two\"}")
  id1=$(body "$r1" | jq -r '.id // empty'); id2=$(body "$r2" | jq -r '.result.reminder_id // empty')
  info "channels API $(code "$r1") source $(body "$r1" | jq -r .source); AI action $(code "$r2") ${r2:0:160}"
  s1=$(wait_status "$id1" sent 80); s2=$(wait_status "$id2" sent 40)
  d1=$(secs "$at" "$(jq -r '.sent_at // empty' <<<"$s1")" 2>/dev/null); d2=$(secs "$at" "$(jq -r '.sent_at // empty' <<<"$s2")" 2>/dev/null)
  got1=$(jq -s --arg n "$N1" '[.[] | select(.to == $n and (.body | contains("reminder one")))] | length' "$WORK/sent.jsonl")
  got2=$(jq -s --arg n "$N2" '[.[] | select(.to == $n and (.body | contains("reminder two")))] | length' "$WORK/sent.jsonl")
  info "API reminder $(jq -r .status <<<"$s1") ${d1}s after its time, provider got $got1; AI reminder $(jq -r .status <<<"$s2") source $(jq -r .source <<<"$s2") ${d2}s after, provider got $got2"
  if [ "$(jq -r .status <<<"$s1")" = sent ] && [ "$(jq -r .status <<<"$s2")" = sent ] && [ "$(jq -r .source <<<"$s2")" = ai ] && [ "$got1" = 1 ] && [ "$got2" = 1 ] \
     && python3 -c "import sys; sys.exit(0 if 0 <= float('$d1') <= 60 and 0 <= float('$d2') <= 60 else 1)" 2>/dev/null; then
    pass send "API and AI-agent reminders reached the SMS provider ${d1}s and ${d2}s after their time"
  else fail send "reminders not sent within 1 minute"; fi
}

check_quiet() {
  local qs qe r due id at bk b r2 c2
  qs=$(date -u -d "-1 hour" +%H:%M); qe=$(date -u -d "+1 hour" +%H:%M)
  settings "$qs" "$qe" >/dev/null
  at=$(iso "+10 seconds")
  r=$(api POST "$CH/reminders" "$CSVC" "{\"channel\":\"sms\",\"to\":\"$N3\",\"text\":\"P4d quiet hours\",\"send_at\":\"$at\"}")
  id=$(body "$r" | jq -r '.id // empty'); due=$(body "$r" | jq -r '.due_at // empty')
  # A booking 30 minutes from now: quiet hours end after it starts, so the AI reminder is refused.
  b=$(act create_booking "{\"customer_phone\":\"$N3\",\"service\":\"router check\",\"start\":\"$(iso '+30 minutes')\"}")
  bk=$(body "$b" | jq -r '.result.booking_id // empty')
  r2=$(act schedule_reminder "{\"channel\":\"sms\",\"customer_phone\":\"$N3\",\"send_at\":\"$at\",\"message\":\"P4d before the booking\",\"booking_id\":\"$bk\"}")
  c2=$(body "$r2" | jq -r '.code // .error.code // empty')
  info "quiet $qs-$qe UTC: send_at $at -> due_at $due ($(secs "$at" "$due" 2>/dev/null)s later); booking $bk, AI reminder $(code "$r2") $c2"
  [ -n "$id" ] && api POST "$CH/reminders/$id/cancel" "$CADMIN" >/dev/null
  settings 00:00 00:00 >/dev/null
  if [ "$(code "$r")" = 201 ] && [ "${due:11:5}" = "$qe" ] && [ "$(code "$r2")" = 422 ] && [ "$c2" = quiet_hours ]; then
    pass quiet "held until $qe (end of quiet hours); a reminder past its booking's start is refused (422 quiet_hours)"
  else fail quiet "quiet hours not applied"; fi
}

check_booking() {
  local b bk r id rem mv after
  b=$(act create_booking "{\"customer_phone\":\"$N3\",\"service\":\"router installation\",\"start\":\"$(iso '+2 days')\"}")
  bk=$(body "$b" | jq -r '.result.booking_id // empty')
  r=$(act schedule_reminder "{\"channel\":\"sms\",\"customer_phone\":\"$N3\",\"customer_name\":\"Lee Example\",\"send_at\":\"$(iso '+1 day')\",\"message\":\"P4d your installation is tomorrow\",\"booking_id\":\"$bk\"}")
  id=$(body "$r" | jq -r '.result.reminder_id // empty')
  rem=$(body "$(api GET "$CH/reminders?ref_object=booking&ref_id=$bk" "$CADMIN")" | jq -c '.items[0] // {}')
  info "booking $bk; reminder $(code "$r") $(jq -c '{status, ref_object, ref_id, source, not_after}' <<<"$rem")"
  mv=$(act change_booking "{\"booking_id\":\"$bk\",\"start\":\"$(iso '+3 days')\"}")
  after=$(reminder "$id")
  info "change_booking $(code "$mv") ${mv:0:140}; reminder now $(jq -c '{status, reason}' <<<"$after")"
  if [ "$(jq -r .status <<<"$rem")" = scheduled ] && [ "$(jq -r .ref_id <<<"$rem")" = "$bk" ] && [ "$(code "$mv")" = 200 ] \
     && [ "$(jq -r .status <<<"$after")" = cancelled ]; then
    pass booking "AI reminder linked to booking $bk; moving the booking cancelled it"
  else fail booking "booking change did not cancel the reminder"; fi
}

twilio_in() {  # text: inbound SMS from N4, signed like Twilio does
  local wh key form sig
  wh=$(body "$(api GET "$CH/channel_accounts/$ACC" "$CADMIN")" | jq -r '.webhook_url'); key=${wh##*/}
  form="Body=$1&From=%2B${N4#+}&MessageSid=SMp4din$RANDOM&NumMedia=0&To=%2B15550100400"
  sig=$(WH="$wh" FORM="$form" TOKEN="$TOKEN" python3 -c '
import base64, hashlib, hmac, os
from urllib.parse import parse_qsl
p = sorted(parse_qsl(os.environ["FORM"]))
s = os.environ["WH"] + "".join(k + v for k, v in p)
print(base64.b64encode(hmac.new(os.environ["TOKEN"].encode(), s.encode(), hashlib.sha1).digest()).decode())')
  curl -s -o /dev/null -w '%{http_code}' -X POST -H "X-Twilio-Signature: $sig" -H 'Content-Type: application/x-www-form-urlencoded' \
    --data "$form" "http://127.0.0.1:8106/webhooks/sms/$key"
}

check_optout() {
  local st at r1 r2 id1 id2 s1 s2 got opted cleared conv
  st=$(twilio_in STOP); sleep 1
  opted=$(admin_sql "SELECT c.messages_opted_out_at IS NOT NULL FROM chn_customers c JOIN chn_customer_identities i ON i.customer_id = c.id AND i.tenant_id = c.tenant_id
                     WHERE c.tenant_id = '$TA' AND i.value = '$N4' LIMIT 1")
  # Close the conversation the STOP opened, so it never waits in a queue.
  for conv in $(admin_sql "SELECT id FROM chn_conversations WHERE tenant_id = '$TA' AND account_id = '$ACC' AND status <> 'closed'"); do
    api POST "$CH/conversations/$conv/close" "$CADMIN" '{}' >/dev/null
  done
  at=$(iso "+5 seconds")
  r1=$(api POST "$CH/reminders" "$CSVC" "{\"channel\":\"sms\",\"to\":\"$N4\",\"text\":\"P4d after stop sms\",\"send_at\":\"$at\"}")
  r2=$(api POST "$CH/reminders" "$CSVC" "{\"channel\":\"whatsapp\",\"to\":\"$N4\",\"text\":\"P4d after stop whatsapp\",\"send_at\":\"$at\"}")
  id1=$(body "$r1" | jq -r '.id // empty'); id2=$(body "$r2" | jq -r '.id // empty')
  s1=$(wait_status "$id1" skipped 60); s2=$(wait_status "$id2" skipped 20)
  got=$(jq -s --arg n "$N4" '[.[] | select(.to == $n)] | length' "$WORK/sent.jsonl")
  twilio_in START >/dev/null; sleep 1
  cleared=$(admin_sql "SELECT c.messages_opted_out_at IS NULL FROM chn_customers c JOIN chn_customer_identities i ON i.customer_id = c.id AND i.tenant_id = c.tenant_id
                       WHERE c.tenant_id = '$TA' AND i.value = '$N4' LIMIT 1")
  for conv in $(admin_sql "SELECT id FROM chn_conversations WHERE tenant_id = '$TA' AND account_id = '$ACC' AND status <> 'closed'"); do
    api POST "$CH/conversations/$conv/close" "$CADMIN" '{}' >/dev/null
  done
  info "STOP webhook $st, opted out $opted; SMS $(jq -c '{status, reason}' <<<"$s1"); WhatsApp $(jq -c '{status, reason}' <<<"$s2"); provider got $got; START cleared $cleared"
  if [ "${st:0:1}" = 2 ] && [ "$opted" = t ] && [ "$(jq -r .status <<<"$s1")" = skipped ] && [ "$(jq -r .status <<<"$s2")" = skipped ] \
     && [[ "$(jq -r .reason <<<"$s1")" == opted_out* ]] && [[ "$(jq -r .reason <<<"$s2")" == opted_out* ]] && [ "$got" = 0 ] && [ "$cleared" = t ]; then
    pass optout "STOP by SMS: SMS and WhatsApp reminders skipped (opted out), nothing sent; START cleared it"
  else fail optout "opt-out did not hold across channels"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
