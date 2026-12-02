#!/usr/bin/env bash
# Apply migrations/NNN_*.sql once each, like the real stack's migrate.sh.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
psql_() { docker compose -f docker-compose.yml exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
psql_ -c "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY)"
for f in migrations/*.sql; do
  v=$(basename "$f" .sql)
  if [ -z "$(psql_ -c "SELECT 1 FROM schema_migrations WHERE version = '$v'")" ]; then
    echo "applying $v"
    { echo "BEGIN;"; cat "$f"; echo "INSERT INTO schema_migrations VALUES ('$v'); COMMIT;"; } | psql_ >/dev/null
  fi
done
