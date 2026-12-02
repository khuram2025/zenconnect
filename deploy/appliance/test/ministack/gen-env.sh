#!/usr/bin/env bash
# Fill .env from .env.example like the real stack: change-me becomes random, nothing is overwritten.
# Also make a per-install key in secrets/, like the real stack's secrets/ and certs/ directories.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
touch .env
while IFS= read -r line; do
  [[ "$line" =~ ^[A-Z_]+= ]] || continue
  key=${line%%=*}
  value=${line#*=}
  grep -q "^${key}=" .env && continue
  case "$value" in
    change-me) value=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n') ;;
    auto) value=127.0.0.1 ;;
  esac
  printf '%s=%s\n' "$key" "$value" >> .env
done < .env.example
mkdir -p secrets/ca
[ -s secrets/ca/site.key ] || od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > secrets/ca/site.key
