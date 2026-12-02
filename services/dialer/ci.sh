#!/usr/bin/env bash
# CI hook for services/dialer (see ci/README.md): gofmt, vet, unit tests and the
# campaign simulations, then the database tests against a throw-away PostgreSQL
# with the real migrations (when PostgreSQL server binaries are available; GitHub's
# ubuntu-24.04 runner has them). No secrets or outside services are needed.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)

unformatted=$(gofmt -l .)
if [ -n "$unformatted" ]; then echo "::error::gofmt needed:"; echo "$unformatted"; exit 1; fi
go vet ./...

pgbin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -z "${DIALER_TEST_ADMIN_URL:-}" ] && [ -n "$pgbin" ] && [ -x "$pgbin/initdb" ]; then
  tmp=$(mktemp -d)
  run() { if [ "$(id -u)" -eq 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }
  [ "$(id -u)" -eq 0 ] && chown postgres "$tmp" && chmod 755 "$tmp"
  run "$pgbin/initdb -D $tmp/data -U ci_admin --auth=trust >/dev/null"
  run "$pgbin/pg_ctl -D $tmp/data -o '-p 55433 -k $tmp -c listen_addresses=' -l $tmp/pg.log -w start >/dev/null"
  trap 'run "$pgbin/pg_ctl -D $tmp/data -m immediate stop >/dev/null" || true; rm -rf "$tmp"' EXIT
  psql_admin() { psql "postgres://ci_admin@localhost:55433/zenconnect?host=$tmp" -v ON_ERROR_STOP=1 -qtAX "$@"; }
  psql "postgres://ci_admin@localhost:55433/postgres?host=$tmp" -qtAX -c "CREATE DATABASE zenconnect" >/dev/null
  # Same order as a fresh appliance: initdb schema, then every numbered migration.
  app_pass=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')   # random per run, nothing to leak
  psql_admin -v app_user=zen_app -v app_pass="$app_pass" -v db_name=zenconnect \
    -f "$root/deploy/compose/initdb/sql/001_schema.sql" >/dev/null
  psql_admin -c "CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
  for f in "$root"/deploy/compose/migrations/*.sql; do
    v=$(basename "$f" .sql)
    { echo "BEGIN;"; cat "$f"; echo "INSERT INTO schema_migrations (version) VALUES ('$v');"; echo "COMMIT;"; } \
      | psql_admin >/dev/null 2>"$tmp/migrate.err" || { cat "$tmp/migrate.err"; exit 1; }
  done
  export DIALER_TEST_ADMIN_URL="postgres://ci_admin@localhost:55433/zenconnect?host=$tmp"
  export DIALER_TEST_APP_URL="postgres://zen_app:$app_pass@localhost:55433/zenconnect?host=$tmp"
  echo "started PostgreSQL from $pgbin with migrations applied"
else
  [ -n "${DIALER_TEST_ADMIN_URL:-}" ] || echo "::warning::no PostgreSQL server binaries; database tests are skipped"
fi

go test -race -short -count=1 -v ./... 2>&1 | grep -E "^(=== RUN|--- |ok|FAIL|PASS|panic)|_test.go" && test ${PIPESTATUS[0]} -eq 0
# The day-long campaign simulations are CPU-heavy under -race; run them once without it.
go test -count=1 -run "Predictive|Power" ./internal/sim/
