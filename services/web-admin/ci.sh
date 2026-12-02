#!/usr/bin/env bash
# CI hook for services/web-admin (see ci/README.md): typecheck, tests, build.
# The database suites need a PostgreSQL superuser; this script starts a throw-away local
# cluster when PostgreSQL server binaries are available (GitHub's ubuntu-24.04 has 16),
# so RLS and auth tests run in CI without secrets or outside services.
set -euo pipefail
cd "$(dirname "$0")"

npm ci --no-audit --no-fund
npm run typecheck

pgbin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -z "${TEST_PG_ADMIN_URL:-}" ] && [ -n "$pgbin" ] && [ -x "$pgbin/initdb" ]; then
  tmp=$(mktemp -d)
  run() { if [ "$(id -u)" -eq 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }
  [ "$(id -u)" -eq 0 ] && chown postgres "$tmp"
  run "$pgbin/initdb -D $tmp/data -U ci_admin --auth=trust >/dev/null"
  run "$pgbin/pg_ctl -D $tmp/data -o '-p 55432 -k $tmp -c listen_addresses=' -l $tmp/pg.log -w start >/dev/null"
  trap 'run "$pgbin/pg_ctl -D $tmp/data -m immediate stop >/dev/null" || true; rm -rf "$tmp"' EXIT
  export TEST_PG_ADMIN_URL="postgres://ci_admin@localhost:55432/postgres?host=$tmp"
  export TEST_PGHOST="$tmp"
  echo "started PostgreSQL from $pgbin for the database tests"
else
  [ -n "${TEST_PG_ADMIN_URL:-}" ] || echo "::warning::no PostgreSQL server binaries; database tests are skipped"
fi

npm test
npm run build
