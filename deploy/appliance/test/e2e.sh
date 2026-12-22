#!/usr/bin/env bash
# End-to-end test of appliance packaging with the small test stack (test/ministack): signed
# bundles, offline install, update, automatic rollback, crash recovery, backup and restore
# onto a wiped host. Needs Docker with Compose v2, Go, jq. Takes a few minutes.
#
#   deploy/appliance/test/e2e.sh
#
# Prints PASS/FAIL per check and exits non-zero if any check fails.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$HERE/.." && pwd)
WORK=$(mktemp -d /tmp/zc-e2e.XXXXXX)
ROOT1="$WORK/root1"   # the appliance
ROOT2="$WORK/root2"   # "new hardware" for the restore test
DIST="$WORK/dist"
PROJECT=zcmini
FAILED=0
declare -a SUMMARY=()

pass() { SUMMARY+=("PASS $1"); echo "PASS $1"; }
fail() { SUMMARY+=("FAIL $1"); echo "FAIL $1"; FAILED=1; }
step() { echo; echo "== $*"; }

cleanup() {
  docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
  docker images -q --filter "reference=zenconnect-appliance/*" | xargs -r docker rmi -f >/dev/null 2>&1 || true
  [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf -- "$WORK"
}
trap cleanup EXIT

step "build zenctl and a test signing key"
(cd "$APP/zenctl" && CGO_ENABLED=0 go build -o "$WORK/zenctl" ./cmd/zenctl) || { echo "go build failed"; exit 1; }
"$WORK/zenctl" keygen --out "$WORK/test-release-key" --comment e2e-test >/dev/null
for r in "$ROOT1" "$ROOT2"; do mkdir -p "$r/keys" && cp "$WORK/test-release-key.pub" "$r/keys/"; done
zc()  { "$WORK/zenctl" --root "$ROOT1" --bin-dir "" "$@"; }
zc2() { "$WORK/zenctl" --root "$ROOT2" --bin-dir "" "$@"; }
for img in postgres:17 alpine:3.22; do docker image inspect "$img" >/dev/null 2>&1 || docker pull -q "$img" >/dev/null; done

# Release variants of the test stack.
variant() { # version, then commands run inside the copy
  local v=$1 d="$WORK/src-$1"; shift
  cp -a "$HERE/ministack" "$d"
  (cd "$d" && eval "$*")
  "$APP/build-bundle.sh" --version "$v" --key "$WORK/test-release-key" --out "$DIST" \
    --compose-dir "$d" --appliance-json "$d/appliance.json" --no-build >"$WORK/build-$v.log" 2>&1 \
    || { cat "$WORK/build-$v.log"; echo "bundle $v failed"; exit 1; }
}
step "build bundles 1.0.0, 1.1.0, 1.2.0 (broken), 1.3.0 (hangs), 1.4.0 and 1.5.0 (broken) for rolling updates"
variant 1.0.0 true
variant 1.1.0 "echo 'ALTER TABLE notes ADD COLUMN tag text;' > migrations/002_tag.sql"
# 1.2.0 deletes data in a migration, then its app never becomes healthy: rollback must undo both.
variant 1.2.0 "cp ../src-1.1.0/migrations/002_tag.sql migrations/ && echo 'DELETE FROM notes;' > migrations/003_wipe.sql && sed -i 's#\"/data/started\"#\"/data/never\"#' docker-compose.yml"
variant 1.3.0 "cp ../src-1.1.0/migrations/002_tag.sql migrations/ && sed -i 's/^set -euo pipefail$/set -euo pipefail; sleep 600/' migrate.sh"
variant 1.4.0 "cp ../src-1.1.0/migrations/002_tag.sql migrations/ && echo 'ALTER TABLE notes ADD COLUMN done boolean;' > migrations/003_done.sql && sed -i 's#echo started#echo started 1.4#' docker-compose.yml"
variant 1.5.0 "cp ../src-1.4.0/migrations/*.sql migrations/ && sed -i 's#\"/data/started\"#\"/data/never\"#; s#echo started#echo started 1.5#' docker-compose.yml"
grep -q never "$WORK/src-1.2.0/docker-compose.yml" || { echo "1.2.0 variant not broken as intended"; exit 1; }
ls -lh "$DIST"

psql1() { docker compose -p "$PROJECT" exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX' <<<"$1"; }
state() { jq -r "$1" "$2/state.json"; }

step "corrupted and untrusted bundles are refused before anything is installed"
cp "$DIST/zenconnect-1.0.0.zcb" "$WORK/corrupt.zcb"
size=$(stat -c %s "$WORK/corrupt.zcb")
printf '\xff\xff\xff\xff' | dd of="$WORK/corrupt.zcb" bs=1 seek=$((size / 2)) conv=notrunc status=none
if zc verify "$WORK/corrupt.zcb" >/dev/null 2>&1; then fail "verify rejects a corrupted bundle"; else pass "verify rejects a corrupted bundle"; fi
if "$WORK/zenctl" --root "$WORK/empty" --bin-dir "" verify "$DIST/zenconnect-1.0.0.zcb" >/dev/null 2>&1; then
  fail "a bundle signed with an untrusted key is refused"; else pass "a bundle signed with an untrusted key is refused"; fi

step "offline install of 1.0.0"
t0=$(date +%s)
if zc install "$DIST/zenconnect-1.0.0.zcb" --set SITE_ADDR=192.0.2.10 && [ "$(state .current "$ROOT1")" = 1.0.0 ]; then
  pass "install 1.0.0 ($(( $(date +%s) - t0 ))s)"
else
  fail "install 1.0.0"; exit 1
fi
grep -q '^SITE_ADDR=192.0.2.10$' "$ROOT1/stack/.env" && pass "--set value kept in .env" || fail "--set value kept in .env"
[ "$(stat -c %a "$ROOT1/stack/.env")" = 600 ] && pass ".env is mode 600" || fail ".env is mode 600"
psql1 "INSERT INTO notes (body) VALUES ('alpha'), ('beta'), ('gamma');"
docker compose -p "$PROJECT" exec -T app sh -c 'echo voicemail-1 > /data/vm.txt'
pw_before=$(grep '^POSTGRES_PASSWORD=' "$ROOT1/stack/.env")
key_before=$(cat "$ROOT1/stack/secrets/ca/site.key")

step "update with a corrupted bundle changes nothing"
cp "$DIST/zenconnect-1.1.0.zcb" "$WORK/corrupt-1.1.0.zcb"
size=$(stat -c %s "$WORK/corrupt-1.1.0.zcb")
printf '\x00\x01\x02\x03' | dd of="$WORK/corrupt-1.1.0.zcb" bs=1 seek=$((size / 2)) conv=notrunc status=none
if zc update "$WORK/corrupt-1.1.0.zcb"; then fail "corrupted update refused"; else pass "corrupted update refused"; fi
[ "$(state .current "$ROOT1")" = 1.0.0 ] && [ "$(state .phase "$ROOT1")" = idle ] && [ "$(psql1 'SELECT count(*) FROM notes')" = 3 ] \
  && pass "still 1.0.0, idle, data intact" || fail "still 1.0.0, idle, data intact"

step "update 1.0.0 -> 1.1.0"
if zc update "$DIST/zenconnect-1.1.0.zcb" && [ "$(state .current "$ROOT1")" = 1.1.0 ] && [ "$(state .previous "$ROOT1")" = 1.0.0 ]; then
  pass "update to 1.1.0"; else fail "update to 1.1.0"; fi
[ "$(psql1 "SELECT count(*) FROM information_schema.columns WHERE table_name = 'notes' AND column_name = 'tag'")" = 1 ] \
  && pass "1.1.0 migration applied" || fail "1.1.0 migration applied"
[ "$(grep '^POSTGRES_PASSWORD=' "$ROOT1/stack/.env")" = "$pw_before" ] && pass "site secrets kept across update" || fail "site secrets kept across update"
[ "$(cat "$ROOT1/stack/secrets/ca/site.key")" = "$key_before" ] && pass "site directory kept across update" || fail "site directory kept across update"
psql1 "UPDATE notes SET tag = 'kept' WHERE body = 'alpha';"
if zc update "$DIST/zenconnect-1.0.0.zcb" >/dev/null 2>&1; then fail "downgrade refused"; else pass "downgrade refused without --allow-downgrade"; fi

step "update 1.1.0 -> 1.2.0 (deletes data, never healthy) rolls back automatically"
zc update "$DIST/zenconnect-1.2.0.zcb"; rc=$?
[ $rc -eq 3 ] && pass "update to broken 1.2.0 exits 3 (rolled back)" || fail "update to broken 1.2.0 exits 3 (got $rc)"
[ "$(state .current "$ROOT1")" = 1.1.0 ] && [ "$(state .phase "$ROOT1")" = idle ] && pass "back on 1.1.0, idle" || fail "back on 1.1.0, idle"
[ "$(psql1 "SELECT count(*) FROM notes WHERE body IN ('alpha','beta','gamma')")" = 3 ] && [ "$(psql1 "SELECT tag FROM notes WHERE body = 'alpha'")" = kept ] \
  && pass "rows deleted by 1.2.0's migration are back" || fail "rows deleted by 1.2.0's migration are back"
[ -z "$(psql1 "SELECT 1 FROM schema_migrations WHERE version = '003_wipe'")" ] && pass "1.2.0 migration undone" || fail "1.2.0 migration undone"
[ "$(docker compose -p "$PROJECT" exec -T app cat /data/vm.txt 2>/dev/null)" = voicemail-1 ] && pass "volume data intact" || fail "volume data intact"
[ "$(grep '^POSTGRES_PASSWORD=' "$ROOT1/stack/.env")" = "$pw_before" ] && [ "$(cat "$ROOT1/stack/secrets/ca/site.key")" = "$key_before" ] \
  && pass "no configuration loss" || fail "no configuration loss"
state .last_error "$ROOT1" | grep -q "rolled back" && pass "state records why" || fail "state records why"
st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose -p "$PROJECT" ps -q app)")
[ "$st" = healthy ] && pass "app healthy after rollback" || fail "app healthy after rollback ($st)"

step "power loss during an update: recover rolls back"
psql1 "INSERT INTO notes (body) VALUES ('delta');"
# Run zenctl itself in the background (not the zc function) so kill -9 hits zenctl.
"$WORK/zenctl" --root "$ROOT1" --bin-dir "" update "$DIST/zenconnect-1.3.0.zcb" >"$WORK/hang.log" 2>&1 &
upd=$!
for _ in $(seq 1 120); do grep -q 'start 2/3: bash migrate.sh' "$WORK/hang.log" && break; sleep 1; done
sleep 2
kill -9 "$upd" 2>/dev/null; wait "$upd" 2>/dev/null
pkill -9 -f 'sleep 600' 2>/dev/null || true
sleep 1
[ "$(state .phase "$ROOT1")" = updating ] && pass "interrupted update left phase=updating" || fail "interrupted update left phase=updating ($(state .phase "$ROOT1"))"
if zc recover && [ "$(state .current "$ROOT1")" = 1.1.0 ] && [ "$(state .phase "$ROOT1")" = idle ] \
   && [ "$(psql1 "SELECT count(*) FROM notes")" = 4 ]; then pass "recover rolled back to 1.1.0 with data"; else fail "recover rolled back to 1.1.0 with data"; fi

step "backup (encrypted), then restore onto new hardware"
printf 'correct horse battery staple\n' > "$WORK/pass"
chmod 600 "$WORK/pass"
zc backup --out "$WORK/site.zcbackup" --passphrase-file "$WORK/pass" && pass "encrypted backup written" || fail "encrypted backup written"
head -c 21 "$WORK/site.zcbackup" | grep -q 'age-encryption.org/v1' && pass "backup is encrypted" || fail "backup is encrypted"
if zc backup --out "$WORK/plain.zcbackup" >/dev/null 2>&1; then fail "unencrypted backup needs --no-encrypt"; else pass "unencrypted backup needs --no-encrypt"; fi
# The old box is gone: stop it, delete its containers, volumes and files.
zc stop
docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1
rm -rf -- "$ROOT1"
t0=$(date +%s)
zc2 install "$DIST/zenconnect-1.1.0.zcb" >/dev/null 2>&1 || fail "install 1.1.0 on new hardware"
if ZC_BACKUP_PASSPHRASE=wrong zc2 restore "$WORK/site.zcbackup" >/dev/null 2>&1; then fail "wrong passphrase refused"; else pass "wrong passphrase refused"; fi
if zc2 restore "$WORK/site.zcbackup" --passphrase-file "$WORK/pass"; then
  pass "restore on new hardware ($(( $(date +%s) - t0 ))s including install)"; else fail "restore on new hardware"; fi
[ "$(psql1 "SELECT count(*) FROM notes")" = 4 ] && [ "$(psql1 "SELECT tag FROM notes WHERE body = 'alpha'")" = kept ] \
  && pass "database restored" || fail "database restored"
[ "$(psql1 "SELECT count(*) FROM pg_roles WHERE rolname = 'zc_reader'")" = 1 ] && [ "$(psql1 "SELECT has_table_privilege('zc_reader', 'notes', 'SELECT')")" = t ] \
  && pass "roles and grants restored" || fail "roles and grants restored"
[ "$(docker compose -p "$PROJECT" exec -T app cat /data/vm.txt 2>/dev/null)" = voicemail-1 ] && pass "volume restored" || fail "volume restored"
[ "$(grep '^POSTGRES_PASSWORD=' "$ROOT2/stack/.env")" = "$pw_before" ] && pass "site secrets restored" || fail "site secrets restored"
[ "$(cat "$ROOT2/stack/secrets/ca/site.key")" = "$key_before" ] && pass "site directory restored (replaces the new install's key)" || fail "site directory restored"
addr=$(grep '^SITE_ADDR=' "$ROOT2/stack/.env" | cut -d= -f2)
[ "$addr" != 192.0.2.10 ] && pass "old host address replaced (now $addr)" || fail "old host address replaced"
[ "$(state .phase "$ROOT2")" = idle ] && pass "new appliance idle" || fail "new appliance idle"

step "scheduled encrypted backup, pruning, and the monthly restore drill (P6-03)"
mkdir -p "$WORK/nas"
touch "$WORK/nas/zenconnect-old-20200101T000000Z.zcbackup" "$WORK/nas/zenconnect-old-20200102T000000Z.zcbackup" "$WORK/nas/notes.txt"
cat > "$ROOT2/backup-policy.json" <<POL
{"format": "zenconnect-backup-policy/v1", "target_dir": "$WORK/nas", "passphrase_file": "$WORK/pass", "keep_daily": 1, "keep_monthly": 0}
POL
runs="$ROOT2/backups/status/runs"
if zc2 backup --scheduled; then pass "scheduled backup"; else fail "scheduled backup"; fi
f=$(ls "$WORK/nas"/zenconnect-*.zcbackup 2>/dev/null)
[ "$(echo "$f" | wc -l)" = 1 ] && [ -f "$WORK/nas/notes.txt" ] && pass "old backups pruned, other files kept" || fail "old backups pruned, other files kept ($f)"
head -c 21 "$f" | grep -q 'age-encryption.org/v1' && pass "scheduled backup is encrypted" || fail "scheduled backup is encrypted"
[ "$(jq -s '[.[] | select(.kind == "backup" and .ok)] | length' "$runs"/*.json)" = 1 ] && pass "backup status file written" || fail "backup status file written"
t0=$(date +%s)
if zc2 restore-test >"$WORK/drill.json"; then pass "restore drill passed in $(( $(date +%s) - t0 ))s (target 2 h)"; else fail "restore drill"; cat "$WORK/drill.json"; fi
drill=$(ls -t "$runs"/*restore_test*.json | head -1)
[ "$(jq -r '.ok and .report.within_target' "$drill")" = true ] && [ "$(jq -r '.report.tables' "$drill")" -ge 1 ] && pass "drill status: restored $(jq -r .report.tables "$drill") table(s), checked" || fail "drill status"
[ -z "$(docker ps -aq --filter label=zenconnect.restore-drill=1)" ] && pass "scratch database removed" || fail "scratch database removed"
[ "$(psql1 "SELECT count(*) FROM notes")" = 4 ] && pass "running appliance untouched by the drill" || fail "running appliance untouched by the drill"
# A failed backup is reported (ops raises backup_failed from this file).
mv "$WORK/nas" "$WORK/nas-unmounted"
if zc2 backup --scheduled >/dev/null 2>&1; then fail "missing target fails"; else pass "missing target fails"; fi
last=$(ls -t "$runs"/*backup*.json | grep -v restore_test | head -1)
[ "$(jq -r .ok "$last")" = false ] && jq -r .error "$last" | grep -q "not mounted" && pass "failed backup status written" || fail "failed backup status written"

step "rolling update 1.1.0 -> 1.4.0 replaces only what changed, without stopping the rest"
cid() { docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$(docker compose -p "$PROJECT" ps -q "$1")"; }
db_before=$(cid postgres) app_before=$(cid app)
if zc2 update "$DIST/zenconnect-1.4.0.zcb" --rolling && [ "$(state .current "$ROOT2")" = 1.4.0 ]; then pass "rolling update to 1.4.0"; else fail "rolling update to 1.4.0"; fi
[ "$(cid postgres)" = "$db_before" ] && [ "$(cid app)" != "$app_before" ] && pass "app replaced, database never stopped" || fail "app replaced, database never stopped"
[ "$(docker compose -p "$PROJECT" exec -T app cat /data/started)" = "started 1.4" ] && pass "1.4.0 runs" || fail "1.4.0 runs"
[ "$(psql1 "SELECT count(*) FROM schema_migrations WHERE version = '003_done'")" = 1 ] && pass "1.4.0 migration applied" || fail "1.4.0 migration applied"

step "rolling update to a broken release goes back and keeps what was written meanwhile"
(for i in $(seq 1 40); do psql1 "INSERT INTO notes (body) VALUES ('during-$i')" >/dev/null 2>&1; echo $? ; sleep 1; done >"$WORK/writes") & writer=$!
zc2 update "$DIST/zenconnect-1.5.0.zcb" --rolling; rc=$?
[ $rc -eq 3 ] && [ "$(state .current "$ROOT2")" = 1.4.0 ] && [ "$(state .phase "$ROOT2")" = idle ] && pass "rolling update to broken 1.5.0 exits 3, back on 1.4.0" || fail "rolling update to broken 1.5.0 (exit $rc)"
kill "$writer" 2>/dev/null; wait "$writer" 2>/dev/null
n=$(grep -c '^0$' "$WORK/writes")
[ "$n" -gt 0 ] && ! grep -qv '^0$' "$WORK/writes" && [ "$(psql1 "SELECT count(*) FROM notes WHERE body LIKE 'during-%'")" -ge "$n" ] \
  && pass "all $n rows written during the update are kept" || fail "rows written during the update are kept"
[ "$(cid postgres)" = "$db_before" ] && [ "$(docker compose -p "$PROJECT" exec -T app cat /data/started)" = "started 1.4" ] && pass "1.4.0 runs again, database never stopped" || fail "1.4.0 runs again"

echo
echo "================ appliance e2e summary ================"
printf '%s\n' "${SUMMARY[@]}"
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASSED" || echo "RESULT: FAILURES"
exit $FAILED
