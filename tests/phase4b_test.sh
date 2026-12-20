#!/usr/bin/env bash
# ZenConnect Phase 4b: AI agent campaigns on the lab trunk (build plan P4-08, P4-11, P4-13, P4-14; ADR 0012 sections 10-12).
# A campaign in mode ai_agent dials lab numbers (+99900..., pbx-control's loopback trunk to a SIPp "customer" on
# SIP_IP:5094 that answers, talks and hangs up). Every live answer goes to the AI agent "support" instead of a queue.
# For the test the lab pseudo-country's pack is overridden for acme to require consent for AI voice calls and the
# AI to say it is automated (the GB-style rules); the override is removed at the end.
#   campaign  4 consented numbers are called and answered by the AI (call.ai_started, direction outbound), one number
#             without consent is blocked before any dial; every answered attempt has an AI outcome and the AI said
#             it is automated (ai_disclosed); no attempt is abandoned and the abandon rate is inside the pack limit
#   crm       each completed attempt's outcome and summary reach the CRM once: integrations ran log_call_outcome
#             on the sandbox connection exactly once per attempt (conversation dialer-attempt:<id>), attempts read
#             crm_status written with the sandbox activity id
#   overview  the Campaigns page API: the campaign is listed with today's funnel (4 numbers called, AI handled),
#             tiles count its calls; the best-time report splits the dials into groups and documents its method
#   tests/phase4b_test.sh           all checks (crm and overview need campaign first)
# The 500-number campaign (abandon rate against the pack, disclosure on every AI call, AI capacity) runs in CI as a
# simulation (services/dialer/internal/sim TestAIAgentCampaign500); this test proves the live path end to end.
# Needs: DIALER_LAB_PREFIX on (default in compose), deploy/compose/service-keys.sh run after this package (dialer
# signing key, kid "dialer" in service-jwks.json), INTEGRATIONS_SANDBOX=1, AI_GATEWAY_ENABLE_MOCK_PROVIDER=1.
# Tenant acme; synthetic numbers only. Run as the stack's owner; uses sudo for SIPp.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$TOOLS/zc_nats.py"
WORK=$(mktemp -d /tmp/zen_p4b.XXXXXX); chmod 755 "$WORK"

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
LAB_PORT=5094
CID=+97143000000
N=4

ALL=(campaign crm overview)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
dialer_api() {  # method path [json] -> body
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor dialer service:zc-test)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "http://127.0.0.1:8105/api/v1/tenants/$TA$2"
}
acd_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin,supervisor acd service:zc-test)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "http://127.0.0.1:8093/api/v1/tenants/$TA$2"
}
int_api() {
  curl -s -X "$1" -H "Authorization: Bearer $(tok tenant_admin integrations zc-test-admin)" -H 'Content-Type: application/json' \
    -H 'X-Requested-With: zenconnect' ${3:+--data-binary "$3"} "http://127.0.0.1:8095/api/v1/tenants/$TA/integrations$2"
}

PACK_BEFORE=""; CONN=""; CAMP=""; QCREATED=""; LAB=""
teardown() {
  [ -n "$LAB" ] && { sudo kill "$LAB" 2>/dev/null; wait "$LAB" 2>/dev/null; }
  [ -n "$CAMP" ] && dialer_api POST "/campaigns/$CAMP/complete" '{}' >/dev/null
  if [ -n "$PACK_BEFORE" ]; then dialer_api PUT /packs/ZZ "$PACK_BEFORE" >/dev/null; else dialer_api DELETE /packs/ZZ >/dev/null; fi
  [ -n "$CONN" ] && int_api DELETE "/connections/$CONN" >/dev/null
  [ -n "$QCREATED" ] && acd_api DELETE "/queues/$QCREATED" >/dev/null
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"
}
trap teardown EXIT

# synthetic customer audio for the lab trunk, generated, never committed
python3 "$TOOLS/amd_pcap.py" "$WORK/pcap" >/dev/null || { echo "cannot write pcaps" >&2; exit 2; }

# ---------------------------------------------------------------------------------------------- setup
setup() {
  local rz key jwks lab_on p
  rz=$(curl -s http://127.0.0.1:8105/readyz | jq -r .status 2>/dev/null)
  key=$([ -s "$COMPOSE_DIR/secrets/dialer/signing.seed" ] && echo yes || echo no)
  jwks=$(jq -r '[.keys[]?.kid] | index("dialer") != null' "$COMPOSE_DIR/secrets/service-jwks.json" 2>/dev/null)
  lab_on=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$("${DC[@]}" ps -q dialer)" 2>/dev/null | grep -c '^DIALER_LAB_PREFIX=+999')
  info "dialer readyz=$rz; signing key: $key; kid dialer in service-jwks.json: $jwks; lab numbers: $lab_on"
  [ "$rz" = ok ] && [ "$key" = yes ] && [ "$jwks" = true ] && [ "$lab_on" -ge 1 ] || {
    echo "not ready: run deploy/compose/service-keys.sh, then restart dialer, ai-gateway and integrations"; exit 2; }
  # the lab pack with GB-style AI rules, for acme only
  p=$(dialer_api GET /packs/ZZ)
  [ "$(jq -r .source <<<"$p")" = tenant ] && PACK_BEFORE=$(jq -c .pack <<<"$p")
  p=$(jq -c '.pack | del(.id) | .consent_required_for = ["ai_voice"] | .ai_disclosure_required = true' <<<"$p")
  info "lab pack for acme: $(dialer_api PUT /packs/ZZ "$p" | jq -c '(.pack // .) | {country, consent_required_for, ai_disclosure_required, max_abandon_rate_pct}')"
  # the sandbox CRM
  CONN=$(int_api POST /connections "{\"connector\":\"sandbox\",\"name\":\"p4b sandbox $$\",\"config\":{}}" | jq -r '.id // empty')
  # people who take over when the AI is busy
  QID=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .id' | head -1)
  QNUM=$(acd_api GET /queues | jq -r '.items[]? | select(.name == "support") | .number' | head -1)
  if [ -z "$QID" ]; then
    QID=$(acd_api POST /queues '{"name":"support","display_name":"Support (AI campaign test)","number":"8074","wrap_up_seconds":0}' | jq -r '.id // empty')
    QCREATED=$QID; QNUM=8074
  fi
  local old; for old in $(dialer_api GET /campaigns | jq -r '.items[]? | select((.name | startswith("p4b_")) and (.status == "running" or .status == "paused")) | .id'); do
    dialer_api POST "/campaigns/$old/complete" '{}' >/dev/null
  done
  info "sandbox connection ${CONN:-none}; fallback queue support ${QNUM:-?}${QCREATED:+ (created)}"
}

# ---------------------------------------------------------------------------------------------- checks
check_campaign() {
  local s_call s_voice i body recs n_done atts c
  s_call=$(zc last-seq ZC_CALL); s_voice=$(zc last-seq ZC_VOICE)
  body=$(jq -nc --arg q "$QID" --arg qn "$QNUM" --arg cid "$CID" --arg name "p4b_$(date +%H%M%S)" '{
    name: $name, mode: "ai_agent", ai_agent_id: "support", ai: {max_concurrent: 2, language: "en", brief: "Lab check: remind the customer about a synthetic overdue invoice."},
    queue_id: $q, queue_number: $qn, caller_id_number: $cid, caller_id_name: "Acme Lab", default_country: "ZZ",
    ring_timeout_seconds: 15, max_attempts: 1, amd: {enabled: true, machine_action: "hangup"},
    best_time: {enabled: true, holdout_pct: 20}, results_to_crm: true, source: "Phase 4b lab list"}')
  CAMP=$(dialer_api POST /campaigns "$body" | jq -r '.id // empty')
  [ -n "$CAMP" ] || { fail campaign "campaign not created: $(dialer_api POST /campaigns "$body" | head -c 300)"; return; }
  local base=$(( 1000000 + RANDOM % 8000000 ))
  recs=$(for i in $(seq 1 $N); do echo "{\"phone\":\"+99900$((base + i))\",\"external_ref\":\"p4b-$i\",\"consent\":{\"ai_voice\":true},\"fields\":{\"name\":\"Lab customer $i\"}}"; done
         echo "{\"phone\":\"+99900$((base + 9))\",\"external_ref\":\"p4b-noconsent\"}")
  recs=$(jq -sc '.' <<<"$recs")
  info "campaign $CAMP: import $(dialer_api POST "/campaigns/$CAMP/lists" "{\"name\":\"lab\",\"records\":$recs}" | jq -c '{added, rejected: (.rejected | length)}')"
  # the customers: answer, speak (human audio for AMD), stay 6 s with the AI, hang up
  sudo timeout 240 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_lab_hangup.xml" -i "$IP" -p $LAB_PORT -mp 27300 -m $N -aa \
    -key pcap "$WORK/pcap/human.pcap" -d 6000 -timeout 200s -timeout_error >/dev/null 2>&1 &
  LAB=$!
  sleep 0.5
  info "start: $(dialer_api POST "/campaigns/$CAMP/start" '{"acknowledge_warnings":true}' | jq -c '{status: (.campaign.status // .status), warnings: [(.warnings // [])[] | .code]}')"
  for i in $(seq 1 180); do
    atts=$(dialer_api GET "/campaigns/$CAMP/attempts?limit=100" | jq -c '.items // []')
    n_done=$(jq '[.[] | select(.dialed_at != null and .outcome != null and (.ai_outcome != null or .outcome != "connected"))] | length' <<<"$atts")
    [ "$n_done" -ge $N ] && break; sleep 1
  done
  wait "$LAB"; local rl=$?; LAB=""
  RECS=$(dialer_api GET "/campaigns/$CAMP/records?limit=100" | jq -c '.items // []')
  STATS=$(dialer_api GET "/campaigns/$CAMP/stats")
  ATTS=$(jq -c '[.[] | select(.dialed_at != null)]' <<<"$atts")  # dialled attempts; a blocked number logs one without a dial
  info "attempts without a dial (compliance refusals): $(jq -c '[.[] | select(.dialed_at == null) | {phone, outcome}]' <<<"$atts")"
  local calls voice
  calls=$(zc collect ZC_CALL "$s_call"); voice=$(zc collect ZC_VOICE "$s_voice")
  printf '%s\n' "$calls" > "$WORK/calls.jsonl"; printf '%s\n' "$voice" > "$WORK/voice.jsonl"
  jq -c '.[] | {phone, outcome, amd_result, ai_agent_id, ai_outcome, ai_flow_outcome, ai_disclosed, best_time_group, talk_seconds}' <<<"$ATTS" | sed 's/^/     attempt /'
  info "records: $(jq -c '[.[] | {ref: .external_ref, status, block_reason}]' <<<"$RECS")"
  info "abandon: $(jq -c '.live.abandon // {}' <<<"$STATS"); customer UAS rc=$rl"
  local started outbound
  started=$(jq -r 'select(.event.type == "zc.call.ai_started") | .event.data.call_id' "$WORK/calls.jsonl" | sort -u | grep -c . || true)
  outbound=$(jq -r 'select(.event.type == "zc.voice.started") | .event.data.direction // "-"' "$WORK/voice.jsonl" | sort | uniq -c | tr '\n' ' ')
  info "AI sessions started on campaign calls: $started; voice.started directions: ${outbound:-none}"
  local bad=()
  [ "$(jq '[.[] | select(.outcome == "connected" and .amd_result == "human")] | length' <<<"$ATTS")" -eq $N ] || bad+=("not all $N answered by a person")
  [ "$(jq '[.[] | select(.ai_agent_id == "support" and (.ai_outcome | IN("contained", "handoff", "abandoned")))] | length' <<<"$ATTS")" -eq $N ] || bad+=("AI outcome missing")
  [ "$(jq '[.[] | select(.ai_disclosed == true)] | length' <<<"$ATTS")" -eq $N ] || bad+=("AI did not say it is automated on every call")
  [ "$(jq '[.[] | select(.abandoned == true)] | length' <<<"$ATTS")" -eq 0 ] || bad+=("abandoned attempts")
  jq -e '[.[] | select(.external_ref == "p4b-noconsent" and .status == "blocked" and .block_reason == "no_consent")] | length == 1' <<<"$RECS" >/dev/null || bad+=("number without consent not blocked")
  [ "$(jq '[.[] | select(.phone | endswith("'$((base + 9))'"))] | length' <<<"$ATTS")" -eq 0 ] || bad+=("number without consent was dialled")
  [ "$(jq length <<<"$ATTS")" -eq $N ] || bad+=("$(jq length <<<"$ATTS") dials, expected $N")
  jq -e '(.live.abandon.rate_pct // 0) <= (.live.abandon.limit_pct // 3)' <<<"$STATS" >/dev/null || bad+=("abandon rate over the limit")
  [ "$started" -ge $N ] || bad+=("call.ai_started $started")
  [ ${#bad[@]} -eq 0 ] || diagnose_ai
  if [ ${#bad[@]} -eq 0 ]; then pass campaign "AI agent campaign: $N lab customers answered by AI agent support (disclosure said on every call, AMD human), the number without AI consent blocked before dialling, no abandoned call"
  else fail campaign "${bad[*]}"; fi
}

diagnose_ai() {  # on a campaign failure: what the voice agent and dialer said about these calls
  local ids
  ids=$(jq -r '.[] | .call_id // empty' <<<"$ATTS" | paste -sd'|')
  info "voice.ended for campaign calls: $(jq -c 'select(.event.type == "zc.voice.ended") | .event.data | {call_id, outcome, flow_outcome, handoff_reason, disclosed}' "$WORK/voice.jsonl" | grep -E "${ids:-none}" | tr '\n' ' ')"
  info "call.ai_ended: $(jq -c 'select(.event.type == "zc.call.ai_ended") | .event.data | {call_id, reason, outcome}' "$WORK/calls.jsonl" | grep -E "${ids:-none}" | tr '\n' ' ')"
  info "voice sessions still checkpointed: $(zc kv-keys zc_voice_sessions s. 2>/dev/null | grep -c . || true)"
  echo "     voice-agent log:"; "${DC[@]}" logs --since 10m voice-agent 2>&1 | grep -E "session .* (started|ended)|Traceback|ERROR|WARNING" | tail -n 20 | sed 's/^/       /'
  echo "     dialer log:"; "${DC[@]}" logs --since 10m dialer 2>&1 | grep -E "AI result|voice.ended|ai_ended|error" | tail -n 20 | sed 's/^/       /'
}

check_crm() {
  [ -n "$CAMP" ] || { fail crm "needs the campaign check first"; return; }
  local i atts done_n ids runs bad=()
  for i in $(seq 1 90); do  # 15 s grace after each call, then the writer's next pass
    atts=$(dialer_api GET "/campaigns/$CAMP/attempts?limit=100" | jq -c '[(.items // [])[] | select(.outcome != null and .dialed_at != null)]')
    done_n=$(jq '[.[] | select(.crm_status == "written" or .crm_status == "failed")] | length' <<<"$atts")
    [ "$done_n" -ge "$(jq length <<<"$atts")" ] && break; sleep 1
  done
  jq -c '.[] | {id, crm_status, crm_ref, crm_error}' <<<"$atts" | sed 's/^/     /'
  ids=$(jq -r '[.[].id | "dialer-attempt:" + .] | map("'"'"'" + . + "'"'"'") | join(",")' <<<"$atts")
  runs=$(admin_sql "SELECT conversation_id || ' ' || count(*) || ' ' || string_agg(status, ',') || ' ' || coalesce(min(source), '-')
                    FROM integration_action_runs WHERE tenant_id = '$TA' AND tool = 'log_call_outcome' AND conversation_id IN ($ids)
                    GROUP BY conversation_id ORDER BY 1")
  info "action runs per attempt: $(tr '\n' ';' <<<"$runs")"
  [ "$(jq '[.[] | select(.crm_status == "written" and (.crm_ref | startswith("ACT-")))] | length' <<<"$atts")" -eq "$(jq length <<<"$atts")" ] || bad+=("not every attempt written")
  [ "$(grep -c ' 1 succeeded ' <<<"$runs")" -eq "$(jq length <<<"$atts")" ] || bad+=("not exactly one succeeded run per attempt")
  grep -q 'service:dialer' <<<"$runs" || bad+=("runs not made by the dialer")
  if [ ${#bad[@]} -eq 0 ]; then pass crm "every completed attempt ($(jq length <<<"$atts")) has exactly one CRM activity (log_call_outcome on the sandbox, by service:dialer), attempts read written with the activity id"
  else fail crm "${bad[*]}"; fi
}

check_overview() {
  [ -n "$CAMP" ] || { fail overview "needs the campaign check first"; return; }
  local ov c bt bad=()
  ov=$(dialer_api GET "/campaigns/overview?tz=UTC")
  c=$(jq -c --arg id "$CAMP" '.campaigns[]? | select(.id == $id)' <<<"$ov")
  bt=$(dialer_api GET "/campaigns/$CAMP/best_time")
  info "tiles: $(jq -c '.tiles | {calls_placed_today, connect_rate_pct, ai_handled_pct, abandon_rate_pct, abandon_limit_pct}' <<<"$ov")"
  info "campaign: $(jq -c '{mode, status, source_label, connect_rate_pct, today: .figures.today, calling_window}' <<<"$c")"
  info "best time: $(jq -c '{enabled, holdout_pct, groups, lift_pts}' <<<"$bt")"
  jq -e --argjson n $N '.mode == "ai_agent" and .source_label == "Phase 4b lab list" and .figures.today.numbers_called == $n and .figures.today.ai_connected >= $n' <<<"$c" >/dev/null || bad+=("campaign row")
  jq -e --argjson n $N '.tiles.calls_placed_today >= $n' <<<"$ov" >/dev/null || bad+=("tiles")
  jq -e --argjson n $N '.enabled == true and ([.groups[].dials] | add) == $n and (.method | length > 20)' <<<"$bt" >/dev/null || bad+=("best-time report")
  if [ ${#bad[@]} -eq 0 ]; then pass overview "Campaigns page API: campaign listed with today's funnel ($N called, AI handled), tiles count it; best-time report splits its $N dials into groups and states the method"
  else fail overview "${bad[*]}"; fi
}

echo "ZenConnect Phase 4b tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
setup
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
echo
echo "===== PHASE 4b SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
