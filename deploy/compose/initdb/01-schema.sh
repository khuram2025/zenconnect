#!/bin/bash
# Runs once, on first start with an empty data volume (postgres image entrypoint).
# Passes the app role credentials from the environment into the SQL as psql variables.
set -euo pipefail
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$APP_DB_USER" -v app_pass="$APP_DB_PASSWORD" -v db_name="$POSTGRES_DB" \
  -f /docker-entrypoint-initdb.d/sql/001_schema.sql
