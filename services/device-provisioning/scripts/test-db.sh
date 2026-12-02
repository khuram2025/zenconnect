#!/usr/bin/env bash
# Start a throwaway PostgreSQL (16+) for the integration tests, load the real
# schema (initdb 001 + every migration, as migrate.sh would), and print the
# environment the tests need. No Docker required; stop it with `stop`.
#
#   eval "$(scripts/test-db.sh start)"   # exports PROV_TEST_DATABASE_URL etc.
#   go test ./...
#   scripts/test-db.sh stop
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
dir=${PROV_TEST_PGDIR:-/tmp/zc-prov-testdb}
port=${PROV_TEST_PGPORT:-55432}
bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)
[ -n "$bin" ] || bin=$(dirname "$(command -v initdb)")
run() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }

case "${1:-start}" in
stop)
  run "$bin/pg_ctl" -D "$dir/data" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$dir"
  exit 0 ;;
start) ;;
*) echo "usage: $0 start|stop" >&2; exit 2 ;;
esac

"$0" stop
mkdir -p "$dir"
[ "$(id -u)" = 0 ] && chown postgres "$dir"
run "$bin/initdb" -D "$dir/data" -U zen_admin --auth=trust >/dev/null
run "$bin/pg_ctl" -D "$dir/data" -o "-p $port -k $dir -c listen_addresses=''" -l "$dir/log" -w start >/dev/null
psql_admin() { psql -h "$dir" -p "$port" -U zen_admin -v ON_ERROR_STOP=1 -qtAX "$@"; }
psql_admin -d postgres -c "CREATE DATABASE zenconnect" >/dev/null
psql_admin -d zenconnect -v app_user=zen_app -v app_pass=app-test -v db_name=zenconnect \
  -f "$repo/deploy/compose/initdb/sql/001_schema.sql" >/dev/null
for f in "$repo"/deploy/compose/migrations/*.sql; do
  { echo "BEGIN;"; cat "$f"; echo "COMMIT;"; } | psql_admin -d zenconnect >/dev/null
done
psql_admin -d zenconnect -c "ALTER ROLE zen_provision PASSWORD 'prov-test'" >/dev/null
echo "export PROV_TEST_DATABASE_URL='postgres://zen_provision:prov-test@/zenconnect?host=$dir&port=$port&sslmode=disable'"
echo "export PROV_TEST_ADMIN_URL='postgres://zen_admin@/zenconnect?host=$dir&port=$port&sslmode=disable'"
