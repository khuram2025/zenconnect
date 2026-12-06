#!/usr/bin/env bash
# ZenConnect Phase 1h: who answered, for phones whose registered contact user is not their extension.
#   tests/phase1h_test.sh              all checks
#   tests/phase1h_test.sh contact_user selected checks
# Browser phones (SIP over WSS) register a random contact user (e.g. sip:e55tdjn6@x.invalid), so the
# leg FreeSWITCH rings carries that user as its destination number, not the extension. pbx-control
# must still report the extension as answered_by_extension (call.answered) and among the call's
# extensions (call.ended), which reporting's rpt_calls and the Phone page's call history rely on.
# SIPp registers 1000 with such a contact user over UDP (the condition is the contact, not the transport);
# 1003 calls it. Needs the dev stack up and 1000/1003 registerable.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
SC="$ROOT/tests/sipp"
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
PCAP=/usr/share/sip-tester/g711a.pcap
WORK=$(mktemp -d /tmp/zen_p1h.XXXXXX); chmod 755 "$WORK"
set -a; . "$COMPOSE_DIR/.env"; set +a
IP=$SIP_IP; A=acme.local
CALLEE=1000; CALLER=1003; PORT=25091
trap 'fs "sofia profile internal flush_inbound_reg $CALLEE@$A" >/dev/null 2>&1; [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || sudo rm -rf "$WORK"' EXIT

ALL=(contact_user classic_contact)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$TOOLS/zc_nats.py" "$@"; }
pw() { jq -r --arg d "$1" --arg e "$2" '.[$d][$e].password' "$CREDS"; }
fs() { "${DC[@]}" exec -T freeswitch fs_cli -x "$1" </dev/null; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
sipp_() { sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -timeout 40s -timeout_error "$@" >/dev/null 2>&1; }

# 1000 registers with contact user $1 (its own extension for the classic case), answers one call, and
# 1003 calls it for a few seconds. Leaves the call's events in $WORK/<name>.events.
answer_as() {  # contact_user name
  sed "s|<sip:\[service\]@\[local_ip\]|<sip:$1@[local_ip]|" "$SC/register.xml" > "$WORK/register_$2.xml"
  fs "sofia profile internal flush_inbound_reg $CALLEE@$A" >/dev/null
  sipp_ -sf "$WORK/register_$2.xml" -s $CALLEE -au $CALLEE -ap "$(pw $A $CALLEE)" -key domain $A -m 1 -p $PORT -recv_timeout 5000 \
    || { info "register failed"; return 1; }
  sudo timeout 15 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_notify.xml" -m 1 -p $PORT -timeout 6s >/dev/null 2>&1
  local seq0; seq0=$(zc last-seq ZC_CALL)
  sudo timeout 60 "$TOOLS/sipp-ordered" "$IP:5060" -nostdin -sf "$SC/uas_answer.xml" -m 1 -p $PORT -mp $((PORT + 1000)) -rtp_echo -aa \
    -key domain $A -timeout 40s -trace_msg -message_file "$WORK/$2_uas.msg" >/dev/null 2>&1 &
  local uas=$!
  sleep 0.5
  sipp_ -sf "$SC/uac_auth.xml" -s $CALLEE -au $CALLER -ap "$(pw $A $CALLER)" -key from_user $CALLER -key domain $A \
    -key pcap "$PCAP" -d 3000 -m 1 -p 25071 -mp 26071
  local rc=$?
  wait $uas
  sleep 1
  zc collect ZC_CALL "$seq0" > "$WORK/$2.events"
  info "call rc=$rc; INVITE to 1000 arrived as: $(sudo awk '$1 == "INVITE" {print $2; exit}' "$WORK/$2_uas.msg")"
  return $rc
}
check_events() {  # name -> 0 when call.answered says 1000 answered and call.ended lists 1000
  local an en
  an=$(jq -c --arg c $CALLER 'select(.event.type == "zc.call.answered" and .event.data.caller_id_number == $c) | .event.data | {call_id, answered_by_extension}' "$WORK/$1.events" | tail -1)
  en=$(jq -c --arg c $CALLER 'select(.event.type == "zc.call.ended" and .event.data.caller_id_number == $c) | .event.data | {extensions, hangup_cause}' "$WORK/$1.events" | tail -1)
  info "answered: $an"; info "ended: $en"
  jq -e '.answered_by_extension == "1000"' <<<"$an" >/dev/null && jq -e '.extensions | index("1000")' <<<"$en" >/dev/null || return 1
  # reporting's rpt_calls (what the Phone page's history reads)
  local id r i; id=$(jq -r .call_id <<<"$an")
  for i in $(seq 1 10); do
    r=$(admin_sql "SELECT coalesce(answered_by_extension, '-') || ' ' || array_to_string(extensions, ',') FROM rpt_calls WHERE call_id = '$id'")
    [ "${r%% *}" = 1000 ] && break; sleep 0.5
  done
  info "rpt_calls: ${r:-none}"
  [ "${r%% *}" = 1000 ]
}

check_contact_user() {
  local cu="wss$(tr -dc 'a-z0-9' </dev/urandom | head -c 6)"
  if answer_as "$cu" contact_user && sudo grep -aq "^INVITE sip:$cu@" "$WORK/contact_user_uas.msg" && check_events contact_user; then
    pass contact_user "a phone registered as contact user $cu (like a browser phone) answers: answered_by_extension 1000, in the call's extensions"
  else
    fail contact_user "contact user $cu: answered_by_extension / extensions not 1000"
  fi
}
check_classic_contact() {
  if answer_as $CALLEE classic_contact && check_events classic_contact; then
    pass classic_contact "a phone registered with its extension as contact user: answered_by_extension 1000 as before"
  else
    fail classic_contact "classic contact: answered_by_extension / extensions not 1000"
  fi
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo "== Phase 1h summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
