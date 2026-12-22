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

# On failure, show the logs of every container that is not running and healthy.
dump_logs() {
  local c
  for c in $(docker ps -a --filter label=com.docker.compose.project=zenconnect --format '{{.Names}}'); do
    case "$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$c")" in
      running/healthy|running/) continue ;;
    esac
    echo "::group::logs $c ($(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$c"))"
    docker logs --tail 80 "$c" 2>&1
    echo "::endgroup::"
  done
}

phase_checks() { # label
  link_appliance_files
  if bash "$REPO/tests/phase0_test.sh" a b c d e >"$WORK/p0-$1.log" 2>&1; then pass "$1: phase 0 checks a-e"
  else fail "$1: phase 0 checks a-e"; grep -E '^(PASS|FAIL)' "$WORK/p0-$1.log"; fi
  # shellcheck disable=SC2086
  if bash "$REPO/tests/phase1_test.sh" $P1_CHECKS >"$WORK/p1-$1.log" 2>&1; then pass "$1: phase 1 checks ($P1_CHECKS)"
  else
    fail "$1: phase 1 checks"; grep -E '^(PASS|FAIL)' "$WORK/p1-$1.log"
    for c in freeswitch pbx-provisioner kamailio; do
      echo "::group::logs $c"; docker logs --tail 60 "zenconnect-$c-1" 2>&1; echo "::endgroup::"
    done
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
if zc install "$WORK/dist/zenconnect-$VERSION.zcb"; then pass "install ($(( $(date +%s) - t0 ))s)"; else fail "install"; dump_logs; exit 1; fi
[ "$(sudo jq -r .current "$ROOT/state.json")" = "$VERSION" ] && pass "state shows $VERSION" || fail "state shows $VERSION"
phase_checks installed

if [ -n "$DEMO" ]; then
  step "demo company"
  if python3 "$REPO/deploy/demo/northwind.py" reset >"$WORK/demo.log" 2>&1; then
    pass "demo data: $(docker compose -p zenconnect exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT (SELECT count(*) FROM cdrs) || \$\$ call records, database of \$\$ || pg_size_pretty(pg_database_size(current_database()))"')"
  else fail "demo data"; tail -5 "$WORK/demo.log"; fi
fi

step "backup, wipe, reinstall, restore"
pw_before=$(sudo grep '^POSTGRES_PASSWORD=' "$ROOT/stack/.env")
ext_pw_before=$(sudo jq -r '."acme.local"."1001".password' "$ROOT/stack/secrets/sip-credentials.json")
docker compose -p zenconnect exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "SELECT count(*) FROM sip_subscribers"' >"$WORK/subs-before" 2>/dev/null
if zc backup --out "$WORK/site.zcbackup" --no-encrypt; then pass "backup ($(sudo du -h "$WORK/site.zcbackup" | cut -f1))"; else fail "backup"; fi
zc stop
docker compose -p zenconnect down -v --remove-orphans >/dev/null 2>&1
sudo rm -rf -- "$ROOT/stack" "$ROOT/releases" "$ROOT/state.json" "$ROOT/backups"
t0=$(date +%s)
zc install "$WORK/dist/zenconnect-$VERSION.zcb" >"$WORK/reinstall.log" 2>&1 || { fail "reinstall"; tail -20 "$WORK/reinstall.log"; }
if zc restore "$WORK/site.zcbackup"; then pass "restore onto a wiped host ($(( $(date +%s) - t0 ))s including install)"; else fail "restore"; dump_logs; fi
# Recovery time: calls are possible again when a phone registers and hears the echo service.
link_appliance_files
if bash "$REPO/tests/phase1_test.sh" register echo >"$WORK/p1-first-call.log" 2>&1; then pass "first call $(( $(date +%s) - t0 ))s after the hardware was replaced (install, restore, start, the call itself)"
else fail "first call after the restore"; grep -E '^(PASS|FAIL)' "$WORK/p1-first-call.log"; fi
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
