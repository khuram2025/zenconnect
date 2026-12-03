#!/usr/bin/env bash
# Encryption keys for the optional services (idempotent; git-ignored secrets dir, 600 files, never printed):
#   secrets/integrations.env  INTEGRATIONS_SECRET_KEYS (AES-256-GCM for connector credentials)
#   secrets/channels.env      CHANNELS_SECRET_KEYS (WhatsApp/email credentials), CHANNELS_VISITOR_KEY (web chat sessions)
# Losing these makes the stored credentials unreadable: back them up with the rest of secrets/.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p secrets
chmod 700 secrets
key() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }
if [ ! -s secrets/integrations.env ]; then
  printf 'INTEGRATIONS_SECRET_KEYS=k1:%s\n' "$(key)" > secrets/integrations.env
  echo "created secrets/integrations.env"
fi
if [ ! -s secrets/channels.env ]; then
  { printf 'CHANNELS_SECRET_KEYS=k1:%s\n' "$(key)"; printf 'CHANNELS_VISITOR_KEY=%s\n' "$(key)"; } > secrets/channels.env
  echo "created secrets/channels.env"
fi
chmod 600 secrets/integrations.env secrets/channels.env
