#!/usr/bin/env bash
# Create deploy/compose/.env from .env.example, replacing every "change-me" with a random secret.
set -euo pipefail
cd "$(dirname "$0")"
if [ -f .env ]; then
  echo ".env already exists; leaving it unchanged"
  exit 0
fi
umask 077
while IFS= read -r line; do
  if [[ "$line" == *=change-me ]]; then
    secret=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
    printf '%s=%s\n' "${line%%=*}" "$secret"
  else
    printf '%s\n' "$line"
  fi
done < .env.example > .env
chmod 600 .env
echo "generated deploy/compose/.env with random secrets"
