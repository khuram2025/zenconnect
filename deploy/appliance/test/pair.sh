#!/usr/bin/env bash
# A pair of servers and a witness on one machine, cut off from everything else: three network
# namespaces with a switch between them and a Docker daemon of its own on each server, both
# running the real stack. Then one of them loses its power (ADR 0046).
#
#   sudo PAIR_TEST_ISOLATED=yes deploy/appliance/test/pair.sh                  everything
#   sudo PAIR_TEST_ISOLATED=yes deploy/appliance/test/pair.sh up form power    only these steps
#   sudo deploy/appliance/test/pair.sh down                                    remove it all
#
# Steps: up form phone power rejoin switchover spool unreadable isolate agent stale down
# The stack's images must be on this machine and `make provision` must have run in deploy/compose, whose
# settings and test accounts it copies (the database starts empty and is filled by the same scripts).
# Needs 8 GB of free memory, root, Docker, Go, jq, SIPp. Stop the ordinary stack first: both together
# are too much for a small machine.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
L=/var/tmp/zenconnect-pair-test
NET=10.77.0
VIP=$NET.10
BR=br-zcpair
STEPS=("$@"); [ ${#STEPS[@]} -eq 0 ] && STEPS=(up form phone power rejoin switchover spool unreadable isolate agent stale down)
[ "${PAIR_TEST_ISOLATED:-}" = yes ] || [ "${STEPS[*]}" = down ] || { echo "set PAIR_TEST_ISOLATED=yes: this starts two phone systems on this machine" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "needs root" >&2; exit 2; }

declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }

addr() { case $1 in a) echo $NET.11 ;; b) echo $NET.12 ;; w) echo $NET.13 ;; esac; }
on()   { local n=$1; shift; DOCKER_HOST=unix:///run/zcpair-$n.sock nsenter "--net=/run/netns/zcpair-$n" "$@"; }
zc()   { local n=$1; shift; on "$n" "$L/zenctl" --root "$L/$n/zc" "$@"; }
dk()   { local n=$1; shift; docker -H "unix:///run/zcpair-$n.sock" "$@"; }
sql()  { dk "$1" exec zenconnect-postgres-1 psql -U zen_admin -d zenconnect -qAtc "$2"; }
stf()  { echo "$L/$1/deploy/backups/status/ha.json"; }
st()   { jq -r "$2" "$(stf "$1")" 2>/dev/null; }
within() { # seconds, then the words of a test
  local end=$((SECONDS + $1)); shift
  while [ $SECONDS -lt $end ]; do "$@" && return 0; sleep .5; done; return 1
}
role()  { [ "$(st "$1" .role)" = "$2" ] && [ $(($(date +%s) - $(stat -c %Y "$(stf "$1")"))) -lt 4 ]; }
ready() { role "$1" standby && [ "$(st "$1" .ready)" = true ]; }
idle()  { [ "$(dk "$1" ps -q | wc -l)" = 0 ]; }
other() { if [ "$1" = a ]; then echo b; else echo a; fi; }
active() { local n; for n in a b; do role $n active && echo $n && return; done; }

start_docker() {
  mkdir -p "$L/$1/docker"
  setsid nsenter "--net=/run/netns/zcpair-$1" dockerd --data-root "$L/$1/docker" --exec-root "/run/zcpair-$1" \
    --pidfile "/run/zcpair-$1.pid" -H "unix:///run/zcpair-$1.sock" >>"$L/$1/dockerd.log" 2>&1 </dev/null &
  within 30 dk "$1" info >/dev/null 2>&1 || { echo "Docker of server $1 does not start: see $L/$1/dockerd.log"; exit 1; }
}
service() { # node, agent|guard|witness
  DOCKER_HOST=unix:///run/zcpair-$1.sock setsid nsenter "--net=/run/netns/zcpair-$1" "$L/zenctl" --root "$L/$1/zc" ha "$2" \
    >>"$L/$1/$2.log" 2>&1 </dev/null &
  echo $! >"$L/$1/$2.pid"
}
signal() { kill "-$3" "$(cat "$L/$1/$2.pid")" 2>/dev/null; } # node, service, signal
power_off() { # nothing on this server gets to say goodbye
  local p pids
  ip link set "zcp-$1" down
  signal "$1" agent KILL; signal "$1" guard KILL
  pids=$(dk "$1" ps -q 2>/dev/null | xargs -r docker -H "unix:///run/zcpair-$1.sock" inspect --format '{{.State.Pid}}')
  for p in $pids; do kill -KILL "$p" 2>/dev/null; done
  pkill -KILL -f "/run/zcpair-$1" 2>/dev/null; true
}
unmount() { # everything mounted below a directory
  local m; for m in $(awk -v d="$1" 'index($2,d)==1{print $2}' /proc/mounts | sort -r); do umount -l "$m"; done
}
power_on() {
  ip netns exec "zcpair-$1" ip addr del $VIP/24 dev eth0 2>/dev/null # added addresses do not survive a restart
  unmount "/run/zcpair-$1/"
  rm -rf -- "/run/zcpair-${1:?}" "/run/zcpair-${1:?}.pid" "/run/zcpair-${1:?}.sock"
  ip link set "zcp-$1" up
  start_docker "$1"; service "$1" agent; service "$1" guard
}
cleanup() {
  local n
  for n in a b; do [ -d "$L/$n" ] && power_off $n; done >/dev/null 2>&1
  [ -f "$L/w/witness.pid" ] && signal w witness KILL
  sleep 1
  for n in a b; do
    unmount "/run/zcpair-$n/"; unmount "$L/$n/"
    rm -rf -- "/run/zcpair-${n:?}" "/run/zcpair-${n:?}.pid" "/run/zcpair-${n:?}.sock"
  done
  signal w witness KILL 2>/dev/null
  # a link outlives its namespace while anything in it still runs
  for n in a b w; do ip link del zcp-$n; ip netns del zcpair-$n; done 2>/dev/null
  ip link del $BR 2>/dev/null
  while iptables -D FORWARD -i $BR -o $BR -j ACCEPT 2>/dev/null; do :; done
  rm -rf -- /var/tmp/zenconnect-pair-test
}

# --- calls, from this machine to the floating address
pw() { jq -r --arg e "$1" '.["acme.local"][$e].password' "$REPO/deploy/compose/secrets/sip-credentials.json"; }
call() { # port, ms, number, seconds to wait -> exit code
  timeout $(($4 + 5)) "$REPO/tests/tools/sipp-ordered" $VIP:5060 -nostdin -timeout "$4s" -timeout_error -i $NET.1 \
    -sf "$REPO/tests/sipp/uac_auth.xml" -s "$3" -au 1000 -ap "$PW1000" -key from_user 1000 -key domain acme.local \
    -key pcap /usr/share/sip-tester/g711a.pcap -d "$2" -m 1 -p "$1" -mp $((2 * $1 - 20000)) >/dev/null 2>&1
}
calls_start() { # a call every second, each tried for 5 seconds, until calls_stop
  rm -f /var/tmp/zenconnect-pair-test/calls /var/tmp/zenconnect-pair-test/stop
  (i=0; while [ ! -e "$L/stop" ]; do
    (t=$(date +%s.%N); call $((25200 + 4 * (i % 200))) 300 9196 5; echo "$t $?" >>"$L/calls") & i=$((i + 1)); sleep 1
  done; wait) & CALLS=$!
}
calls_stop() { touch "$L/stop"; wait "$CALLS"; sort -n "$L/calls" >"$L/calls.sorted"; }
outage() { # seconds from $1 to the last call that failed after it: from the next second on, calls work
  awk -v cut="$1" '$1>=cut-1{n++; if ($2) bad=$1; else ok=$1} END{if (!n || bad>ok) print "never"; else if (!bad) print 0; else printf "%.0f", bad+1-cut}' "$L/calls.sorted"
}

s_up() {
  cleanup; mkdir -p "$L"
  (cd "$REPO/deploy/appliance/zenctl" && CGO_ENABLED=0 go build -o "$L/zenctl" ./cmd/zenctl) || exit 1
  ip link add $BR type bridge; ip addr add $NET.1/24 dev $BR; ip link set $BR up
  iptables -I FORWARD -i $BR -o $BR -j ACCEPT
  local n; for n in a b w; do
    mkdir -p "$L/$n"
    ip netns add zcpair-$n
    ip link add zcp-$n type veth peer name eth0 netns zcpair-$n
    ip link set zcp-$n master $BR up
    ip netns exec zcpair-$n sh -c "ip link set lo up; ip addr add $(addr $n)/24 dev eth0; ip link set eth0 up; ip route add default via $NET.1"
  done
  start_docker a; start_docker b
  # Server a gets the stack. Server b stays empty: the pair has to fill it.
  mkdir -p "$L/a/deploy" "$L/b/deploy"
  cp -a "$REPO/deploy/compose" "$L/a/deploy/compose"
  sed -i "s/^SIP_IP=.*/SIP_IP=$VIP/" "$L/a/deploy/compose/.env"
  (cd "$REPO/deploy/compose" && docker compose config --images | sort -u | xargs docker save) | dk a load -q >/dev/null || exit 1
  ip netns exec zcpair-a ip addr add $VIP/24 dev eth0
  local at=stores # what a failure stopped at; the output stays in the file
  cd "$L/a/deploy/compose" || exit 1
  { on a docker compose up -d --wait postgres nats valkey && at=migrations && on a bash migrate.sh && at=provisioning && on a python3 provision.py; } \
    >"$L/a/setup.log" 2>&1 || { cd "$OLDPWD" || exit 1; fail up "setting up server a: stopped_at=$at"; return; }
  cd "$OLDPWD" || exit 1
  ip netns exec zcpair-a ip addr del $VIP/24 dev eth0
  pass up "two servers and a witness, server b empty"
}

s_form() {
  zc a ha init --name a --address $NET.11 --peer b=$NET.12 --witness w=$NET.13 --floating $VIP/24 --interface eth0 \
    --stack "$L/a/deploy/compose" >/dev/null || { fail form "ha init"; return; }
  if ! zc w ha join "$L/a/zc/ha/join-w.json" >/dev/null || ! zc b ha join "$L/a/zc/ha/join-b.json" >/dev/null; then fail form "ha join"; return; fi
  sed -i "s#$L/a/#$L/b/#" "$L/b/zc/ha/config.json" # on two real machines the directory is the same
  service w witness; service a agent; service a guard
  if within 90 role a active; then pass form "server a works ($(st a .last_takeover.seconds) s from cold)"
  else fail form "server a does not start: role=$(st a .role) ready=$(st a .ready) containers=$(dk a ps -q | wc -l)"; return; fi
  local t=$SECONDS; service b agent; service b guard
  if within 200 ready b; then pass form "an empty server b became a ready standby in $((SECONDS - t)) s: software, settings, files, database"
  else fail form "server b is not ready: $(zc a ha status)"; fi
  if call 25100 300 9196 5; then pass form "calls work at the floating address"; else fail form "call to the floating address"; fi
}

rec() { echo "$L/$1/docker/volumes/zc_recordings/_data/pair-test"; }
s_phone() { # a phone registers once and is never heard of again; and there is a recording
  local n; n=$(active)
  "$REPO/tests/tools/sipp-ordered" $VIP:5060 -nostdin -timeout 10s -sf "$REPO/tests/sipp/register.xml" -s 1001 -au 1001 -ap "$(pw 1001)" \
    -key domain acme.local -m 1 -i $NET.1 -p 25090 >/dev/null 2>&1 || { fail phone "registering"; return; }
  mkdir -p "$(rec "$n")"; echo "made on $n" >"$(rec "$n")/before.txt"
  sleep 15; pass phone "a phone is registered at server $n"
}
rings() { # somebody calls the phone of s_phone
  timeout 25 "$REPO/tests/tools/sipp-ordered" -nostdin -sf "$REPO/tests/sipp/uas_answer.xml" -m 1 -i $NET.1 -p 25090 -timeout 20s >/dev/null 2>&1 &
  local p=$! rc; sleep .5; call 25110 500 1001 10; rc=$?; kill $p 2>/dev/null; wait $p 2>/dev/null; return $rc
}

s_power() {
  local n o cut out; n=$(active); o=$(other "$n"); within 60 ready "$o" || { fail power "no standby is ready"; return; }
  mkdir -p "$(rec "$n")"
  while echo "a call goes on" >>"$(rec "$n")/long.txt"; do sleep .2; done & LONG=$!
  within 40 test -s "$(rec "$o")/long.txt" || fail power "a recording is not copied while it is written"
  calls_start; sleep 4
  echo "made in the last moment" >"$(rec "$n")/last.txt"
  cut=$(date +%s.%N); power_off "$n" >/dev/null 2>&1; kill "$LONG"; wait "$LONG" 2>/dev/null
  within 90 role "$o" active; sleep 6; calls_stop
  out=$(outage "$cut")
  if [ "$out" != never ] && [ "$out" -le 60 ]; then pass power "server $n lost its power: after $out s every new call worked again, on server $o"
  else fail power "calls after the power cut: $out"; fi
  if [ -f "$(rec "$o")/before.txt" ]; then
    if rings; then pass power "a phone that registered at $n is reached through $o without registering again"; else fail power "calling the phone that registered before"; fi
    pass power "earlier recordings are there"
  else fail power "earlier recordings are missing"; fi
}

s_rejoin() {
  local n o t=$SECONDS whole part; o=$(active); n=$(other "$o")
  whole=$(sha256sum <"$(rec "$n")/long.txt"); part=$(stat -c %s "$(rec "$o")/long.txt")
  [ "$part" -gt 0 ] && [ "$part" -lt "$(stat -c %s "$(rec "$n")/long.txt")" ] || fail rejoin "server $o has no part of the long recording: nothing tested"
  power_on "$n"
  if within 150 ready "$n" && role "$o" active; then pass rejoin "server $n came back as the standby by itself in $((SECONDS - t)) s"
  else fail rejoin "$(zc "$o" ha status)"; return; fi
  if [ -f "$(rec "$o")/last.txt" ] && [ -f "$(rec "$n")/last.txt" ]; then pass rejoin "a recording from its last moment, not copied before the cut, is on both now"
  else fail rejoin "the last recording is lost"; fi
  if [ "$(sha256sum <"$(rec "$o")/long.txt")" = "$whole" ] && [ "$(sha256sum <"$(rec "$n")/long.txt")" = "$whole" ]; then
    pass rejoin "a recording that went on until the cut, copied in part before, is whole on both"
  else fail rejoin "the end of a recording is lost"; fi
}

s_switchover() {
  local n o cut; n=$(active); o=$(other "$n"); within 60 ready "$o"
  sql "$n" "CREATE TABLE IF NOT EXISTS pair_test (x int); INSERT INTO pair_test VALUES (1)" >/dev/null
  calls_start; sleep 3; cut=$(date +%s.%N)
  zc "$o" ha switchover || { calls_stop; fail switchover "$(zc "$o" ha status)"; return; }
  sleep 6; calls_stop
  pass switchover "handed over from $n to $o: new calls failed for $(outage "$cut") s"
  if [ "$(sql "$o" 'SELECT count(*) FROM pair_test')" -ge 1 ]; then pass switchover "the last change is in the database"; else fail switchover "the last change is lost"; fi
  if within 90 ready "$n"; then pass switchover "server $n is the standby now"; else fail switchover "server $n is no standby: $(st "$n" '.problems | join("; ")')"; fi
}

has_vip() { ip netns exec "zcpair-$1" ip -br addr | grep -q "$VIP/"; }
takes_over() { # wait until $1 is at work; false if both servers had the address at any time
  local i both=0
  for i in $(seq 1 120); do has_vip a && has_vip b && both=1; role "$1" active && [ $both = 0 ] && return 0; sleep .5; done
  return 1
}
s_spool() { # call records PostgreSQL refused: before the last copy, and in the last moment
  local n o id; n=$(active); o=$(other "$n"); within 60 ready "$o" || { fail spool "no standby is ready"; return; }
  spool() { echo "$L/$1/docker/volumes/zc_cdr_spool/_data"; }
  refused() { # a call whose record the database does not take
    local was; was=$(stat -c %s "$(spool "$n")/cdr-spool.sql" 2>/dev/null || echo 0)
    sql "$n" "REVOKE INSERT ON cdrs FROM zen_cdr"; call "$1" 300 9196 5; sleep 2; sql "$n" "GRANT INSERT ON cdrs TO zen_cdr"
    [ "$(stat -c %s "$(spool "$n")/cdr-spool.sql" 2>/dev/null || echo 0)" -gt "$was" ]
  }
  value() { python3 -c 'import re,sys
m = re.search(r"\((.*?)\) VALUES \((.*)\);", sys.stdin.read(), re.S)
print(dict(zip(m[1].split(","), m[2].split(",")))[sys.argv[1]].strip("\x27"))' "$1"; }
  uuids() { tr -d '\0' <"$(spool "$n")/cdr-spool.sql" | grep -aoE "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}" | sort -u; }
  known() { # how many of the calls in $1 have their row
    sql "$o" "SELECT count(DISTINCT call_uuid) FROM cdrs WHERE call_uuid::text IN ('$(echo $1 | sed "s/ /','/g")')"; }
  dk "$n" stop zenconnect-cdr-recovery-1 >/dev/null # it would load them within a minute
  refused 25120 || { fail spool "the first record was not refused"; return; }
  local first last; first=$(uuids)
  sleep 25; [ -s "$(spool "$o")/cdr-spool.sql" ] && pass spool "server $o has a copy of the refused records"
  # The last moment: the same record as another call, written to the file as FreeSWITCH does, and the power is gone
  # before the next copy.
  last=$(cat /proc/sys/kernel/random/uuid)
  id=$(tr -d '\0' <"$(spool "$n")/cdr-spool.sql" | tail -n 1 | value call_uuid)
  tr -d '\0' <"$(spool "$n")/cdr-spool.sql" | tail -n 1 | sed "s/$id/$last/g" >"$L/row"
  cat "$L/row" >>"$(spool "$n")/cdr-spool.sql"
  power_off "$n" >/dev/null 2>&1; within 90 role "$o" active || { fail spool "$o did not take over"; return; }
  first=$(echo $first)
  all_first() { [ "$(known "$first")" -ge 1 ]; }; one_last() { [ "$(known "$last")" -ge 1 ]; }
  if within 150 all_first; then pass spool "a record refused earlier is loaded on $o after the takeover"; else fail spool "the earlier record is missing"; fi
  if one_last; then fail spool "the last record was copied before the cut: nothing tested"; return; fi
  # Meanwhile the other server refuses a call of its own: a file of the same name, size and time with another call in it.
  local other; other=$(cat /proc/sys/kernel/random/uuid)
  dk "$o" stop zenconnect-cdr-recovery-1 >/dev/null
  sed "s/$last/$other/g" "$(spool "$n")/cdr-spool.sql" >"$L/row"; cat "$L/row" >"$(spool "$o")/cdr-spool.sql"
  touch -r "$(spool "$n")/cdr-spool.sql" "$(spool "$o")/cdr-spool.sql"
  [ "$(stat -c '%s %Y' "$(spool "$n")/cdr-spool.sql")" = "$(stat -c '%s %Y' "$(spool "$o")/cdr-spool.sql")" ] ||
    { fail spool "the two files differ in size or time: nothing tested"; return; }
  power_on "$n"; within 150 ready "$n" || { fail spool "$n did not come back"; return; }
  dk "$o" start zenconnect-cdr-recovery-1 >/dev/null
  if within 150 one_last; then pass spool "a record refused in the last moment came over when $n returned"; else fail spool "the last record is lost"; fi
  one_other() { [ "$(known "$other")" -ge 1 ]; }
  if within 90 one_other; then pass spool "so did the record in the file of the same name, size and time on $o"; else fail spool "the record on $o is lost"; fi
  local twice; twice=$(sql "$o" "SELECT count(*) FROM (SELECT call_uuid FROM cdrs GROUP BY 1 HAVING count(*)>1) d")
  if [ "$twice" = 0 ]; then pass spool "no record is there twice"; else fail spool "$twice calls have two rows"; fi
  if within 90 cleared; then pass spool "the file that came over is cleared away"; else fail spool "left: $(ls "$(spool "$o")")"; fi
}
cleared() { ! ls "$L/$(active)"/docker/volumes/zc_cdr_spool/_data/cdr-spool.sql.* >/dev/null 2>&1; }

s_unreadable() { # the server at work cannot read one recording: every read fails, as on a damaged disk
  local n o t; n=$(active); o=$(other "$n"); within 60 ready "$o" || { fail unreadable "no standby is ready"; return; }
  mkdir -p "$(rec "$n")"; echo "the only one" >"$(rec "$n")/bad.txt"
  setsid sleep 3600 & BAD=$!; mount --bind "/proc/$BAD/mem" "$(rec "$n")/bad.txt" || { fail unreadable "cannot make a file unreadable: nothing tested"; return; }
  cat "$(rec "$n")/bad.txt" >/dev/null 2>&1 && { fail unreadable "it can be read: nothing tested"; return; }
  sleep 1; echo "later" >"$(rec "$n")/late.txt"
  missing() { [ "$(st "$1" '.missing_files // 0')" = "$2" ]; }
  if within 60 test -f "$(rec "$o")/late.txt"; then pass unreadable "later files are copied"; else fail unreadable "later files are not copied"; fi
  if within 90 missing "$o" 1 && within 60 ready "$o" && [ ! -e "$(rec "$o")/bad.txt" ]; then pass unreadable "standby $o is ready, and says that one file is missing"
  else fail unreadable "standby $o: ready=$(st "$o" .ready) missing=$(st "$o" .missing_files)"; fi
  if zc "$o" ha missing 2>/dev/null | grep -q "^$n .*pair-test/bad.txt"; then pass unreadable "the list names it, and server $n, which has it"; else fail unreadable "the list does not name it"; fi
  zc "$o" ha switchover >/dev/null 2>&1; within 60 role "$o" active || { fail unreadable "the switchover was refused"; return; }
  pass unreadable "the switchover works without it"
  if within 150 ready "$n" && missing "$n" 1; then pass unreadable "server $n is the standby, and has it on its list"; else fail unreadable "server $n: ready=$(st "$n" .ready) missing=$(st "$n" .missing_files)"; fi
  umount "$(rec "$n")/bad.txt"; kill "$BAD"
  if [ "$(cat "$(rec "$n")/bad.txt" 2>/dev/null)" = "the only one" ]; then pass unreadable "the only original is still there"; else fail unreadable "the only original is gone"; fi
  t=$(cat "$(rec "$o")/bad.txt" 2>/dev/null); [ -z "$t" ] || fail unreadable "server $o has something under its name"
  signal "$n" agent KILL; sleep 1; service "$n" agent # its first copy is a full one; otherwise wait ten minutes
  sent() { [ "$(cat "$(rec "$o")/bad.txt" 2>/dev/null)" = "the only one" ]; }
  if within 90 sent && within 60 missing "$n" 0; then pass unreadable "when it can be read again, server $o gets it and the list is empty"; else fail unreadable "it was not sent: missing=$(st "$n" .missing_files)"; fi
}

s_isolate() { # the server at work is well, but its network cable is out
  local n o; n=$(active); o=$(other "$n"); within 60 ready "$o"
  ip link set "zcp-$n" down
  if takes_over "$o"; then pass isolate "server $n without a network gave up its work before $o began: never both"
  else fail isolate "$(zc "$o" ha status)"; fi
  if within 20 idle "$n"; then pass isolate "and stopped its services"; else fail isolate "server $n still runs services"; fi
  ip link set "zcp-$n" up
  if within 120 ready "$n"; then pass isolate "back on the network it became the standby"; else fail isolate "$(st "$n" '.problems | join("; ")')"; fi
}

s_agent() {
  local n o up; n=$(active); o=$(other "$n"); within 60 ready "$o"
  up=$(dk "$n" inspect --format '{{.State.StartedAt}}' zenconnect-freeswitch-1)
  signal "$n" agent KILL; sleep 2; service "$n" agent; sleep 6
  if role "$n" active && [ "$(dk "$n" inspect --format '{{.State.StartedAt}}' zenconnect-freeswitch-1)" = "$up" ]; then
    pass agent "the agent crashed and came back: the phone system did not notice"; else fail agent "after the agent's restart: $(zc "$n" ha status)"; fi
  signal "$n" agent STOP # hangs
  if takes_over "$o"; then pass agent "the agent hangs: the guard stopped the work and $o took over, never both"
  else fail agent "$(zc "$o" ha status)"; fi
  signal "$n" agent CONT
  if within 120 ready "$n"; then pass agent "server $n is the standby again"; else fail agent "$(st "$n" '.problems | join("; ")')"; fi
}

s_stale() { # the standby was away, then the server at work goes: old data must not come to work by itself
  local n o; n=$(active); o=$(other "$n"); within 60 ready "$o"
  signal "$o" agent STOP; sleep 65
  power_off "$n" >/dev/null 2>&1; signal "$o" agent CONT; sleep 15
  if ! role "$o" active && st "$o" '.problems[]' | grep -q "not recent"; then pass stale "a standby that was away for a minute does not start with its old copy, and says so"
  else fail stale "$(zc "$o" ha status)"; fi
  if zc "$o" ha takeover --force; then pass stale "an operator can tell it to"; else fail stale "takeover --force"; fi
}

s_down() { cleanup; }

PW1000=$(pw 1000)
for s in "${STEPS[@]}"; do echo "== $s"; "s_$s"; done
echo; [ ${#SUMMARY[@]} -gt 0 ] && printf '%s\n' "${SUMMARY[@]}"; exit $FAILED
