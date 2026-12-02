#!/usr/bin/env bash
# CI hook for services/reporting (see ci/README.md): gofmt, go vet, go test -race.
# The database tests need a PostgreSQL superuser to create a throw-away database with the real
# schema (initdb 001 + every migration). When PostgreSQL server binaries are present (GitHub's
# ubuntu-24.04 has 16) this script starts a local cluster on a Unix socket for the run.
set -euo pipefail
cd "$(dirname "$0")"

unformatted=$(gofmt -l . || true)
if [ -n "$unformatted" ]; then
  echo "::error::gofmt needed in services/reporting:"; echo "$unformatted"; exit 1
fi
go vet ./...

pgbin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -z "${REPORTING_TEST_PG_URL:-}" ] && [ -n "$pgbin" ] && [ -x "$pgbin/initdb" ]; then
  tmp=$(mktemp -d)
  run() { if [ "$(id -u)" -eq 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }
  [ "$(id -u)" -eq 0 ] && chown postgres "$tmp"
  run "$pgbin/initdb -D $tmp/data -U ci_admin --auth=trust >/dev/null"
  run "$pgbin/pg_ctl -D $tmp/data -o '-p 55433 -k $tmp -c listen_addresses= -c max_connections=200' -l $tmp/pg.log -w start >/dev/null"
  trap 'run "$pgbin/pg_ctl -D $tmp/data -m immediate stop >/dev/null" || true; rm -rf "$tmp"' EXIT
  export REPORTING_TEST_PG_URL="postgres://ci_admin@/postgres?host=$tmp&port=55433"
  echo "started PostgreSQL from $pgbin for the database tests"
else
  [ -n "${REPORTING_TEST_PG_URL:-}" ] || echo "::warning::no PostgreSQL server binaries; database tests are skipped"
fi

go test -race -count=1 ./...
