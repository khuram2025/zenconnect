#!/usr/bin/env bash
# Package the real ZenConnect stack (deploy/compose) and prove the bundle works: install it
# with zenctl on this host, run the Phase 0 and Phase 1 checks against it, back it up, wipe
# everything, install again and restore, then run the checks again.
#
#   deploy/appliance/test/real-stack.sh [--no-build] [--demo-data] [--p1-checks "edge tls ..."]
#
# --demo-data fills the database with the Northwind demo company (half a year of calls) before the backup, so
# that the recovery time is measured with a database of a realistic size.
#
# Needs what the phase tests need (Docker, jq, python3, sudo, SIPp) plus Go. Used by CI.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$HERE/.." && pwd)
REPO=$(cd "$APP/../.." && pwd)
COMPOSE_DIR="$REPO/deploy/compose"
BUILD_FLAG=""
DEMO=""
P1_CHECKS="edge tls tenant xtenant register echo rtpengine topo srtp ext cdr voicemail conf"
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD_FLAG=--no-build; shift ;;
    --demo-data) DEMO=1; shift ;;
    --p1-checks) P1_CHECKS=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

WORK=$(mktemp -d /tmp/zc-real.XXXXXX)
ROOT="$WORK/root"
VERSION=0.0.1-ci
FAILED=0
declare -a SUMMARY=()
pass() { SUMMARY+=("PASS $1"); echo "PASS $1"; }
fail() { SUMMARY+=("FAIL $1"); echo "FAIL $1"; FAILED=1; }
step() { echo; echo "== $*"; }
zc() { sudo "$WORK/zenctl" --root "$ROOT" --bin-dir "" "$@"; }

# The phase tests read deploy/compose/.env, secrets/ (SIP credentials, ACD keys) and certs/
# (the install CA); point them at the appliance's copies for the duration of the test, and put
# the developer's files back after.
SITE=(.env secrets certs)
backup_dev_files() {
  for f in "${SITE[@]}"; do
    [ -e "$COMPOSE_DIR/$f" ] && mv "$COMPOSE_DIR/$f" "$WORK/dev$f"
  done
}
restore_dev_files() {
  for f in "${SITE[@]}"; do
    sudo rm -rf -- "${COMPOSE_DIR:?}/$f"
    [ -e "$WORK/dev$f" ] && mv "$WORK/dev$f" "$COMPOSE_DIR/$f"
  done
}
link_appliance_files() {
  for f in "${SITE[@]}"; do
    sudo rm -rf -- "${COMPOSE_DIR:?}/$f"
    sudo cp -a "$ROOT/stack/$f" "$COMPOSE_DIR/$f"
    sudo chown -R "$(id -u):$(id -g)" "$COMPOSE_DIR/$f"
  done
}
cleanup() {
  docker compose -p zenconnect down -v --remove-orphans >/dev/null 2>&1 || true
  restore_dev_files
  [ -n "$WORK" ] && [ -d "$WORK" ] && sudo rm -rf -- "$WORK"
}
trap cleanup EXIT
backup_dev_files

# A failure prints fixed words and results only: no SIP messages, service logs or command output, because the job log
# is public. The full output stays in $WORK until the end of the run.

# Run zenctl with its output in a file. If it fails, say how far it came: the last step and the last migration.
zc_quiet() { # log, words
  local log=$1 rc; shift
  zc "$@" >"$log" 2>&1; rc=$?
  [ $rc -eq 0 ] && return 0
  echo "zenctl $1: exit=$rc last_step=$(grep -oE 'zenctl: (loading images|first install|start [0-9]+/[0-9]+|backup: (dumping database|volume [a-z_]+)|restoring (database|volume [a-z_]+))' "$log" | tail -1 | sed 's/^zenctl: //' | grep . || echo none) last_migration=$(grep -oE '^applying migration [0-9]+_[a-z0-9_]+' "$log" | tail -1 | cut -d' ' -f3 | grep . || echo none)"
  return $rc
}

# The name of each failed phase 0 or phase 1 check and its results: only the fields named here, with a short number, a ratio,
# a hangup cause or one of these words. Another value of a known field is "other"; the rest of the line is left out.
WHY_FIELDS="acme_own_password acme_rows active after anon app_role_flags app_role_insert attacker_after_rc attempts ban_ms before
  call caller calls cause clean_cdrs completed consumed contact_masked crypto enabled esl_8021 failed free_disk_gb
  freeswitch_rtp_on_loopback gap globex_own_password globex_sees ground_truth inner_vias kept leaks left legit_ok
  listener_tcp_5060 listener_tcp_5061 listener_tcp_8443 listener_udp_5060 media_ok members memory_mib mos nats new_after new_before
  ok old_lab_password_acme old_lab_password_address other_tenant_password pbx periodic phone picker publish rc registered response
  retriever ring ringing rows rows_without_tenant rtp_in rtp_out rtpengine_control savp sequential sipp_rc size storage stream target
  initial_rc valid_rc invalid_rc edge_path later slot webphone listener_tcp_8080 product loopback_address inside_port inside_path
  tenant_a_select tenant_b_rows_seen tenants tls13 tls13_5061 tls13_8443 tool_result transferor ufw_internal_port value
  verify_5061 verify_8443 writer_select_denied postgres valkey freeswitch kamailio rtpengine pbx-provisioner pbx-control
  sent decrypted bad bye listed muted_ms muted_peak clear_ms clear_peak oneshot_ok oneshot_ms oneshot_peak controller_stopped held_new clear_new"
WHY_WORDS="none no yes ok fail failed missing wrong open exposed refused rejected accepted healthy unhealthy starting running exited
  file memory stored true false enabled disabled active inactive
  no-entry not-checked null no_call controller_restart mailbox marker transfer"
safe_why() {
  awk -v fields="$(tr '\n' ' ' <<<"$WHY_FIELDS")" -v words="$(tr '\n' ' ' <<<"$WHY_WORDS")" '
    BEGIN {
      n = split(fields, a, " "); for (i = 1; i <= n; i++) known[a[i]] = 1
      n = split(words, a, " "); for (i = 1; i <= n; i++) word[a[i]] = 1
    }
    function number(v) {return length(v) <= 9 && v ~ /^-?[0-9]+([.][0-9]+)?(ms|s)?$/ && v !~ /[0-9][0-9][0-9][0-9][0-9][0-9][0-9]/}
    /^=====.*SUMMARY/ {exit}
    /^FAIL \([a-z0-9_]+\) / {
      line = $1 " " $2; n = 0
      for (i = 3; i <= NF; i++) {
        t = $i; gsub(/^[(]|[),;]+$/, "", t)
        k = t; if (!sub(/=.*/, "", k) || !(k in known)) continue
        v = substr(t, length(k) + 2)
        if (!(number(v) || v in word || k == "cause" && length(v) <= 40 && v ~ /^[A-Z_]+$/ ||
              split(v, r, "/") == 2 && number(r[1]) && number(r[2]))) v = "other"
        line = line " " k "=" v; n++
      }
      print line (n ? "" : " (no safe result to show: run the check by hand)"); failed++
    }
    END {if (!failed) print "the checks stopped before one could fail"}
  ' "$1"
}

# Which containers are not well, without their logs.
states() {
  local c names row shown=0 unknown=0 unchecked=0
  if ! names=$(docker ps -a --filter label=com.docker.compose.project=zenconnect --format '{{.Names}}' 2>/dev/null | sort); then
    echo "container states not known: docker does not list them"; return 1
  fi
  [ -n "$names" ] || { echo "there are no containers"; return 1; }
  while IFS= read -r c; do
    row=$(docker inspect -f '{{.Name}} state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} exit={{.State.ExitCode}} restarts={{.RestartCount}}' "$c" 2>/dev/null) || row=''
    if [[ ! $row =~ ^/[a-zA-Z0-9_.-]+\ state=(created|restarting|running|removing|paused|exited|dead)\ health=(none|starting|healthy|unhealthy)\ exit=[0-9]+\ restarts=[0-9]+$ ]]; then
      unknown=$((unknown + 1)); continue # the others are still shown
    fi
    case $row in
      *' state=running health=healthy exit=0 restarts=0') continue ;;
      *' state=running health=none exit=0 restarts=0') unchecked=$((unchecked + 1)); continue ;;
    esac
    echo "${row#/}"; shown=1
  done <<<"$names"
  [ "$unknown" = 0 ] || { echo "container states not known: $unknown of $(wc -l <<<"$names" | tr -d ' ')"; return 1; }
  if [ "$unchecked" != 0 ]; then echo "$unchecked running without health checks";
  elif [ "$shown" = 0 ]; then echo "every container is running and healthy"; fi
}

phase_checks() { # label
  link_appliance_files
  if bash "$REPO/tests/phase0_test.sh" a b c d e >"$WORK/p0-$1.log" 2>&1; then pass "$1: phase 0 checks a-e"
  else fail "$1: phase 0 checks a-e"; safe_why "$WORK/p0-$1.log"; states; fi
  # shellcheck disable=SC2086
  if SIPP_DEBUG=0 bash "$REPO/tests/phase1_test.sh" $P1_CHECKS >"$WORK/p1-$1.log" 2>&1; then pass "$1: phase 1 checks ($P1_CHECKS)"
  else
    fail "$1: phase 1 checks"; safe_why "$WORK/p1-$1.log"; states
  fi
}

step "build zenctl and an ephemeral signing key"
(cd "$APP/zenctl" && CGO_ENABLED=0 go build -o "$WORK/zenctl" ./cmd/zenctl) || exit 1
"$WORK/zenctl" keygen --out "$WORK/ci-key" --comment ci-ephemeral >/dev/null
mkdir -p "$ROOT/keys" && cp "$WORK/ci-key.pub" "$ROOT/keys/"

step "build the bundle from deploy/compose"
t0=$(date +%s)
if "$APP/build-bundle.sh" --version "$VERSION" --key "$WORK/ci-key" --out "$WORK/dist" $BUILD_FLAG; then
  pass "bundle built ($(( $(date +%s) - t0 ))s, $(du -h "$WORK/dist/zenconnect-$VERSION.zcb" | cut -f1))"
else
  fail "bundle built"; exit 1
fi
# Install must not depend on the images already in Docker: remove the source tags.
docker compose -p zenconnect down -v --remove-orphans >/dev/null 2>&1 || true

step "install the bundle"
t0=$(date +%s)
if zc_quiet "$WORK/install.log" install "$WORK/dist/zenconnect-$VERSION.zcb"; then pass "install ($(( $(date +%s) - t0 ))s)"; else fail "install"; states; exit 1; fi
[ "$(sudo jq -r .current "$ROOT/state.json")" = "$VERSION" ] && pass "state shows $VERSION" || fail "state shows $VERSION"
phase_checks installed

if [ -n "$DEMO" ]; then
  step "demo company"
  if python3 "$REPO/deploy/demo/northwind.py" reset >"$WORK/demo.log" 2>&1; then
    pass "demo data: $(docker compose -p zenconnect exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT (SELECT count(*) FROM cdrs) || \$\$ call records, database of \$\$ || pg_size_pretty(pg_database_size(current_database()))"')"
  else fail "demo data"; fi
fi

step "backup, wipe, reinstall, restore"
pw_before=$(sudo grep '^POSTGRES_PASSWORD=' "$ROOT/stack/.env")
ext_pw_before=$(sudo jq -r '."acme.local"."1001".password' "$ROOT/stack/secrets/sip-credentials.json")
docker compose -p zenconnect exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT count(*) FROM sip_subscribers"' >"$WORK/subs-before" 2>/dev/null
if zc_quiet "$WORK/backup.log" backup --out "$WORK/site.zcbackup" --no-encrypt; then pass "backup ($(sudo du -h "$WORK/site.zcbackup" | cut -f1))"; else fail "backup"; fi
zc stop
docker compose -p zenconnect down -v --remove-orphans >/dev/null 2>&1
sudo rm -rf -- "$ROOT/stack" "$ROOT/releases" "$ROOT/state.json" "$ROOT/backups"
t0=$(date +%s)
zc_quiet "$WORK/reinstall.log" install "$WORK/dist/zenconnect-$VERSION.zcb" || { fail "reinstall"; states; }
if zc_quiet "$WORK/restore.log" restore "$WORK/site.zcbackup"; then pass "restore onto a wiped host ($(( $(date +%s) - t0 ))s including install)"; else fail "restore"; states; fi
# Recovery time: calls are possible again when a phone registers and hears the echo service.
link_appliance_files
# Once, without another try: what fails here also fails for the first phone after a real recovery.
if SIPP_DEBUG=0 bash "$REPO/tests/phase1_test.sh" register echo >"$WORK/p1-first-call.log" 2>&1; then pass "first call $(( $(date +%s) - t0 ))s after the hardware was replaced (install, restore, start, the call itself)"
else
  fail "first call after the restore"
  # Only check names and results, never SIP messages or service logs.
  grep -E '^Registration: initial_rc=[0-9]+ valid_rc=[0-9]+ invalid_rc=[0-9]+ edge_path=(stored|missing|no-entry) later=(not-checked|missing|stored)$' "$WORK/p1-first-call.log"
  safe_why "$WORK/p1-first-call.log"; states
fi
run=$(sudo sh -c "ls -t '$ROOT'/backups/status/runs/*-restore-*.json" 2>/dev/null | head -1)
if [ -n "$run" ] && [ "$(sudo jq -r '.ok and .duration_ms > 0 and (.report.steps | length) == 5' "$run")" = true ]; then
  pass "restore written down for System > Backups: $(sudo jq -r '"\(.duration_ms / 1000 | round)s (" + ([.report.steps[] | "\(.name) \(.seconds)s"] | join(", ")) + ")"' "$run")"
else fail "restore written down for System > Backups"; fi
[ "$(sudo grep '^POSTGRES_PASSWORD=' "$ROOT/stack/.env")" = "$pw_before" ] && pass "site secrets restored" || fail "site secrets restored"
[ "$(sudo jq -r '."acme.local"."1001".password' "$ROOT/stack/secrets/sip-credentials.json")" = "$ext_pw_before" ] \
  && pass "extension passwords restored" || fail "extension passwords restored"
subs_after=$(docker compose -p zenconnect exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT count(*) FROM sip_subscribers"' 2>/dev/null)
[ -n "$subs_after" ] && [ "$subs_after" = "$(cat "$WORK/subs-before")" ] && pass "subscribers restored ($subs_after)" || fail "subscribers restored ($subs_after vs $(cat "$WORK/subs-before"))"
phase_checks restored

echo
echo "================ real-stack appliance summary ================"
printf '%s\n' "${SUMMARY[@]}"
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASSED" || echo "RESULT: FAILURES"
exit $FAILED
