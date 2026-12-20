#!/usr/bin/env bash
# ZenConnect Phase 1b: pbx-provisioner + pbx-control (ADR 0003 / 0004 / 0005).
#   tests/phase1b_test.sh              all checks
#   tests/phase1b_test.sh queue        selected checks
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
ZC="$ROOT/tests/tools/zc_nats.py"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1b.XXXXXX); chmod 700 "$WORK"
trap 'sudo rm -rf "$WORK"; jobs -p | xargs -r kill 2>/dev/null' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local; G=globex.local
TEST_EXT=1050

ALL=(services provision_create provision_delete events no_puback queue_bridge queue_reoffer queue_cancel
     queue_no_acd queue_fallback originate check_sync voicemail_api acd_real services_more)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats, pylibsrtp" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 pylibsrtp >/dev/null
zc() { "$VENV/bin/python" "$ZC" "$@"; }

pw()  { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs()  { "${DC[@]}" exec -T freeswitch fs_cli -x "$1"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1"; }
app_tx() {  # tenant sql  -- transaction-local tenant, as ADR 0003 requires
  "${DC[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres psql -h 127.0.0.1 -U "$APP_DB_USER" -d "$POSTGRES_DB" \
    -v ON_ERROR_STOP=1 -qtAX -c "BEGIN; SELECT set_config('app.tenant_id', '$1', true); $2; COMMIT;"
}
tenant_id() { admin_sql "SELECT id FROM tenants WHERE sip_domain = '$1'"; }
TA=$(tenant_id "$A"); TG=$(tenant_id "$G")
sipp_() { sudo timeout 120 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 90s -timeout_error "$@" >/dev/null 2>&1; }
register() { sipp_ -sf "$SC/register.xml" -s "$1" -au "$1" -ap "$3" -key domain "$2" -m 1 -p "$4" -recv_timeout 5000; }
absorb_mwi() { sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p "$1" -timeout 8s >/dev/null 2>&1; }
reg_ready() { register "$1" "$A" "$(pw $A "$1")" "$2" || return 1; absorb_mwi "$2"; return 0; }
uas() {  # scenario port mport name [extra...] (background)
  local sf=$1 port=$2 mport=$3 name=$4; shift 4
  sudo timeout 90 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/$sf" -m 1 -p "$port" -mp "$mport" -rtp_echo -aa \
    -key domain "$A" -key pcap "$PCAP" -timeout 60s -timeout_error -trace_msg -message_file "$WORK/$name.msg" "$@" >/dev/null 2>&1 &
}
uac() {  # domain from dest port mport hold [scenario]
  sipp_ -sf "$SC/${7:-uac_auth.xml}" -s "$3" -au "$2" -ap "$(pw "$1" "$2")" -key from_user "$2" -key domain "$1" \
    -key pcap "$PCAP" -d "$6" -m 1 -p "$4" -mp "$5"
}
user_exists() { fs "user_exists id $1 $2" | tr -d '\r\n '; }
wait_user() {
  local t0 now; t0=$(date +%s%3N)
  while :; do
    [ "$(user_exists "$1" "$2")" = "$3" ] && { echo $(( $(date +%s%3N) - t0 )); return 0; }
    now=$(date +%s%3N); [ $((now - t0)) -gt 5000 ] && { echo $((now - t0)); return 1; }
    sleep 0.2
  done
}
cmd() { zc request "$@"; }   # subject data_json [tenantid_override]
# start a stub ACD for acme; wait for the first enqueue; sets CALL_ID CONTACT_ID QUEUE_ID
stub_wait() {  # mode file [fallback_ext]
  "$VENV/bin/python" "$ZC" stub-acd "$TA" "$1" 30 "${3:-}" > "$2" 2>&1 &   # python itself, so $! is its pid
  STUB=$!
  local i; for i in $(seq 1 50); do grep -q '"ready"' "$2" 2>/dev/null && break; sleep 0.1; done
}
await_enqueue() {  # file -> sets CALL_ID CONTACT_ID QUEUE_ID ENV_OK
  local i line; for i in $(seq 1 80); do line=$(grep -m1 call_id "$1" 2>/dev/null) && break; sleep 0.1; done
  CALL_ID=$(jq -r .call_id <<<"$line"); CONTACT_ID=$(jq -r '.contact_id // empty' <<<"$line")
  QUEUE_ID=$(jq -r '.queue_id // empty' <<<"$line"); ENV_OK=$(jq -r '.envelope_ok and .tenant_ok' <<<"$line")
}
bridge_req() {  # ext attempt [tenant]
  cmd "zc.${3:-$TA}.call.cmd.bridge" \
    "{\"call_id\":\"$CALL_ID\",\"contact_id\":\"$CONTACT_ID\",\"queue_id\":\"$QUEUE_ID\",\"attempt\":$2,\"target\":{\"type\":\"extension\",\"value\":\"$1\"},\"ring_timeout_seconds\":15,\"caller_id_name\":\"[sales] Test\"}"
}
events_since() { zc collect ZC_CALL "$1"; }
# The real ACD answers every tenant's queue.cmd.enqueue; stub-based checks need it out of the way.
acd_down() { "${DC[@]}" stop acd >/dev/null 2>&1 || true; }
acd_up() {
  "${DC[@]}" start acd >/dev/null 2>&1
  local i; for i in $(seq 1 60); do curl -sf http://127.0.0.1:8093/readyz >/dev/null && return 0; sleep 0.5; done; return 1
}

# ---------------------------------------------------------------------------------------------
check_services() {
  local bad=()
  for s in pbx-provisioner pbx-control; do
    local cid st; cid=$("${DC[@]}" ps -q "$s"); st=$([ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid")
    [ "$st" = healthy ] || bad+=("$s=$st")
  done
  curl -sf http://127.0.0.1:8098/readyz >/dev/null || bad+=("provisioner /readyz")
  curl -sf http://127.0.0.1:8099/readyz >/dev/null || bad+=("pbx-control /readyz")
  local nb=(docker run --rm --network zenconnect_default -e NATS_USER="$NATS_APP_USER" -e NATS_PASSWORD="$NATS_APP_PASSWORD"
            natsio/nats-box:latest nats --server nats://nats:4222)
  "${nb[@]}" consumer ls ZC_PBX -n 2>/dev/null | grep -q pbx-provisioner-ext || bad+=("durable consumer pbx-provisioner-ext missing")
  local s_call s_pbx
  s_call=$("${nb[@]}" stream info ZC_CALL --json 2>/dev/null | jq -c .config.subjects)
  s_pbx=$("${nb[@]}" stream info ZC_PBX --json 2>/dev/null | jq -c .config.subjects)
  info "stream subjects: ZC_CALL=$s_call ZC_PBX=$s_pbx"
  [ "$s_call" = '["zc.*.call.*"]' ] || bad+=("ZC_CALL subjects $s_call")
  [ "$(jq -c sort <<<"$s_pbx")" = '["zc.*.pbx.dialing.*","zc.*.pbx.did.*","zc.*.pbx.extension.*","zc.*.pbx.group.*","zc.*.pbx.routing.*","zc.*.pbx.trunk.*"]' ] || bad+=("ZC_PBX subjects $s_pbx")
  if [ ${#bad[@]} -eq 0 ]; then pass services "pbx-provisioner + pbx-control healthy; consumer pbx-provisioner-ext; streams capture events only (ZC_CALL zc.*.call.*, ZC_PBX zc.*.pbx.extension|trunk|did|dialing|group|routing.*)"
  else fail services "${bad[*]}"; fi
}

check_provision_create() {
  local pwt ha1 ha1b ms ok=1 note=()
  pwt=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
  ha1=$(printf '%s' "$TEST_EXT:$A:$pwt" | md5sum | cut -d' ' -f1)
  ha1b=$(printf '%s' "$TEST_EXT@$A:$A:$pwt" | md5sum | cut -d' ' -f1)
  app_tx "$TA" "DELETE FROM sip_subscribers WHERE username = '$TEST_EXT'" >/dev/null
  app_tx "$TA" "INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
                VALUES ('$TA', '$TEST_EXT', '$A', '$ha1', '$ha1b', 'Provisioner Test')" >/dev/null \
    || { fail provision_create "insert as zen_app failed"; return; }
  zc ext-event created "$TA" "$TEST_EXT" "Provisioner Test" >/dev/null
  if ms=$(wait_user $TEST_EXT $A true); then info "FreeSWITCH knows $TEST_EXT@$A ${ms} ms after extension.created"
  else ok=0; note+=("not known after ${ms} ms"); fi
  register "$TEST_EXT" "$A" "$pwt" 25080 || { ok=0; note+=("register failed"); }
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -m 1 -p 25080 -mp 27080 -rtp_echo -aa \
      -timeout 40s -timeout_error >/dev/null 2>&1 & local u=$!
  sleep 0.5
  uac "$A" 1000 "$TEST_EXT" 25062 26000 3000; local rc=$?
  wait $u; local ru=$?
  info "call 1000 -> $TEST_EXT: caller rc=$rc, callee rc=$ru"
  [ $rc -eq 0 ] && [ $ru -eq 0 ] || { ok=0; note+=("call failed"); }
  echo "$pwt" > "$WORK/testpw"
  if [ $ok -eq 1 ]; then pass provision_create "zen_app inserts $TEST_EXT + extension.created -> FreeSWITCH knows it in ${ms} ms (<5 s); it registers and takes a call"
  else fail provision_create "${note[*]}"; fi
}

check_provision_delete() {
  local ms ok=1 note=() pwt
  pwt=$(cat "$WORK/testpw" 2>/dev/null || echo none)
  app_tx "$TA" "DELETE FROM sip_subscribers WHERE username = '$TEST_EXT'" >/dev/null
  zc ext-event deleted "$TA" "$TEST_EXT" >/dev/null
  if ms=$(wait_user $TEST_EXT $A false); then info "FreeSWITCH forgot $TEST_EXT@$A ${ms} ms after extension.deleted"
  else ok=0; note+=("still known after ${ms} ms"); fi
  if register "$TEST_EXT" "$A" "$pwt" 25080; then ok=0; note+=("deleted extension could still register"); fi
  fs "sofia status profile internal reg $TEST_EXT" | grep -q "$TEST_EXT@$A" && { ok=0; note+=("registration not flushed"); }
  if [ $ok -eq 1 ]; then pass provision_delete "delete + extension.deleted -> removed from FreeSWITCH in ${ms} ms, registration flushed, can no longer register"
  else fail provision_delete "${note[*]}"; fi
}

check_events() {
  local seq0 mark out="$WORK/events.jsonl" bad=()
  seq0=$(zc last-seq ZC_CALL)
  mark=$(admin_sql "SELECT now()")
  uac "$A" 1000 9196 25062 26000 2000 || bad+=("acme call 1 failed")
  uac "$A" 1001 9196 25063 26010 2000 || bad+=("acme call 2 failed")
  uac "$G" 1000 9196 25064 26020 2000 || bad+=("globex call failed")
  sleep 2
  events_since "$seq0" > "$out"
  local cdrs n_cdr n_ended
  cdrs=$(admin_sql "SELECT call_uuid || '|' || tenant_id FROM cdrs WHERE inserted_at >= '$mark' ORDER BY call_uuid")
  n_cdr=$(grep -c . <<<"$cdrs")
  n_ended=$(jq -s '[.[] | select(.event.type == "zc.call.ended")] | length' "$out")
  info "events since seq $seq0: $(wc -l < "$out") ($(jq -rs 'group_by(.event.type) | map("\(.[0].event.type | sub("zc.call.";""))=\(length)") | join(" ")' "$out")); CDR rows: $n_cdr"
  while IFS='|' read -r cu tid; do
    [ -n "$cu" ] || continue
    for k in started answered ended; do
      jq -e --arg c "$cu" --arg t "$tid" --arg k "$k" -s \
        'any(.[]; .event.correlationid == $c and .event.type == "zc.call.\($k)" and .subject == "zc.\($t).call.\($k)" and .event.tenantid == $t)' \
        "$out" >/dev/null || bad+=("call $cu missing $k on tenant subject")
    done
  done <<<"$cdrs"
  local env_bad
  env_bad=$(jq -r '
      select(.event.specversion != "1.0"
        or (.event.id | test("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$") | not)
        or .msg_id != .event.id or .event.source != "service/pbx-control"
        or ("zc.\(.event.tenantid).call." + (.event.type | sub("^zc\\.call\\."; ""))) != .subject
        or .event.dataschema != (.event.type + "/v1") or .event.correlationid != .event.data.call_id
        or (.event.data | has("call_id") and has("sip_call_id") and has("direction") and has("caller_id_number")
            and has("caller_id_name") and has("destination_number") and (.extensions | type == "array")) | not)
      | .seq' "$out" | tr '\n' ' ')
  [ -z "$env_bad" ] || bad+=("envelope/common-field violations at seq: $env_bad")
  jq -e -s '[.[] | .event | select(.type == "zc.call.started") | .data | has("started_at")] | all' "$out" >/dev/null || bad+=("started_at missing")
  jq -e -s '[.[] | .event | select(.type == "zc.call.answered") | .data | has("answered_at") and has("answered_by_extension")] | all' "$out" >/dev/null || bad+=("answered fields missing")
  jq -e -s '[.[] | .event | select(.type == "zc.call.ended") | .data | has("ended_at") and has("duration_sec") and has("billsec") and has("hangup_cause") and has("recording")] | all' "$out" >/dev/null || bad+=("ended fields missing")
  jq -e -s '[.[] | .event | select(.type == "zc.call.started") | .data | .direction == "internal" and (.extensions | length >= 1)] | all' "$out" >/dev/null || bad+=("direction/extensions wrong")
  [ "$(jq -r --arg tg "$TG" 'select(.subject == "zc.\($tg).call.ended") | .seq' "$out" | wc -l)" -ge 1 ] || bad+=("no globex ended event")
  local leaks=0 v
  for v in $(jq -r '.[][] | .password? // empty, .vm_pin? // empty' "$CREDS") \
           $(grep -E '^[A-Z_]*(PASSWORD|SECRET|KEY)=' "$COMPOSE_DIR/.env" | cut -d= -f2-) \
           $(admin_sql "SELECT ha1 FROM sip_subscribers"); do
    [ ${#v} -ge 6 ] && grep -qF -- "$v" "$out" && leaks=$((leaks + 1))
  done
  [ $leaks -eq 0 ] || bad+=("$leaks secret values in event payloads")
  [ "$n_ended" -eq "$n_cdr" ] && [ "$n_cdr" -eq 3 ] || bad+=("ended events $n_ended != CDR rows $n_cdr (want 3)")
  if [ ${#bad[@]} -eq 0 ]; then
    pass events "3 calls -> started/answered/ended on zc.<tenant>.call.* with the agreed fields (CloudEvents 1.0, UUIDv7 = Nats-Msg-Id); ended events = CDR rows = 3; no secrets"
  else fail events "${bad[*]}"; fi
}

check_no_puback() {
  local r; r=$(cmd "zc.$TA.call.cmd.bridge" '{"call_id":"00000000-0000-4000-8000-000000000000","contact_id":"c1","attempt":1,"target":{"type":"extension","value":"1001"}}')
  info "reply to call.cmd.bridge for an unknown call: $r"
  if jq -e 'has("ok") and (has("stream") | not) and .code == "call_gone"' <<<"$r" >/dev/null 2>&1; then
    pass no_puback "call.cmd.bridge is answered by pbx-control ({ok:false, code:call_gone}), not by a JetStream PubAck"
  else fail no_puback "unexpected reply: $r"; fi
}

check_queue_bridge() {
  acd_down
  local f="$WORK/stub1.jsonl" seq0 r1 r2 rm out="$WORK/q1.jsonl" bad=()
  reg_ready 1001 25071 || { fail queue_bridge "1001 could not register"; return; }
  uas uas_answer.xml 25071 27010 qb_1001; local u=$!
  stub_wait accept "$f"
  seq0=$(zc last-seq ZC_CALL)
  uac "$A" 1000 8000 25062 26000 12000 & local a=$!
  await_enqueue "$f"
  info "enqueue request: call_id=$CALL_ID (CloudEvents envelope, tenant ok: $ENV_OK) -> contact_id=$CONTACT_ID"
  rm=$(bridge_req 1001 1 "$TG")
  r1=$(bridge_req 1001 1)
  sleep 0.5
  r2=$(bridge_req 1001 1)           # duplicate (call_id, contact_id, attempt)
  sleep 1
  local legs; legs=$(fs "show channels as json" | jq '[.rows[]? | select(.direction == "outbound" and (.name | test("^sofia/internal/1001@")))] | length')
  info "bridge on globex subject -> $rm; bridge -> $r1; duplicate -> $r2; agent legs ringing/up for 1001: $legs"
  wait $a; local ra=$?; wait $u; local ru=$?; kill $STUB 2>/dev/null
  sleep 1
  events_since "$seq0" > "$out"
  local bridged ended
  bridged=$(jq -c --arg c "$CALL_ID" 'select(.event.type == "zc.call.bridged" and .event.data.call_id == $c) | .event.data' "$out" | head -1)
  ended=$(jq -c --arg c "$CALL_ID" 'select(.event.type == "zc.call.ended" and .event.data.call_id == $c) | .event.data | {contact_id, queue_id, extensions}' "$out" | head -1)
  local answered_by; answered_by=$(jq -r --arg c "$CALL_ID" 'select(.event.type == "zc.call.answered" and .event.data.call_id == $c) | .event.data.answered_by_extension' "$out" | head -1)
  info "call.bridged: $bridged"
  info "call.ended: $ended; answered_by_extension (queue answered): $answered_by"
  [ "$ENV_OK" = true ] || bad+=("enqueue was not a correct CloudEvents envelope")
  jq -e '.ok == false and .code == "tenant_mismatch"' <<<"$rm" >/dev/null || bad+=("globex bridge not rejected: $rm")
  [ "$(jq -c . <<<"$r1")" = '{"ok":true}' ] && [ "$(jq -c . <<<"$r2")" = '{"ok":true}' ] || bad+=("bridge replies $r1 / $r2")
  [ "$legs" -le 1 ] || bad+=("duplicate rang twice ($legs legs)")
  jq -e --arg ct "$CONTACT_ID" '.contact_id == $ct and .extension == "1001" and (.agent_leg_id | length) == 36' <<<"$bridged" >/dev/null || bad+=("call.bridged wrong")
  jq -e --arg ct "$CONTACT_ID" --arg q "$QUEUE_ID" '.contact_id == $ct and .queue_id == $q and (.extensions | index("1000") and index("1001"))' <<<"$ended" >/dev/null || bad+=("call.ended wrong")
  [ "$answered_by" = null ] || bad+=("answered_by_extension should be null for a queue answer")
  [ $ra -eq 0 ] && [ $ru -eq 0 ] || bad+=("sipp caller=$ra agent=$ru")
  if [ ${#bad[@]} -eq 0 ]; then
    pass queue_bridge "8000 -> enqueue (CloudEvents) -> stub ACD -> call.cmd.bridge to 1001: agent rings once (duplicate ignored), bridged; call.bridged + call.ended carry contact_id/queue_id; other tenant's bridge = tenant_mismatch"
  else fail queue_bridge "${bad[*]}"; fi
}

check_queue_reoffer() {
  acd_down
  local f="$WORK/stub2.jsonl" seq0 out="$WORK/q2.jsonl" bad=()
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail queue_reoffer "registration failed"; return; }
  uas uas_ring.xml 25071 27010 ro_1001; local u1=$!
  uas uas_answer.xml 25072 27020 ro_1002; local u2=$!
  stub_wait accept "$f"
  seq0=$(zc last-seq ZC_CALL)
  uac "$A" 1000 8000 25062 26000 10000 & local a=$!
  await_enqueue "$f"
  local r1 r2; r1=$(bridge_req 1001 1); sleep 2; r2=$(bridge_req 1002 2)
  wait $u1; local ru1=$?; wait $u2; local ru2=$?; wait $a; local ra=$?; kill $STUB 2>/dev/null
  sleep 1
  events_since "$seq0" > "$out"
  local failed bridged
  failed=$(jq -r --arg c "$CALL_ID" 'select(.event.type == "zc.call.bridge_failed" and .event.data.call_id == $c) | .event.data.extension' "$out" | tr '\n' ' ')
  bridged=$(jq -r --arg c "$CALL_ID" 'select(.event.type == "zc.call.bridged" and .event.data.call_id == $c) | .event.data.extension' "$out" | tr '\n' ' ')
  info "attempt 1 -> 1001: $r1 (1001 CANCELled rc=$ru1); attempt 2 -> 1002: $r2 (answered rc=$ru2); bridged: $bridged; bridge_failed: ${failed:-none}"
  [ $ru1 -eq 0 ] || bad+=("1001 was not cancelled")
  [ $ru2 -eq 0 ] && [ $ra -eq 0 ] || bad+=("rc 1002=$ru2 caller=$ra")
  [ "$bridged" = "1002 " ] || bad+=("bridged '$bridged'")
  [ -z "$failed" ] || bad+=("cancelled offer reported as bridge_failed")
  if [ ${#bad[@]} -eq 0 ]; then pass queue_reoffer "re-offer attempt 2 to 1002 cancels attempt 1 still ringing at 1001 (no bridge_failed for it); 1002 bridged"
  else fail queue_reoffer "${bad[*]}"; fi
}

check_queue_cancel() {
  acd_down
  local f="$WORK/stub3.jsonl" bad=()
  reg_ready 1001 25071 || { fail queue_cancel "registration failed"; return; }
  uas uas_ring.xml 25071 27010 cb_1001; local u=$!
  stub_wait accept "$f"
  uac "$A" 1000 8000 25062 26000 9000 & local a=$!
  await_enqueue "$f"
  local r1 rc exists app
  r1=$(bridge_req 1001 1); sleep 2
  rc=$(cmd "zc.$TA.call.cmd.cancel_bridge" "{\"call_id\":\"$CALL_ID\",\"contact_id\":\"$CONTACT_ID\",\"attempt\":1}")
  wait $u; local ru=$?
  sleep 1
  exists=$(fs "uuid_exists $CALL_ID" | tr -d '\r\n')
  app=$(fs "show channels as json" | jq -r --arg c "$CALL_ID" '.rows[]? | select(.uuid == $c) | "\(.application) \(.application_data)"')
  wait $a; local ra=$?; kill $STUB 2>/dev/null
  info "bridge -> $r1; cancel_bridge -> $rc; 1001 got CANCEL rc=$ru; caller still up: $exists, now running: $app; caller rc=$ra"
  jq -e '.ok == true and .cancelled == 1' <<<"$rc" >/dev/null || bad+=("cancel reply $rc")
  [ $ru -eq 0 ] || bad+=("1001 not cancelled")
  [ "$exists" = true ] && grep -q 'local_stream://moh' <<<"$app" || bad+=("caller not on hold after cancel")
  [ $ra -eq 0 ] || bad+=("caller rc=$ra")
  if [ ${#bad[@]} -eq 0 ]; then pass queue_cancel "cancel_bridge drops the ringing agent leg (1001 gets CANCEL); caller stays on music on hold"
  else fail queue_cancel "${bad[*]}"; fi
}

check_queue_no_acd() {
  acd_down
  local seq0 out="$WORK/q4.jsonl" t0 t1 dest
  seq0=$(zc last-seq ZC_CALL)
  t0=$(date +%s.%N)
  uac "$A" 1000 8001 25062 26000 0 uac_wait_bye.xml; local ra=$?
  t1=$(date +%s.%N)
  sleep 1
  events_since "$seq0" > "$out"
  dest=$(jq -r 'select(.event.type == "zc.call.ended") | .event.data.destination_number' "$out" | tail -1)
  local secs; secs=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.1f", b-a}')
  info "no ACD responder: call ended by the PBX after ${secs}s (caller rc=$ra), last destination $dest"
  if [ $ra -eq 0 ] && [ "$dest" = zc_queue_unavailable ]; then pass queue_no_acd "no enqueue reply within 2 s -> message + hang up (zc_queue_unavailable), call ended after ${secs}s"
  else fail queue_no_acd "rc=$ra dest=$dest"; fi
}

check_queue_fallback() {
  acd_down
  local f="$WORK/stub5.jsonl"
  reg_ready 1002 25072 || { fail queue_fallback "registration failed"; return; }
  uas uas_answer.xml 25072 27020 fb_1002; local u=$!
  stub_wait fallback "$f" 1002
  uac "$A" 1000 8002 25062 26000 3000; local ra=$?
  wait $u; local ru=$?; kill $STUB 2>/dev/null
  info "ACD replies queue_full with fallback extension 1002: caller rc=$ra, 1002 answered rc=$ru"
  if [ $ra -eq 0 ] && [ $ru -eq 0 ]; then pass queue_fallback "enqueue refused with fallback {extension 1002} -> caller transferred to 1002"
  else fail queue_fallback "rc caller=$ra 1002=$ru"; fi
}

check_originate() {
  local seq0 out="$WORK/o.jsonl" r rx cid bad=()
  reg_ready 1001 25071 && reg_ready 1002 25072 || { fail originate "registration failed"; return; }
  uas uas_answer_bye.xml 25071 27010 or_1001 -d 4000; local u1=$!
  uas uas_answer.xml 25072 27020 or_1002; local u2=$!
  seq0=$(zc last-seq ZC_CALL)
  r=$(cmd "zc.$TA.call.cmd.originate" '{"from_extension":"1001","to_number":"1002","origin":{"connector":"crm-test","record_id":"R-42"},"ring_timeout_seconds":15}')
  cid=$(jq -r '.call_id // empty' <<<"$r")
  # external numbers need an outbound trunk (ADR 0014); globex has none, so this stays no_route
  rx=$(cmd "zc.$TG.call.cmd.originate" '{"from_extension":"1000","to_number":"+15551234567","origin":{"connector":"crm-test","record_id":"R-43"}}')
  wait $u1; local r1=$?; wait $u2; local r2=$?
  sleep 1.5
  events_since "$seq0" > "$out"
  local kinds; kinds=$(jq -r --arg c "$cid" 'select(.event.data.call_id == $c) | .event.type | sub("zc.call.";"")' "$out" | tr '\n' ' ')
  local st; st=$(jq -c --arg c "$cid" 'select(.event.type == "zc.call.ended" and .event.data.call_id == $c) | .event.data | {direction, origin, extensions}' "$out")
  local ab; ab=$(jq -r --arg c "$cid" 'select(.event.type == "zc.call.answered" and .event.data.call_id == $c) | .event.data.answered_by_extension' "$out")
  info "originate 1001 -> 1002: $r; events: $kinds; ended: $st; answered_by: $ab; 1001 rc=$r1 1002 rc=$r2"
  info "originate to external +15551234567 (globex, no trunk): $rx"
  [ -n "$cid" ] || bad+=("no call_id")
  # recording_ready comes too when the company's recording policy records the call (services/recordings)
  [ "$(sed 's/recording_ready //' <<<"$kinds")" = "started answered ended " ] || bad+=("events '$kinds'")
  jq -e '.direction == "outbound" and .origin.connector == "crm-test" and .origin.record_id == "R-42" and (.extensions | index("1001") and index("1002"))' <<<"$st" >/dev/null || bad+=("ended data wrong")
  [ "$ab" = 1001 ] || bad+=("answered_by $ab")
  [ $r1 -eq 0 ] && [ $r2 -eq 0 ] || bad+=("sipp 1001=$r1 1002=$r2")
  jq -e '.ok == false and .code == "no_route"' <<<"$rx" >/dev/null || bad+=("external not no_route")
  if [ ${#bad[@]} -eq 0 ]; then pass originate "call.cmd.originate rings 1001 first, then 1002; started/answered/ended with direction outbound and origin echoed; external number -> no_route"
  else fail originate "${bad[*]}"; fi
}

check_check_sync() {
  local r1 r2 ev1 ev2 bad=()
  reg_ready 1004 25074 || { fail check_sync "1004 could not register"; return; }
  # 1) idle phone: NOTIFY right away
  sudo timeout 30 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p 25074 -timeout 20s \
     -trace_msg -message_file "$WORK/cs1.msg" >/dev/null 2>&1 & local n1=$!
  sleep 0.5
  r1=$(cmd "zc.$TA.pbx.cmd.device_check_sync" '{"extension":"1004","sip_domain":"acme.local","event":"check-sync;reboot=false"}')
  wait $n1
  ev1=$(sudo grep -m1 -E '^Event:' "$WORK/cs1.msg" 2>/dev/null | tr -d '\r')
  # 2) phone in a call: deferred until the call ends
  uas uas_answer.xml 25074 27040 cs_call; local u=$!
  sleep 0.5
  uac "$A" 1000 1004 25062 26000 6000 & local a=$!
  sleep 2.5
  r2=$(cmd "zc.$TA.pbx.cmd.device_check_sync" '{"extension":"1004","sip_domain":"acme.local","event":"resync"}')
  wait $a; wait $u
  sudo timeout 40 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p 25074 -timeout 30s \
     -trace_msg -message_file "$WORK/cs2.msg" >/dev/null 2>&1; local rn2=$?
  ev2=$(sudo grep -m1 -E '^Event:' "$WORK/cs2.msg" 2>/dev/null | tr -d '\r')
  local rx; rx=$(cmd "zc.$TG.pbx.cmd.device_check_sync" '{"extension":"1004","sip_domain":"acme.local","event":"resync"}')
  info "idle: $r1 -> phone got '$ev1'; in call: $r2 -> after hang-up phone got '$ev2' (rc=$rn2); globex asking for acme: $rx"
  jq -e '.ok == true and .deferred == false' <<<"$r1" >/dev/null || bad+=("idle reply $r1")
  [ "$ev1" = "Event: check-sync;reboot=false" ] || bad+=("idle NOTIFY '$ev1'")
  jq -e '.ok == true and .deferred == true' <<<"$r2" >/dev/null || bad+=("in-call reply $r2")
  [ "$ev2" = "Event: resync" ] || bad+=("deferred NOTIFY '$ev2'")
  jq -e '.ok == false and .code == "tenant_mismatch"' <<<"$rx" >/dev/null || bad+=("cross-tenant not rejected")
  if [ ${#bad[@]} -eq 0 ]; then pass check_sync "device_check_sync: NOTIFY Event check-sync;reboot=false to the registered phone via the edge; deferred while in a call, sent after; other tenant rejected"
  else fail check_sync "${bad[*]}"; fi
}

# --- voicemail for the console's Phone page: pbx-control vm_list / vm_update ------------------
# Leaves a message for 1005 (unregistered, so voicemail answers), lists it, checks web-admin can
# read the recording on the shared zc_voicemail volume, marks it read then unread, refuses other
# tenants and bad ids, then deletes it.
check_voicemail_api() {
  local bad=() l0 l1 l2 l3 l4 id path n1 rr ru rx rb rd vm_xml="$WORK/uac_vm_api.xml"
  sed 's|<nop>|<pause milliseconds="11500"/>\n  <nop>|' "$SC/uac_auth.xml" > "$vm_xml"
  l0=$(cmd "zc.$TA.pbx.cmd.vm_list" '{"extension":"1005"}')
  jq -e '.ok == true' <<<"$l0" >/dev/null || { fail voicemail_api "vm_list before: $l0"; return; }
  sipp_ -sf "$vm_xml" -s 1005 -au 1000 -ap "$(pw $A 1000)" -key from_user 1000 -key domain "$A" \
     -key pcap "$PCAP" -d 12000 -m 1 -p 25066 -mp 29000; local rc=$?
  sleep 2
  l1=$(cmd "zc.$TA.pbx.cmd.vm_list" '{"extension":"1005"}')
  id=$(jq -r '.messages[0].id // empty' <<<"$l1"); path=$(jq -r '.messages[0].path // empty' <<<"$l1"); n1=$(jq -r .new <<<"$l1")
  info "sipp rc=$rc; total $(jq -r .total <<<"$l0") -> $(jq -r .total <<<"$l1"), newest $id from $(jq -r '.messages[0].caller_number' <<<"$l1"), $(jq -r '.messages[0].duration_seconds' <<<"$l1")s, path $path"
  [ "$(jq -r .total <<<"$l1")" -gt "$(jq -r .total <<<"$l0")" ] || bad+=("no new message listed")
  jq -e '.messages[0].read_at == null and .messages[0].caller_number == "1000" and .messages[0].duration_seconds > 0' <<<"$l1" >/dev/null || bad+=("newest message fields: $(jq -c '.messages[0]' <<<"$l1")")
  [[ "$path" =~ ^[A-Za-z0-9._-]+/$A/1005/msg_[A-Za-z0-9-]+\.(wav|mp3)$ ]] || bad+=("path '$path' is not <profile>/$A/1005/msg_*")
  "${DC[@]}" exec -T web-admin test -s "/voicemail/$path" </dev/null || bad+=("web-admin cannot read /voicemail/$path")
  rr=$(cmd "zc.$TA.pbx.cmd.vm_update" "{\"extension\":\"1005\",\"id\":\"$id\",\"action\":\"read\"}")
  l2=$(cmd "zc.$TA.pbx.cmd.vm_list" '{"extension":"1005"}')
  jq -e --arg id "$id" '.ok == true and .action == "read"' <<<"$rr" >/dev/null || bad+=("read: $rr")
  jq -e --arg id "$id" --argjson n "$n1" '(.messages[] | select(.id == $id) | .read_at) != null and .new == ($n - 1)' <<<"$l2" >/dev/null || bad+=("not read after read: $(jq -c '{new}' <<<"$l2")")
  ru=$(cmd "zc.$TA.pbx.cmd.vm_update" "{\"extension\":\"1005\",\"id\":\"$id\",\"action\":\"unread\"}")
  l3=$(cmd "zc.$TA.pbx.cmd.vm_list" '{"extension":"1005"}')
  jq -e --arg id "$id" --argjson n "$n1" '(.messages[] | select(.id == $id) | .read_at) == null and .new == $n' <<<"$l3" >/dev/null || bad+=("not unread after unread: $ru")
  rx=$(cmd "zc.$TG.pbx.cmd.vm_update" "{\"extension\":\"1005\",\"id\":\"$id\",\"action\":\"delete\"}")
  jq -e '.ok == false' <<<"$rx" >/dev/null || bad+=("globex could act on acme's message: $rx")
  rb=$(cmd "zc.$TA.pbx.cmd.vm_update" '{"extension":"1005","id":"../../etc/passwd","action":"delete"}')
  jq -e '.ok == false and .code == "invalid"' <<<"$rb" >/dev/null || bad+=("bad id not refused: $rb")
  rd=$(cmd "zc.$TA.pbx.cmd.vm_update" "{\"extension\":\"1005\",\"id\":\"$id\",\"action\":\"delete\"}")
  l4=$(cmd "zc.$TA.pbx.cmd.vm_list" '{"extension":"1005"}')
  jq -e '.ok == true' <<<"$rd" >/dev/null || bad+=("delete: $rd")
  jq -e --arg id "$id" '[.messages[] | select(.id == $id)] | length == 0' <<<"$l4" >/dev/null || bad+=("still listed after delete")
  info "read: $rr | unread: $ru | other tenant: $rx | bad id: $rb | delete: $rd"
  if [ ${#bad[@]} -eq 0 ]; then pass voicemail_api "vm_list shows the new message for 1005 (caller 1000, path in the box, readable by web-admin); vm_update read/unread change the new count; other tenant and bad id refused; delete removes it"
  else fail voicemail_api "${bad[*]}"; fi
}

# --- the real ACD (services/acd, ADR 0005) instead of the stub ---------------------------------
ACD=http://127.0.0.1:8093/api/v1/tenants
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
acd_api() {  # method path [json] -> body; sets ACD_STATUS
  local tok; tok=$("$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub service:zc-test -roles tenant_admin,supervisor -aud acd)
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
                   -H 'X-Requested-With: zenconnect' ${3:+-d "$3"} "$ACD/$TA$2")
  ACD_STATUS=$(tail -1 <<<"$out"); sed '$d' <<<"$out"
}

check_acd_real() {
  acd_up || { fail acd_real "ACD did not become ready on 127.0.0.1:8093"; return; }
  local seq0 out="$WORK/acd.jsonl" bad=() agent queue st
  [ -x "$DEVTOKEN" ] || { fail acd_real "dev token tool missing (run make up)"; return; }
  acd_api POST /agents '{"extension":"1001","display_name":"Alice (e2e)"}' >/dev/null
  agent=$(acd_api GET /agents | jq -r '.items[] | select(.extension == "1001") | .id')
  acd_api POST /queues "{\"name\":\"zc_e2e\",\"display_name\":\"E2E\",\"number\":\"8050\",\"wrap_up_seconds\":0,\"members\":[\"$agent\"]}" >/dev/null
  queue=$(acd_api GET /queues | jq -r '.items[] | select(.name == "zc_e2e") | .id')
  acd_api PATCH "/queues/$queue" "{\"members\":[\"$agent\"],\"wrap_up_seconds\":0}" >/dev/null
  st=$(acd_api PUT "/agents/$agent/state" '{"state":"available"}' | jq -r '.agent.state // .state')
  info "ACD agent 1001=$agent queue zc_e2e (8050)=$queue, agent state: $st"
  reg_ready 1001 25071 || { fail acd_real "1001 could not register"; return; }
  uas uas_answer.xml 25071 27010 acd_1001; local u=$!
  seq0=$(zc last-seq ZC_CALL)
  sleep 0.5
  uac "$A" 1000 8050 25062 26000 6000; local ra=$?
  wait $u; local ru=$?
  sleep 1.5
  events_since "$seq0" > "$out"
  local bridged ended after
  bridged=$(jq -c 'select(.event.type == "zc.call.bridged") | .event.data | {extension, contact_id, queue_id}' "$out" | tail -1)
  ended=$(jq -c 'select(.event.type == "zc.call.ended" and (.event.data.contact_id != null)) | .event.data | {contact_id, queue_id, extensions}' "$out" | tail -1)
  after=$(acd_api GET "/agents/$agent" | jq -r ".live.state // .state")
  acd_api PUT "/agents/$agent/state" '{"state":"logged_out"}' >/dev/null
  info "caller rc=$ra, agent 1001 answered rc=$ru; call.bridged $bridged; call.ended $ended; agent state after: $after"
  [ "$st" = available ] || bad+=("could not set agent available ($st)")
  [ $ra -eq 0 ] && [ $ru -eq 0 ] || bad+=("sipp caller=$ra agent=$ru")
  jq -e --arg q "$queue" '.extension == "1001" and (.contact_id | length) > 0 and .queue_id == $q' <<<"$bridged" >/dev/null || bad+=("no call.bridged from the ACD offer")
  jq -e '(.contact_id | length) > 0 and (.extensions | index("1001"))' <<<"$ended" >/dev/null || bad+=("call.ended without contact_id")
  case "$after" in available|wrap_up) ;; *) bad+=("agent state after call: $after");; esac
  if [ ${#bad[@]} -eq 0 ]; then
    pass acd_real "real ACD: 1000 dials queue 8050 -> enqueue -> ACD offers 1001 (call.cmd.bridge) -> bridged; call.bridged/ended carry the ACD contact; agent back to $after"
  else fail acd_real "${bad[*]}"; fi
}

# The optional services in compose (ivr-studio, device-provisioning, integrations, channels, reporting):
# healthy, reachable by name from web-admin (its console proxy), and refusing requests without a token.
check_services_more() {
  local bad=() s port code
  for s in ivr-studio:8092:ivr/flows device-provisioning:8094:devices integrations:8095:integrations/connections            channels:8100:conversations reporting:8104:reporting/catalog dialer:8105:campaigns acd:8093:queues; do
    local path=${s##*:}; s=${s%:*}; port=${s#*:}; s=${s%%:*}
    docker exec zenconnect-web-admin-1 wget -qO- -T 3 "http://$s:$port/healthz" >/dev/null 2>&1 || bad+=("$s not reachable from web-admin")
    code=$(docker exec zenconnect-web-admin-1 sh -c "wget -S -qO- -T 3 http://$s:$port/api/v1/tenants/$TA/$path 2>&1 | grep -m1 'HTTP/' | awk '{print \$2}'")
    [ "$code" = 401 ] || [ "$code" = 403 ] || bad+=("$s without a token answered ${code:-nothing}")
  done
  local mem; mem=$(docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' zenconnect-ivr-studio-1 zenconnect-device-provisioning-1 \
                 zenconnect-integrations-1 zenconnect-channels-1 zenconnect-reporting-1 | awk '{printf "%s %s; ", $1, $2}')
  info "memory: $mem"
  if [ ${#bad[@]} -eq 0 ]; then pass services_more "ivr-studio, device-provisioning, integrations, channels, reporting (+ acd, dialer) healthy on the compose network; API needs a token"
  else fail services_more "${bad[*]}"; fi
}

echo "ZenConnect Phase 1b tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
for c in "${CHECKS[@]}"; do
  if declare -F "check_$c" >/dev/null; then "check_$c"; else echo "unknown check '$c'" >&2; FAILED=1; fi
done
echo
echo "===== PHASE 1b SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
n_pass=$(printf '%s\n' "${SUMMARY[@]}" | grep -c '^PASS'); n_all=${#SUMMARY[@]}
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS ($n_pass/$n_all)" || echo "RESULT: FAILURES ($n_pass/$n_all passed)"
exit $FAILED
