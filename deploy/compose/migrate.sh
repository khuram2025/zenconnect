#!/usr/bin/env bash
# Apply pending SQL migrations (deploy/compose/migrations/NNN_*.sql) in order, each in one
# transaction, then (re)set service-role passwords from .env. Safe to run repeatedly.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
DC=(docker compose -f docker-compose.yml)

psql_admin() {
  "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"
}

psql_admin -c "CREATE TABLE IF NOT EXISTS schema_migrations (
                 version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"

for f in migrations/*.sql; do
  v=$(basename "$f" .sql)
  if [ -z "$(psql_admin -c "SELECT 1 FROM schema_migrations WHERE version = '$v'")" ]; then
    echo "applying migration $v"
    { echo "BEGIN;"; cat "$f"; echo "INSERT INTO schema_migrations (version) VALUES ('$v');"; echo "COMMIT;"; } \
      | psql_admin >/dev/null
  fi
done

# Passwords go in through the container environment, not the command line.
"${DC[@]}" exec -T -e KP="$KAM_DB_PASSWORD" -e CP="$FS_CDR_DB_PASSWORD" -e PP="$PROVISION_DB_PASSWORD" \
  -e XP="$PBX_PROVISIONER_DB_PASSWORD" postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -v kp="$KP" -v cp="$CP" -v pp="$PP" -v xp="$XP"' >/dev/null <<'SQL'
ALTER ROLE zen_kamailio PASSWORD :'kp';
ALTER ROLE zen_cdr PASSWORD :'cp';
ALTER ROLE zen_provision PASSWORD :'pp';
ALTER ROLE zen_pbx_provisioner PASSWORD :'xp';
SQL
# The export role logs in only when exports are wanted (services/call-export): a password is set while
# CALL_EXPORT_DB_PASSWORD is in .env and removed again when it is taken out.
if [ -n "${CALL_EXPORT_DB_PASSWORD:-}" ]; then ep_sql="ALTER ROLE zen_call_export PASSWORD :'ep';"
else ep_sql="ALTER ROLE zen_call_export PASSWORD NULL;"; fi
echo "$ep_sql" | "${DC[@]}" exec -T -e EP="${CALL_EXPORT_DB_PASSWORD:-}" postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -v ep="$EP"' >/dev/null
echo "migrations up to date: $(psql_admin -c "SELECT string_agg(version, ', ' ORDER BY version) FROM schema_migrations")"
