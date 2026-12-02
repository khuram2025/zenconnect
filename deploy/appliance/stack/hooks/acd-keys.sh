#!/usr/bin/env bash
# Appliance version of deploy/compose/acd-dev-keys.sh: creates the same files in
# secrets/acd-dev-keys (private.key, jwks.json, devtoken) but uses the devtoken binary shipped
# in the bundle instead of building it from services/acd with a Go container.
# Keys are made once per install and kept across updates and in backups (secrets/ is site data).
set -euo pipefail
cd "$(dirname "$0")/.."
K=secrets/acd-dev-keys
umask 077
mkdir -p "$K"
install -m 755 appliance-hooks/devtoken "$K/devtoken"
if [ ! -s "$K/jwks.json" ] || [ ! -s "$K/private.key" ]; then
  "$K/devtoken" -init "$K" >/dev/null
  echo "created ACD service JWT keys in $K"
fi
chmod 600 "$K/private.key"
chmod 644 "$K/jwks.json"
