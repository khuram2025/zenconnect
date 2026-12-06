#!/usr/bin/env bash
# Encryption keys for the optional services (idempotent; git-ignored secrets dir, 600 files, never printed):
#   secrets/integrations.env  INTEGRATIONS_SECRET_KEYS (AES-256-GCM for connector credentials)
#   secrets/channels.env      CHANNELS_SECRET_KEYS (WhatsApp/email credentials), CHANNELS_VISITOR_KEY (web chat sessions)
#   secrets/ai-gateway.env    AI_GATEWAY_SECRETS_KEYS (AI provider keys saved in the console)
#   secrets/ai-gateway-callers/  public JWKS files of services that sign their own AI gateway tokens
#   secrets/conv-intel.env    AI_GATEWAY_SIGNING_KEY: conv-intel's own Ed25519 key (hex seed) for calling the AI
#                             gateway; its public JWKS goes to secrets/ai-gateway-callers/conv-intel.json (644)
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
if [ ! -s secrets/ai-gateway.env ]; then
  printf 'AI_GATEWAY_SECRETS_KEYS=k1:%s\n' "$(key)" > secrets/ai-gateway.env
  echo "created secrets/ai-gateway.env"
fi
mkdir -p secrets/ai-gateway-callers
chmod 755 secrets/ai-gateway-callers
chmod 600 secrets/integrations.env secrets/channels.env secrets/ai-gateway.env
if [ ! -s secrets/conv-intel.env ]; then
  der=$(openssl genpkey -algorithm ed25519 -outform DER 2>/dev/null | od -An -v -tx1 | tr -d ' \n')
  printf 'AI_GATEWAY_SIGNING_KEY=%s\n' "${der: -64}" > secrets/conv-intel.env
  echo "created secrets/conv-intel.env"
fi
chmod 600 secrets/conv-intel.env
python3 - secrets/conv-intel.env secrets/ai-gateway-callers/conv-intel.json <<'PY'
import base64, json, os, subprocess, sys
src, out = sys.argv[1:3]
seed = bytes.fromhex(open(src).read().split("=", 1)[1].strip())
der = bytes.fromhex("302e020100300506032b657004220420") + seed  # PKCS#8 Ed25519 private key
pub = subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"], input=der, check=True,
                     capture_output=True).stdout[-32:]
x = base64.urlsafe_b64encode(pub).rstrip(b"=").decode()
tmp = out + ".tmp"
with open(tmp, "w") as f:
    json.dump({"keys": [{"kty": "OKP", "crv": "Ed25519", "x": x, "kid": "conv-intel", "alg": "EdDSA", "use": "sig"}]}, f)
os.chmod(tmp, 0o644)
os.replace(tmp, out)
PY
