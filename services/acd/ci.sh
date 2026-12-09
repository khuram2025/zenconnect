#!/usr/bin/env bash
# CI hook for services/acd (see ci/check-service.sh): gofmt, vet and unit tests as for every Go
# service, then the integration tests (internal/itest) against a throw-away PostgreSQL with every
# migration applied and a local NATS server with JetStream, when PostgreSQL server binaries are
# available (GitHub's ubuntu-24.04 has 16). Synthetic tenants only; nothing leaves the runner.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)

unformatted=$(gofmt -l . | grep -v '^vendor/' || true)
if [ -n "$unformatted" ]; then echo "::error::gofmt needed:"; echo "$unformatted"; exit 1; fi
go vet ./...
go test -race -count=1 ./...

pgbin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -n "${ACD_IT_ADMIN_URL:-}" ] || [ -z "$pgbin" ] || [ ! -x "$pgbin/initdb" ]; then
  echo "integration tests: no local PostgreSQL server binaries (or ACD_IT_* already set); skipped here"
  exit 0
fi
tmp=$(mktemp -d)
run() { if [ "$(id -u)" -eq 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }
[ "$(id -u)" -eq 0 ] && chown postgres "$tmp"
cleanup() {
  [ -n "${nats_pid:-}" ] && kill "$nats_pid" 2>/dev/null || true
  run "$pgbin/pg_ctl -D $tmp/data -m immediate stop >/dev/null" || true
  rm -rf "$tmp"
}
trap cleanup EXIT
run "$pgbin/initdb -D $tmp/data -U ci_admin --auth=trust >/dev/null"
run "$pgbin/pg_ctl -D $tmp/data -o '-p 55433 -k $tmp -c listen_addresses=' -l $tmp/pg.log -w start >/dev/null"
psql_ci() { PGOPTIONS="-c client_min_messages=warning" psql "postgres://ci_admin@localhost:55433/$1?host=$tmp" -v ON_ERROR_STOP=1 -qtAX "${@:2}"; }
psql_ci postgres -c "CREATE DATABASE zenconnect"
app_pass=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
psql_ci zenconnect -v app_user=zen_app -v app_pass="$app_pass" -v db_name=zenconnect \
  -f "$root/deploy/compose/initdb/sql/001_schema.sql" >/dev/null
for f in "$root"/deploy/compose/migrations/*.sql; do
  { echo "BEGIN;"; cat "$f"; echo "COMMIT;"; } | psql_ci zenconnect >/dev/null
done
GOBIN="$tmp/bin" go install github.com/nats-io/nats-server/v2@v2.15.3
"$tmp/bin/nats-server" -js -sd "$tmp/nats" -a 127.0.0.1 -p 54223 --user zen_app --pass "$app_pass" >"$tmp/nats.log" 2>&1 &
nats_pid=$!
sleep 1
ACD_IT_ADMIN_URL="postgres://ci_admin@localhost:55433/zenconnect?host=$tmp" \
ACD_IT_APP_URL="postgres://zen_app:$app_pass@localhost:55433/zenconnect?host=$tmp" \
ACD_IT_NATS_URL="nats://zen_app:$app_pass@127.0.0.1:54223" \
  go test -count=1 -v ./internal/itest
