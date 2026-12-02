#!/usr/bin/env bash
# Create or complete deploy/compose/.env from .env.example:
#  - "change-me" values become random secrets
#  - "auto" for SIP_IP becomes the host's primary IPv4 address
# Existing keys in .env are never changed; missing keys are appended.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
touch .env
chmod 600 .env

added=0
while IFS= read -r line; do
  [[ "$line" =~ ^[A-Z_]+= ]] || continue
  key=${line%%=*}
  value=${line#*=}
  grep -q "^${key}=" .env && continue
  case "$value" in
    change-me) value=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))') ;;
    auto)      value=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}') ;;
  esac
  printf '%s=%s\n' "$key" "$value" >> .env
  added=$((added + 1))
done < .env.example
echo "deploy/compose/.env: $added variable(s) added"
