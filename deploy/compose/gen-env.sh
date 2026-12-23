#!/usr/bin/env bash
# Create or complete deploy/compose/.env from .env.example:
#  - "change-me" values become random secrets
#  - "auto" for SIP_IP becomes the host's primary IPv4 address
#  - "host-uid" / "host-gid" become the uid/gid of the user running this script
#  - "b64key32" becomes 32 random bytes, base64 (AES-256 keys)
#  - "on-if-new" becomes "on" for a new install and "off" for an existing one (a change its operator switches on)
# Existing keys in .env are never changed; missing keys are appended.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
new=off
[ -s .env ] || new=on
touch .env
chmod 600 .env

added=0
while IFS= read -r line; do
  [[ "$line" =~ ^[A-Z_]+= ]] || continue
  key=${line%%=*}
  value=${line#*=}
  grep -q "^${key}=" .env && continue
  case "$value" in
    change-me) value=$(python3 -c 'import secrets; print(secrets.token_hex(24))') ;;
    host-uid)  value=$(id -u) ;;
    host-gid)  value=$(id -g) ;;
    auto)      value=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}') ;;
    on-if-new) value=$new ;;
    b64key32)  value=$(python3 -c 'import os, base64; print(base64.b64encode(os.urandom(32)).decode())') ;;
  esac
  printf '%s=%s\n' "$key" "$value" >> .env
  added=$((added + 1))
done < .env.example
echo "deploy/compose/.env: $added variable(s) added"
