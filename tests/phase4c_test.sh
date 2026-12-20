#!/usr/bin/env bash
# ZenConnect Phase 4c: campaign audiences from business systems (build plan P4-10) on a running stack.
# A sandbox connection stands in for the billing system (synthetic "Invoices overdue 30 days" list with
# fictional +1 NPA 555-01xx numbers); Salesforce list views are tested against a fake only.
#   lists     GET integrations/audiences lists the connection with its four lists and the list size;
#             supervisors may read, agents may not; another company does not see the connection
#   members   the whole list (1,200 customers) is read in under 3 s, numbers unique, details included;
#             limit=5 returns five and says the list is longer
#   dnc       one of the customers is put on the internal do-not-call list: the dialer's preview count
#             says 1, and importing the list into a draft campaign adds 1,199 and leaves that number out
#   tests/phase4c_test.sh         all checks (in order)
# Tenant acme. The campaign stays a draft (nothing is dialled) and is deleted at the end with the
# do-not-call entry and the sandbox connection. Run as the stack's owner (docker access).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(lists members dnc)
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
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }
api() {  # method url token [json] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${4:+--data-binary "$4"} "$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
INT="http://127.0.0.1:8095/api/v1/tenants/$TA/integrations"
DIAL="http://127.0.0.1:8105/api/v1/tenants/$TA"
ADMIN=$(tok tenant_admin integrations zc-test-admin)
SUP=$(tok supervisor integrations "$(uuid)")
AGENT=$(tok agent integrations "$(uuid)")
DADMIN=$(tok tenant_admin,supervisor dialer service:zc-test)
SIZE=1200
TMP=$(mktemp -d)

SB=""; CAMP=""; DNC_PHONE=""; DNC_ADDED=""
cleanup() {
  [ -n "$CAMP" ] && api DELETE "$DIAL/campaigns/$CAMP" "$DADMIN" >/dev/null
  [ -n "$DNC_ADDED" ] && api DELETE "$DIAL/dnc/internal/$(jq -rn --arg p "$DNC_PHONE" '$p|@uri')" "$DADMIN" >/dev/null
  [ -n "$SB" ] && api DELETE "$INT/connections/$SB" "$ADMIN" >/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

r=$(api POST "$INT/connections" "$ADMIN" "{\"connector\":\"sandbox\",\"name\":\"p4c billing $$\",\"config\":{\"seed\":true,\"audience_size\":$SIZE}}")
SB=$(body "$r" | jq -r '.id // empty')
[ -n "$SB" ] || { echo "sandbox connection not created: ${r:0:200}"; exit 1; }
info "tenant acme=$TA, sandbox connection $SB"

check_lists() {
  local r sys
  r=$(api GET "$INT/audiences" "$SUP")
  sys=$(body "$r" | jq -c --arg id "$SB" '[.items[]? | select(.connection_id == $id)][0]')
  info "supervisor: $(code "$r") $(jq -c '{name, status, audiences: [.audiences[]? | "\(.id) \(.size)"]}' <<<"$sys")"
  local ok=1
  jq -e --argjson n "$SIZE" '.status == "ok" and (.audiences | length) == 4 and .audiences[0].id == "overdue_invoices" and .audiences[0].size == $n' \
    <<<"$sys" >/dev/null || ok=0
  local ag; ag=$(code "$(api GET "$INT/audiences" "$AGENT")")
  local other; other=$(api GET "http://127.0.0.1:8095/api/v1/tenants/$TG/integrations/audiences" "$(tok tenant_admin integrations zc-test-admin "$TG")")
  local leak; leak=$(body "$other" | jq --arg id "$SB" '[.items[]? | select(.connection_id == $id)] | length')
  local leak2; leak2=$(code "$(api GET "http://127.0.0.1:8095/api/v1/tenants/$TG/integrations/audiences/$SB/overdue_invoices/members?limit=1" "$(tok tenant_admin integrations zc-test-admin "$TG")")")
  info "agent $ag; globex sees the connection ${leak:-?} times, its members: $leak2"
  if [ $ok = 1 ] && [ "$ag" = 403 ] && [ "$(code "$other")" = 200 ] && [ "$leak" = 0 ] && [ "$leak2" = 404 ]; then
    pass lists "four lists with the size; agent 403; globex sees nothing (404)"
  else fail lists "lists or access wrong"; fi
}

check_members() {
  local t0 t1 ms r
  t0=$(date +%s%N)
  r=$(api GET "$INT/audiences/$SB/overdue_invoices/members" "$ADMIN")
  t1=$(date +%s%N); ms=$(( (t1 - t0) / 1000000 ))
  body "$r" > "$TMP/members.json"
  info "$(code "$r") in $ms ms: $(jq -c '{system, name, total, no_phone, truncated, n: (.items | length), unique: ([.items[].phone] | unique | length), first: .items[0]}' "$TMP/members.json")"
  local five; five=$(body "$(api GET "$INT/audiences/$SB/overdue_invoices/members?limit=5" "$SUP")" | jq -c '{n: (.items | length), truncated, total}')
  info "limit=5: $five"
  if [ "$(code "$r")" = 200 ] && [ "$ms" -lt 3000 ] \
     && jq -e --argjson n "$SIZE" '.total == $n and (.items | length) == $n and ([.items[].phone] | unique | length) == $n and .truncated == false
          and (.items[0].fields["Days overdue"] | tonumber) > 30 and (.items[0].name | length) > 0' "$TMP/members.json" >/dev/null \
     && jq -e '.n == 5 and .truncated == true' <<<"$five" >/dev/null; then
    pass members "$SIZE customers in $ms ms, unique numbers with details; limit=5 says there are more"
  else fail members "members wrong (${ms} ms)"; fi
}

check_dnc() {
  [ -s "$TMP/members.json" ] || body "$(api GET "$INT/audiences/$SB/overdue_invoices/members" "$ADMIN")" > "$TMP/members.json"
  DNC_PHONE=$(jq -r '.items[2].phone' "$TMP/members.json")
  local before; before=$(body "$(api GET "$DIAL/dnc/check?phone=$(jq -rn --arg p "$DNC_PHONE" '$p|@uri')" "$DADMIN")" | jq -r .dnc)
  [ "$before" = true ] && { fail dnc "fictional number $DNC_PHONE is already on the do-not-call list"; return; }
  local r; r=$(api POST "$DIAL/dnc" "$DADMIN" "$(jq -nc --arg p "$DNC_PHONE" '{entries: [{list: "internal", phone: $p, source: "api", reason: "phase 4c"}]}')")
  [ "$(code "$r")" = 201 ] && DNC_ADDED=1
  local phones; phones=$(jq -c '{phones: [.items[].phone], default_country: "US"}' "$TMP/members.json")
  local cnt; cnt=$(body "$(api POST "$DIAL/dnc/count" "$DADMIN" "$phones")")
  info "do-not-call entry $(code "$r"); preview count: $(jq -c . <<<"$cnt")"
  local qid qnum
  read -r qid qnum < <(curl -s -H "Authorization: Bearer $(tok tenant_admin acd service:zc-test)" "http://127.0.0.1:8093/api/v1/tenants/$TA/queues" \
    | jq -r '[.items[]? | select(.number != null and .number != "")][0] | "\(.id) \(.number)"')
  local cb; cb=$(jq -nc --arg q "$qid" --arg qn "$qnum" --arg n "p4c_$(date +%H%M%S)" '{name: $n, mode: "preview", queue_id: $q, queue_number: $qn,
    caller_id_number: "+12025550100", default_country: "US", source: "Phase 4c billing sandbox"}')
  r=$(api POST "$DIAL/campaigns" "$DADMIN" "$cb"); CAMP=$(body "$r" | jq -r '.id // empty')
  [ -n "$CAMP" ] || { fail dnc "campaign not created: $(body "$r" | head -c 300)"; return; }
  jq -c '{name: "Billing sandbox: Invoices overdue 30 days", source: "integration",
    records: [.items[] | {phone, external_ref, fields: ((.fields // {}) + {Name: .name})}]}' "$TMP/members.json" > "$TMP/import.json"
  local imp; imp=$(curl -s -X POST -H "Authorization: Bearer $DADMIN" -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    --data-binary @"$TMP/import.json" "$DIAL/campaigns/$CAMP/lists")
  local stored; stored=$(admin_sql "SELECT count(*) FILTER (WHERE phone_e164 = '$DNC_PHONE') || ' ' || count(*) FROM dialer_records WHERE campaign_id = '$CAMP'")
  info "campaign $CAMP (draft, queue ${qnum:-?}): import $(jq -c '{added, duplicates, do_not_call, list_rejected: .list.rejected, list_source: .list.source}' <<<"$imp"); stored dnc/all: $stored"
  if jq -e '.do_not_call == 1 and .checked == 1200 and .invalid == 0' <<<"$cnt" >/dev/null \
     && jq -e --argjson n "$SIZE" '.added == ($n - 1) and .do_not_call == 1 and .list.rejected == 1 and .list.source == "integration"' <<<"$imp" >/dev/null \
     && [ "$stored" = "0 $((SIZE - 1))" ]; then
    pass dnc "preview counts 1 do-not-call number; import adds $((SIZE - 1)) and leaves it out"
  else fail dnc "do-not-call handling wrong"; fi
}

for c in "${CHECKS[@]}"; do
  case "$c" in
    lists) check_lists ;; members) check_members ;; dnc) check_dnc ;;
    *) fail "$c" "unknown check" ;;
  esac
done
echo; printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
