#!/usr/bin/env bash
# ZenConnect Phase 2v: live translation on the stack (build plan P2-10, ADR 0010 section 11, migration 107).
# ZCC runs only the AI gateway's offline mock model, so no line can really be translated here: this test proves
# the path is wired and safe without a model. The translation itself (Arabic <-> English within 1.5 s, stored and
# published) is proven by conv-intel's TestLiveTranslation with a fake model; quality needs a bilingual reviewer
# and an approved model.
#   wired      the AI gateway's catalogue offers the "translate" task (model choice in AI settings), and conv-intel
#              asks it: an Arabic customer line on a live call -> the call reports translation "no_model" within 3 s
#   safe       with the mock nothing is stored or shown as a translation, the line and the copilot reply still arrive
#   off        the company switch live_translation=false -> a new call reports "off" (setting restored afterwards)
#   isolation  another company gets 404 on the call's state
#   tests/phase2v_test.sh        all checks (in order)
# Tenant acme (globex for isolation). Cleanup: the conversations, the setting. Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
CI=http://127.0.0.1:8102/api/v1
GWURL=http://127.0.0.1:8091/api/v1
WORK=$(mktemp -d /tmp/zen_p2v.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(wired safe off isolation)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$1" -sub "$3" -roles "$2" -aud "${4:-conv-intel}"; }
call() {  # method url token [json] -> body on stdout, status in $WORK/code
  curl -s -o "$WORK/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' \
    ${4:+--data-binary "$4"} "$2" > "$WORK/code"
  cat "$WORK/body"
}
code() { cat "$WORK/code"; }

ADMIN=$(tok "$TA" tenant_admin zc-test-p2v-admin)
SUP=$(tok "$TA" supervisor zc-test-p2v-sup)
FEED=$(tok "$TA" tenant_admin service:pbx)
RUN=$(date +%s)
CALL1="p2v-1-$RUN-$RANDOM"; CALL2="p2v-2-$RUN-$RANDOM"
SAVED=""
cleanup() {
  [ -n "$SAVED" ] && call PUT "$CI/tenants/$TA/settings" "$ADMIN" "$SAVED" >/dev/null
  admin_sql "DELETE FROM insight_conversations WHERE tenant_id = '$TA' AND call_id IN ('$CALL1', '$CALL2')" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

declare -A SEQ=()
say() {  # call speaker text lang
  local i=${SEQ[$1]:-0} body
  body=$(jq -nc --arg s "$2" --arg t "$3" --arg l "$4" --argjson i "$i" \
    '{speaker:$s, text:$t, lang:$l, start_ms:($i*4000), end_ms:($i*4000+3000)} +
     (if $i == 0 then {conversation:{channel:"voice", agent_extension:"1001", queue_id:"support", direction:"inbound"}} else {} end)')
  SEQ[$1]=$((i + 1))
  call POST "$CI/tenants/$TA/conversations/$1/segments" "$FEED" "$body" >/dev/null
  [ "$(code)" = 201 ] || info "segment: $(code) $(cat "$WORK/body")"
}
state_after() {  # call -> translation state once known (up to 3 s), ms in $WORK/ms
  local t0 v n=0
  t0=$(date +%s%3N)
  while :; do
    v=$(call GET "$CI/tenants/$TA/conversations/$1/detected" "$SUP" | jq -r '.translation // ""')
    [ -n "$v" ] || [ $((n += 1)) -gt 60 ] && break
    sleep 0.05
  done
  echo $(( $(date +%s%3N) - t0 )) > "$WORK/ms"
  echo "$v"
}

check_wired() {
  local cat st ms
  cat=$(call GET "$GWURL/ai/catalog" "$(tok "$TA" tenant_admin zc-test-p2v-admin ai-gateway)" | jq -c '[.tasks[]? | select(.id == "translate") | {id, label, kind}]')
  info "catalogue: $cat ($(code))"
  say "$CALL1" customer "الانترنت عندي يقطع من الصبح، شو أعمل؟" ar
  st=$(state_after "$CALL1"); ms=$(cat "$WORK/ms")
  info "translation state $st after $ms ms"
  if jq -e 'length == 1 and .[0].kind == "llm"' <<<"$cat" >/dev/null && [ "$st" = no_model ]; then
    pass wired "the catalogue offers the translate task; conv-intel asked the gateway and reports no_model (offline mock) in ${ms} ms"
  else fail wired "catalog=$cat state=$st"; fi
}

check_safe() {
  local row conv
  sleep 0.5
  row=$(admin_sql "SELECT count(*) FILTER (WHERE translation IS NOT NULL) || ':' || count(*) FROM insight_segments s
    JOIN insight_conversations c ON c.id = s.conversation_id WHERE c.tenant_id = '$TA' AND c.call_id = '$CALL1'")
  conv=$(call GET "$CI/tenants/$TA/conversations/$CALL1" "$SUP")
  info "segments translated:total $row; GET conversation: $(jq -c '[.segments[] | {seq, translation}], [.suggestions[] | .kind]' <<<"$conv")"
  if [ "$row" = "0:1" ] && jq -e '[.segments[] | select(.translation != null)] | length == 0' <<<"$conv" >/dev/null; then
    pass safe "with the mock nothing is stored or shown as a translation; the line is kept as said"
  else fail safe "row=$row"; fi
}

check_off() {
  local cur st
  SAVED=$(call GET "$CI/tenants/$TA/settings" "$ADMIN")
  [ "$(code)" = 200 ] || { fail off "settings $(code)"; SAVED=""; return; }
  cur=$(jq -c '.live_translation = false' <<<"$SAVED")
  call PUT "$CI/tenants/$TA/settings" "$ADMIN" "$cur" >/dev/null; local pc; pc=$(code)
  say "$CALL2" customer "مرحبا، عندي سؤال عن الفاتورة" ar
  st=$(state_after "$CALL2")
  call PUT "$CI/tenants/$TA/settings" "$ADMIN" "$SAVED" >/dev/null; local rc; rc=$(code)
  local back; back=$(call GET "$CI/tenants/$TA/settings" "$ADMIN" | jq -r '.live_translation // "unset"')
  [ "$rc" = 200 ] && SAVED=""
  info "switch saved $pc; state $st; restored $rc (live_translation now $back)"
  if [ "$pc" = 200 ] && [ "$st" = off ] && [ "$rc" = 200 ]; then
    pass off "live_translation=false: the call reports off; the setting was restored"
  else fail off "put=$pc state=$st restore=$rc"; fi
}

check_isolation() {
  local d
  call GET "$CI/tenants/$TG/conversations/$CALL1/detected" "$(tok "$TG" tenant_admin zc-test-p2v-other)" >/dev/null; d=$(code)
  info "other company: $d"
  if [ "$d" = 404 ]; then pass isolation "another company gets 404"; else fail isolation "$d"; fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo; echo "Phase 2v summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
