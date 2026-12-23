#!/usr/bin/env bash
# An update must not drop calls (ADR 0045): replaces the services of a running system with zenctl
# rollout while calls are up and while a new call starts every second.
#   LOAD_TEST_ISOLATED=yes tests/rollout_test.sh              all checks (about 3 minutes)
#   LOAD_TEST_ISOLATED=yes tests/rollout_test.sh keep busy    only the named ones
# It restarts the phone system: ONLY for a test system without real users.
# Needs: the running compose stack, Go, SIPp, jq. Credentials are read, never printed.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
CREDS="$COMPOSE_DIR/secrets/sip-credentials.json"
A=acme.local
WORK=$(mktemp -d /tmp/zen_roll.XXXXXX); chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

[ "${LOAD_TEST_ISOLATED:-}" = yes ] || { echo "this test restarts the phone system: set LOAD_TEST_ISOLATED=yes on a test system" >&2; exit 2; }
[ -f "$CREDS" ] || { echo "missing $CREDS - run 'make provision'" >&2; exit 2; }
IP=$(sed -n 's/^SIP_IP=//p' "$COMPOSE_DIR/.env")
PW=$(jq -r --arg d "$A" '.[$d]["1000"].password' "$CREDS")
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
fs() { "${DC[@]}" exec -T freeswitch fs_cli -x "$1"; }

ALL=(plan keep busy refuse)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

(cd "$ROOT/deploy/appliance/zenctl" && go build -o "$WORK/zenctl" ./cmd/zenctl) || exit 2
rollout() { "$WORK/zenctl" rollout --stack "$COMPOSE_DIR" "$@" >"$WORK/report" 2>"$WORK/log"; }
report()  { sed -n '/^{/,$p' "$WORK/report" | jq -r "$1"; }

# call <name> <port> <ms> [number]: one call that must be answered, stay up and end normally.
# Writes "<result> <seconds to answer> <refusal>" to $WORK/<name>.call
call() {
  local out="$WORK/$1" rc
  timeout $((${TMO:-60} + 5)) "$ROOT/tests/tools/sipp-ordered" "$IP:5060" -nostdin -timeout ${TMO:-60}s -timeout_error \
    -sf "$ROOT/tests/sipp/uac_auth.xml" -s "${4:-9196}" -au 1000 -ap "$PW" -key from_user 1000 -key domain "$A" \
    -key pcap /usr/share/sip-tester/g711a.pcap -d "$3" -m 1 -p "$2" -mp $((2 * $2 - 20000)) \
    -trace_stat -stf "$out.csv" -fd 1 -trace_msg -message_file "$out.msg" >/dev/null 2>&1
  rc=$?
  { [ $rc = 0 ] && echo -n "ok " || echo -n "failed "
    awk -F';' 'NR==1{for(i=1;i<=NF;i++)if($i=="ResponseTime1(C)")r=i} END{split($r,t,":"); printf "%.1f ", t[1]*3600+t[2]*60+t[3]+t[4]/1e6}' "$out.csv"
    grep -oE '^SIP/2.0 [3-6][0-9][0-9] .*' "$out.msg" | grep -v ' 407 ' | head -1 | tr -d '\r' || true
    echo; } >"$out.call"
}
# stream <name> <count>: a short call every second
stream() { local i; for ((i = 0; i < $2; i++)); do call "$1$i" $((25200 + 4 * i)) 300 & sleep 1; done; wait; }
ids() { docker inspect --format '{{.Id}}' "$("${DC[@]}" ps -q freeswitch)" "$("${DC[@]}" ps -q kamailio)" "$("${DC[@]}" ps -q rtpengine)"; }

t_plan() {
  # Nothing changed: nothing to do.
  rollout --dry-run || { fail plan "rollout --dry-run: $(tail -1 "$WORK/log")"; return; }
  if [ "$(report '(.untouched // []) | length')" = 0 ]; then pass plan "nothing changed, nothing to replace"
  else fail plan "says these changed: $(report '.untouched | join(" ")')"; fi
}

t_keep() {
  local held bad n slow
  call long 25100 15000 & local long=$!
  stream s 45 & local st=$!
  sleep 2
  rollout --max-wait 60s --recreate web-admin reporting pbx-control media-gateway freeswitch rtpengine kamailio; local rc=$?
  wait $long $st
  sed 's/^/     /' "$WORK/log" | grep rollout:
  [ $rc = 0 ] || { fail keep "rollout ended with $rc: $(tail -1 "$WORK/log")"; return; }
  if [ "$(cut -d' ' -f1 "$WORK/long.call")" = ok ] && [ "$(report .calls_cut)" = 0 ]; then
    pass keep "the call that was up went on to its end; waited $(report .waited_s) s for it"
  else fail keep "the call that was up was cut: $(cat "$WORK/long.call")"; fi
  n=$(cat "$WORK"/s*.call | wc -l); bad=$(cat "$WORK"/s*.call | grep -vc '^ok')
  slow=$(cat "$WORK"/s*.call | awk '$1=="ok" && $2>m{m=$2} END{print m+0}')
  held=$(cat "$WORK"/s*.call | awk '$1=="ok" && $2>1{n++} END{print n+0}')
  info "$held of $n new calls waited for the restart, the longest $slow s"
  if [ "$bad" = 0 ] && [ "$held" -gt 0 ]; then pass keep "all $n calls that started during the update were answered"
  else fail keep "$bad of $n new calls failed: $(cat "$WORK"/s*.call | grep -v '^ok' | sort | uniq -c | head -3 | tr '\n' ';')"; fi
}

t_busy() {
  local before; before=$(ids)
  call long 25100 12000 & local long=$!
  sleep 2
  rollout --max-wait 4s --recreate freeswitch kamailio rtpengine; local rc=$?
  wait $long
  if [ $rc = 4 ] && [ "$(ids)" = "$before" ] && grep -q ^ok "$WORK/long.call"; then
    pass busy "calls that do not end are left alone: exit 4, nothing replaced"
  else fail busy "exit $rc, call $(cat "$WORK/long.call"), $(tail -1 "$WORK/log")"; fi
}

t_refuse() {
  call long 25100 12000 & local long=$!
  sleep 1
  (rollout --max-wait 60s --refuse-after 2s --recreate media-gateway; echo $? >"$WORK/rc") & local ro=$!
  sleep 7
  call new 25110 300
  TMO=8 call sos 25120 300 112
  wait $long $ro
  if grep -q '503 Update in progress' "$WORK/new.call"; then pass refuse "new calls are told to try again later"
  else fail refuse "new call during the wait: $(cat "$WORK/new.call")"; fi
  # Without a trunk for emergency calls the test company hears an announcement: still an answer from the phone system.
  if ! grep -q 'Update in progress' "$WORK/sos.call" && grep -qE '^SIP/2.0 (18[03]|200)' "$WORK/sos.msg"; then
    pass refuse "emergency numbers still get through"
  else fail refuse "an emergency call was refused: $(cat "$WORK/sos.call")"; fi
  call after 25130 300
  if [ "$(cat "$WORK/rc")" = 0 ] && grep -q ^ok "$WORK/long.call" && grep -q ^ok "$WORK/after.call"; then
    pass refuse "the call that was up ended normally, and calls work again right after"
  else fail refuse "exit $(cat "$WORK/rc"), call $(cat "$WORK/long.call"), after $(cat "$WORK/after.call")"; fi
}

for c in "${CHECKS[@]}"; do
  [ "$(fs 'show channels count' | grep -oE '[0-9]+ total')" = "0 total" ] || sleep 3
  rm -f "$WORK"/*.call; "t_$c"
done
echo; printf '%s\n' "${SUMMARY[@]}"; exit $FAILED
