#!/usr/bin/env bash
# ZenConnect Phase 2l: Customer 360 card (build plan P1-08 and the rest of P1-02, migration 079).
# Real channels service and database; the website visitors are simulated with curl against the public widget
# API and the calls are synthetic cdrs rows (no phone line is used).
#   card     a chat customer with a phone identity: the card found by the caller's number (written 00…, with
#            spaces) names them, lists both identities, the open chat, the calls from that number with
#            direction and answered flag, 90-day counts and the satisfaction answer; asked by e-mail too
#   merge    a second chat customer (e-mail) is merged into the first: the card shows both identities and both
#            conversations; the merge is listed and audited (customer.merged)
#   unmerge  the merge is undone: e-mail and conversation go back, the card count drops, a second undo is
#            refused (409), audit customer.unmerged
#   timing   card under 300 ms in the service (Server-Timing) and under 1 s end to end, for this customer and
#            for the Northwind demo customer with the most calls (if present)
#   access   an agent gets the card but not the merge list or undo; another company does not find the customer
#   tests/phase2l_test.sh        all checks
# Tenant acme. A chat account "Phase 2l chat" (bot off) is created or re-enabled and disabled at the end; the
# two test conversations are closed. Customers, calls and the survey row stay as synthetic acme history.
# Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a
CH=http://127.0.0.1:8106

ALL=(card merge unmerge timing access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
check() { if [ "$2" = "$3" ]; then pass "$1" "$4"; else fail "$1" "$4 (got '$2', want '$3')"; fi; }
info() { echo "     $*"; }
want() { for c in "${CHECKS[@]}"; do [ "$c" = "$1" ] && return 0; done; return 1; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${3:-$TA}" -sub "$2" -roles "$1" -aud channels; }
SUP_ID=00000000-0000-4000-8000-00000000002b
SUP=$(tok tenant_admin,supervisor $SUP_ID)
AGENT=$(tok agent 00000000-0000-4000-8000-00000000002c)
OTHER=$(tok tenant_admin,supervisor $SUP_ID "$TG")
chapi() {  # method path [body] [token] [tenant] -> body
  curl -s -X "$1" -H "Authorization: Bearer ${4:-$SUP}" -H 'Content-Type: application/json' ${3:+-d "$3"} "$CH/api/v1/tenants/${5:-$TA}$2"
}
code() {  # method path [body] [token] [tenant] -> http status
  curl -s -o /dev/null -w '%{http_code}' -X "$1" -H "Authorization: Bearer ${4:-$SUP}" -H 'Content-Type: application/json' ${3:+-d "$3"} "$CH/api/v1/tenants/${5:-$TA}$2"
}
visitor() { jq -nc --arg t "$3" '{text: $t}' | curl -s -X POST -H "Authorization: Bearer $2" -H 'Content-Type: application/json' --data-binary @- "$CH/public/v1/widgets/$1/messages"; }
session() { curl -s -X POST -H 'Content-Type: application/json' -d '{}' "$CH/public/v1/widgets/$1/sessions" | jq -r '.token // empty'; }
card() { chapi GET "/customers/card?$1" "" "${2:-$SUP}" "${3:-$TA}"; }

ACCOUNT=""; CONVS=()
cleanup() {
  for c in "${CONVS[@]}"; do chapi POST "/conversations/$c/close" '{}' >/dev/null; done
  [ -n "$ACCOUNT" ] && chapi PATCH "/channel_accounts/$ACCOUNT" '{"enabled":false}' >/dev/null
}
trap cleanup EXIT

# ---- setup: chat account, two chat customers, a phone identity, calls and a survey answer ----
CFG='{"queue_name":"support","bot":{"enabled":false},"survey":{"enabled":false}}'
ACCOUNT=$(chapi GET /channel_accounts | jq -r '.items[]? | select(.name == "Phase 2l chat") | .id' | head -1)
if [ -n "$ACCOUNT" ]; then A=$(chapi PATCH "/channel_accounts/$ACCOUNT" "{\"enabled\":true,\"config\":$CFG}")
else A=$(chapi POST /channel_accounts "{\"kind\":\"chat\",\"name\":\"Phase 2l chat\",\"config\":$CFG}"); ACCOUNT=$(jq -r '.id // empty' <<<"$A"); fi
KEY=$(jq -r '.public_key // empty' <<<"$A")
[ -n "$KEY" ] || { echo "no chat account: $A"; exit 1; }

RUN=$(date +%s)
D=$(printf '9992025%05d' $((RUN % 100000)))       # +999 is not assigned to any country: a synthetic number
PHONE="+$D"; SPACED="00${D:0:3} ${D:3:4} ${D:7}"
EMAIL="p2l-$RUN@example.com"
NAME="Phase 2l customer $RUN"

VT1=$(session "$KEY"); C1=$(visitor "$KEY" "$VT1" "Where is my order? (phase 2l)" | jq -r '.conversation_id // empty')
VT2=$(session "$KEY"); C2=$(visitor "$KEY" "$VT2" "Please send the invoice copy (phase 2l)" | jq -r '.conversation_id // empty')
CONVS=("$C1" "$C2")
X1=$(chapi GET "/conversations/$C1" | jq -r '.customer_id // empty')
X2=$(chapi GET "/conversations/$C2" | jq -r '.customer_id // empty')
info "tenant acme=$TA account=$ACCOUNT conversations=$C1,$C2 customers=$X1,$X2 phone=$PHONE"
[ -n "$X1" ] && [ -n "$X2" ] || { echo "setup failed: no customers"; exit 1; }
chapi PATCH "/customers/$X1" "{\"display_name\":\"$NAME\",\"language\":\"ar\",\"add_identity\":{\"kind\":\"phone\",\"value\":\"$PHONE\"}}" >/dev/null
chapi PATCH "/customers/$X2" "{\"add_identity\":{\"kind\":\"email\",\"value\":\"$EMAIL\"}}" >/dev/null
CALL_IN=$(cat /proc/sys/kernel/random/uuid); CALL_MISSED=$(cat /proc/sys/kernel/random/uuid); CALL_OUT=$(cat /proc/sys/kernel/random/uuid)
admin_sql "INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec) VALUES
  ('$TA', '$CALL_IN', '$PHONE', '1001', now() - interval '2 hours', now() - interval '2 hours' + interval '5 s', now() - interval '2 hours' + interval '245 s', 245, 240),
  ('$TA', '$CALL_MISSED', '$D', '1001', now() - interval '3 days', NULL, now() - interval '3 days' + interval '20 s', 20, 0),
  ('$TA', '$CALL_OUT', '1001', '$PHONE', now() - interval '5 days', now() - interval '5 days' + interval '4 s', now() - interval '5 days' + interval '64 s', 64, 60)" >/dev/null
admin_sql "INSERT INTO chn_surveys (tenant_id, channel, conversation_id, customer_id, handled_by, status, score, sent_at, answered_at)
  VALUES ('$TA', 'chat', '$C1', '$X1', 'agent', 'answered', 5, now() - interval '1 hour', now() - interval '1 hour')" >/dev/null

# ---- card ----
if want card; then
  K=$(card "phone=$(jq -rn --arg p "$SPACED" '$p|@uri')")
  check card "$(jq -r '.customer.id' <<<"$K")" "$X1" "found by the number written '$SPACED'"
  check card "$(jq -r '.customer.display_name + "|" + .customer.language' <<<"$K")" "$NAME|ar" "name and language"
  check card "$(jq -r '[.customer.identities[] | select(.kind == "phone" or .kind == "email") | .kind] | sort | join(",")' <<<"$K")" "phone" "identities before the merge: phone only"
  check card "$(jq -r '[.open_conversations[].id] | join(",")' <<<"$K")" "$C1" "the open chat"
  check card "$(jq -r '[.timeline[] | select(.kind == "call") | .call_id + ":" + (.direction // "") + ":" + ((.answered // false)|tostring)] | join(",")' <<<"$K")" \
    "$CALL_IN:in:true,$CALL_MISSED:in:false,$CALL_OUT:out:true" "calls from and to the number (any written form), newest first"
  check card "$(jq -r '.last_contact.kind + ":" + (.last_contact.conversation_id // "")' <<<"$K")" "conversation:$C1" "last contact is the chat just now (newer than the call two hours ago)"
  check card "$(jq -r '"\(.counts_90d.calls)/\(.counts_90d.conversations)"' <<<"$K")" "3/1" "90-day counts"
  check card "$(jq -r '"\(.satisfaction.answers)/\(.satisfaction.average)/\(.satisfaction.last_channel)"' <<<"$K")" "1/5/chat" "satisfaction"
  check card "$(code GET "/customers/card?phone=abc")" "400" "an invalid number is refused"
  check card "$(code GET "/customers/card?phone=%2B99900000000001")" "404" "an unknown number is not found"
  check card "$(card "email=$(jq -rn --arg e "${EMAIL^^}" '$e|@uri')" | jq -r '.customer.id')" "$X2" "found by e-mail (any case)"
fi

# ---- merge ----
MID=""
if want merge || want unmerge; then
  M=$(chapi POST "/customers/$X1/merge" "{\"customer_id\":\"$X2\"}")
  MID=$(jq -r '.merge_id // empty' <<<"$M")
  [ -n "$MID" ] && pass merge "merged, id $MID" || fail merge "merge: $M"
  K=$(card "phone=$PHONE")
  check merge "$(jq -r '[.customer.identities[] | select(.kind == "phone" or .kind == "email") | .value] | sort | join(",")' <<<"$K")" "$PHONE,$EMAIL" "card shows both identities"
  check merge "$(jq -r '[.open_conversations[].id] | sort | join(",")' <<<"$K")" "$(printf '%s\n' "$C1" "$C2" | sort | paste -sd,)" "and both conversations"
  check merge "$(jq -r '.merges' <<<"$K")" "1" "one merge stands"
  check merge "$(card "email=$EMAIL" | jq -r '.customer.id')" "$X1" "the e-mail now finds the survivor"
  check merge "$(chapi GET "/customers/$X1/merges" | jq -r --arg m "$MID" '[.items[]? | select(.id == $m) | .merged_id] | join(",")')" "$X2" "merge listed with the merged customer"
  check merge "$(admin_sql "SELECT count(*) FROM audit_log WHERE tenant_id = '$TA' AND action = 'customer.merged' AND target = 'customer:$X1'")" "1" "audit row customer.merged"
fi

# ---- unmerge ----
if want unmerge && [ -n "$MID" ]; then
  check unmerge "$(code POST "/customers/$X1/unmerge" "{\"merge_id\":\"$MID\"}" "$AGENT")" "403" "an agent cannot undo"
  check unmerge "$(code POST "/customers/$X1/unmerge" "{\"merge_id\":\"$MID\"}")" "200" "undo"
  check unmerge "$(card "email=$EMAIL" | jq -r '.customer.id')" "$X2" "e-mail back on the second customer"
  K=$(card "phone=$PHONE")
  info "after undo: $(jq -c '{open: [.open_conversations[]?.id], merges}' <<<"$K")"
  check unmerge "$(jq -r '([.open_conversations[].id] | join(",")) + "|" + (.merges|tostring)' <<<"$K")" "$C1|0" "first customer has only its own chat again"
  check unmerge "$(chapi GET "/conversations/$C2" | jq -r '.customer_id')" "$X2" "second chat belongs to the second customer"
  check unmerge "$(code POST "/customers/$X1/unmerge" "{\"merge_id\":\"$MID\"}")" "409" "a second undo is refused"
  check unmerge "$(admin_sql "SELECT count(*) FROM audit_log WHERE tenant_id = '$TA' AND action = 'customer.unmerged' AND target = 'customer:$X1'")" "1" "audit row customer.unmerged"
fi

# ---- timing ----
timed() {  # query token tenant -> "service_ms total_ms status"
  local h; h=$(mktemp)
  local t; t=$(curl -s -o /dev/null -D "$h" -w '%{time_total} %{http_code}' -H "Authorization: Bearer $2" "$CH/api/v1/tenants/$3/customers/card?$1")
  local dur; dur=$(grep -i '^server-timing:' "$h" | sed -E 's/.*dur=([0-9.]+).*/\1/' | tr -d '\r'); rm -f "$h"
  echo "${dur:-none} $(awk -v s="${t% *}" 'BEGIN{printf "%d", s*1000}') ${t#* }"
}
under() { awk -v a="$1" -v b="$2" 'BEGIN{exit !(a != "none" && a+0 < b+0)}'; }
if want timing; then
  card "phone=$PHONE" >/dev/null   # warm
  read -r SVC TOT ST <<<"$(timed "phone=$PHONE" "$SUP" "$TA")"
  info "acme card: service ${SVC} ms, end to end ${TOT} ms, $ST"
  under "$SVC" 300 && pass timing "card in the service under 300 ms ($SVC ms)" || fail timing "card in the service $SVC ms"
  under "$TOT" 1000 && pass timing "card end to end under 1 s ($TOT ms)" || fail timing "card end to end $TOT ms"
  TN=$(admin_sql "SELECT id FROM tenants WHERE sip_domain LIKE 'northwind%' ORDER BY created_at LIMIT 1")
  if [ -n "$TN" ]; then
    # the customer of the demo company with the most calls
    BUSY=$(admin_sql "SELECT i.value FROM chn_customer_identities i JOIN cdrs d ON d.tenant_id = i.tenant_id AND d.caller_id_number IN (i.value, ltrim(i.value, '+'))
      WHERE i.tenant_id = '$TN' AND i.kind = 'phone' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1")
    NW=$(tok supervisor $SUP_ID "$TN")
    read -r SVC TOT ST <<<"$(timed "phone=$(jq -rn --arg p "$BUSY" '$p|@uri')" "$NW" "$TN")"
    read -r SVC TOT ST <<<"$(timed "phone=$(jq -rn --arg p "$BUSY" '$p|@uri')" "$NW" "$TN")"
    info "Northwind customer $BUSY ($(admin_sql "SELECT count(*) FROM cdrs WHERE tenant_id = '$TN' AND caller_id_number IN ('$BUSY', ltrim('$BUSY', '+'))") calls): service ${SVC} ms, end to end ${TOT} ms, status $ST"
    check timing "$ST" "200" "Northwind customer with the most calls has a card"
    under "$SVC" 300 && pass timing "Northwind card in the service under 300 ms ($SVC ms)" || fail timing "Northwind card in the service $SVC ms"
    under "$TOT" 1000 && pass timing "Northwind end to end under 1 s ($TOT ms)" || fail timing "Northwind end to end $TOT ms"
  else info "no Northwind demo company: skipped its timing"; fi
fi

# ---- access ----
if want access; then
  check access "$(card "phone=$PHONE" "$AGENT" | jq -r '.customer.id')" "$X1" "an agent gets the card"
  check access "$(code GET "/customers/$X1/merges" "" "$AGENT")" "403" "an agent cannot list merges"
  check access "$(code GET "/customers/card?phone=%2B$D" "" "$OTHER" "$TG")" "404" "another company does not find the number"
  check access "$(code GET "/customers/$X1/card" "" "$OTHER" "$TG")" "404" "nor the customer by id"
  check access "$(code GET "/customers/card?phone=%2B$D" "" "$OTHER" "$TA")" "403" "a token for another company is refused here"
fi

echo; echo "==== Phase 2l summary ===="
printf '%s\n' "${SUMMARY[@]}"
[ $FAILED -eq 0 ] && echo "PHASE 2l PASSED" || echo "PHASE 2l FAILED"
exit $FAILED
