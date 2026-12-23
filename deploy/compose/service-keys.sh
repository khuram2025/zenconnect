#!/usr/bin/env bash
# Encryption keys for the optional services (idempotent; git-ignored secrets dir, 600 files, never printed):
#   secrets/integrations.env  INTEGRATIONS_SECRET_KEYS (AES-256-GCM for connector credentials)
#   secrets/channels.env      CHANNELS_SECRET_KEYS (WhatsApp/email credentials), CHANNELS_VISITOR_KEY (web chat sessions)
#   secrets/ai-gateway.env    AI_GATEWAY_SECRETS_KEYS (AI provider keys saved in the console) and AI_GATEWAY_GRANT_KEY
#                             (hex Ed25519 seed that signs action grants, ADR 0023); its public JWKS is
#                             secrets/action-grant-jwks.json (644), mounted only into integrations
#   secrets/ai-gateway-callers/  public JWKS files of services that sign their own AI gateway tokens
#   secrets/{conv-intel,ivr-studio,reporting}.env and channels.env
#                             AI_GATEWAY_SIGNING_KEY/_KID: each service's own Ed25519 key (hex seed) for its 60 s
#                             AI gateway tokens (ADR 0025); public keys in secrets/ai-gateway-callers/<service>.json
#                             (644), accepted only for service:<service>. Rotate: ./service-keys.sh rotate <service>
#   secrets/voice-agent/      signing.seed (voice agent's Ed25519 seed for AI gateway and conv-intel speech tokens) and
#                             media.env (VOICE_MEDIA_SECRET); its public key goes into service-jwks.json, which the AI
#                             gateway and conv-intel both trust (a second copy in ai-gateway-callers/ would clash)
#   secrets/dialer/signing.seed  the dialer's Ed25519 seed for campaign results to the CRM (P4-14); public key in
#                             service-jwks.json as kid "dialer", bound to service:dialer by the AI gateway
#   secrets/recordings.env    RECORDING_KEYS (AES-256-GCM for call and screen recordings, docs/adr/0167)
#   secrets/trunk-secrets.env TRUNK_SECRET_KEYS (AES-256-GCM for trunk passwords in the database, docs/adr/0167)
#                             Both: "id:key,id:key"; the first encrypts. For a new key put it in front, keep the old one
#                             until the settings page shows that everything moved, then remove it.
# Losing these makes the stored credentials unreadable: back them up with the rest of secrets/.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
if [ "${1:-}" = rotate ] || [ "${1:-}" = retire ] || [ "${1:-}" = show ]; then
  case "${2:-}" in
    conv-intel) envf=secrets/conv-intel.env ;; channels) envf=secrets/channels.env ;;
    ivr-studio) envf=secrets/ivr-studio.env ;; reporting) envf=secrets/reporting.env ;;
    *) echo "usage: $0 rotate|retire|show conv-intel|channels|ivr-studio|reporting" >&2; exit 2 ;;
  esac
  exec python3 caller-keys.py "$1" "$2" "$envf"
fi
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
if [ ! -s secrets/recordings.env ]; then
  printf 'RECORDING_KEYS=k1:%s\n' "$(key)" > secrets/recordings.env
  echo "created secrets/recordings.env"
fi
if [ ! -s secrets/trunk-secrets.env ]; then
  printf 'TRUNK_SECRET_KEYS=k1:%s\n' "$(key)" > secrets/trunk-secrets.env
  echo "created secrets/trunk-secrets.env"
fi
chmod 600 secrets/recordings.env secrets/trunk-secrets.env
# Action grants (P0-07, ADR 0023). The public key goes to its own file, not service-jwks.json: a grant must never
# pass as a bearer token, and no other service key may sign a grant.
if ! grep -q '^AI_GATEWAY_GRANT_KEY=' secrets/ai-gateway.env; then
  der=$(openssl genpkey -algorithm ed25519 -outform DER 2>/dev/null | od -An -v -tx1 | tr -d ' \n')
  printf 'AI_GATEWAY_GRANT_KEY=%s\n' "${der: -64}" >> secrets/ai-gateway.env
  echo "added AI_GATEWAY_GRANT_KEY to secrets/ai-gateway.env"
fi
python3 - secrets/ai-gateway.env secrets/action-grant-jwks.json <<'PY'
import base64, json, os, subprocess, sys
src, out = sys.argv[1:3]
line = next(l for l in open(src) if l.startswith("AI_GATEWAY_GRANT_KEY="))
seed = bytes.fromhex(line.split("=", 1)[1].strip())
der = bytes.fromhex("302e020100300506032b657004220420") + seed  # PKCS#8 Ed25519 private key
pub = subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"], input=der, check=True,
                     capture_output=True).stdout[-32:]
x = base64.urlsafe_b64encode(pub).rstrip(b"=").decode()
tmp = out + ".tmp"
with open(tmp, "w") as f:
    json.dump({"keys": [{"kty": "OKP", "crv": "Ed25519", "x": x, "kid": "ai-gateway", "alg": "EdDSA", "use": "sig"}]}, f)
os.chmod(tmp, 0o644)
os.replace(tmp, out)
PY
mkdir -p secrets/ai-gateway-callers
chmod 755 secrets/ai-gateway-callers
chmod 600 secrets/integrations.env secrets/channels.env secrets/ai-gateway.env
# Services that sign their own short-lived AI gateway tokens (ADR 0025): key in the service's env file,
# public key in secrets/ai-gateway-callers/<service>.json, accepted for service:<service> only.
# Rotate with: ./service-keys.sh rotate <service>, restart it, then ./service-keys.sh retire <service>.
caller_env() {
  case "$1" in
    conv-intel) echo secrets/conv-intel.env ;;
    channels) echo secrets/channels.env ;;
    ivr-studio) echo secrets/ivr-studio.env ;;
    reporting) echo secrets/reporting.env ;;
    *) return 1 ;;
  esac
}
CALLER_SERVICES="conv-intel channels ivr-studio reporting"
for s in $CALLER_SERVICES; do
  python3 caller-keys.py ensure "$s" "$(caller_env "$s")"
  chmod 600 "$(caller_env "$s")"
  # the services that read it run as another user, and a restored backup leaves every site file at 600
  chmod 644 "secrets/ai-gateway-callers/$s.json"
done

# Voice agent (P0-10): its own signing key, trusted through service-jwks.json by the AI gateway and conv-intel.
# Run after web-admin-keys.sh, which rewrites service-jwks.json.
VA=secrets/voice-agent
mkdir -p "$VA"
chmod 700 "$VA"
if [ ! -s "$VA/signing.seed" ]; then
  der=$(openssl genpkey -algorithm ed25519 -outform DER 2>/dev/null | od -An -v -tx1 | tr -d ' \n')
  printf '%s\n' "${der: -64}" > "$VA/signing.seed"
  echo "created $VA/signing.seed"
fi
if [ ! -s "$VA/media.env" ]; then
  printf 'VOICE_MEDIA_SECRET=%s\n' "$(key)" > "$VA/media.env"
  echo "created $VA/media.env"
fi
chmod 600 "$VA/signing.seed" "$VA/media.env"   # the container runs as HOST_UID, the owner
rm -f secrets/ai-gateway-callers/voice-agent.json
# Dialer (P4-14): its own key for campaign results to the CRM (AI gateway grant + integrations), trusted the same
# way (service-jwks.json, bound to service:dialer by the AI gateway's AUTH_BOUND_KEYS).
DL=secrets/dialer
mkdir -p "$DL"
chmod 700 "$DL"
if [ ! -s "$DL/signing.seed" ]; then
  der=$(openssl genpkey -algorithm ed25519 -outform DER 2>/dev/null | od -An -v -tx1 | tr -d ' \n')
  printf '%s\n' "${der: -64}" > "$DL/signing.seed"
  echo "created $DL/signing.seed"
fi
chmod 600 "$DL/signing.seed"
share_key() {
python3 - "$1" secrets/service-jwks.json "$2" <<'PY'
import base64, json, os, subprocess, sys
src, shared, kid = sys.argv[1:4]
seed = bytes.fromhex(open(src).read().strip())
der = bytes.fromhex("302e020100300506032b657004220420") + seed  # PKCS#8 Ed25519 private key
pub = subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"], input=der, check=True,
                     capture_output=True).stdout[-32:]
jwk = {"kty": "OKP", "crv": "Ed25519", "x": base64.urlsafe_b64encode(pub).rstrip(b"=").decode(), "kid": kid,
       "alg": "EdDSA", "use": "sig"}


def write(path, doc):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(doc, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


if os.path.exists(shared):
    doc = json.load(open(shared))
    doc["keys"] = [k for k in doc.get("keys", []) if k.get("kid") != kid] + [jwk]
    write(shared, doc)
PY
}
share_key "$VA/signing.seed" voice-agent
share_key "$DL/signing.seed" dialer

# conv-intel's offline speech mock reads a test script from here (SPEECH_MOCK_SCRIPT); empty = placeholders.
mkdir -p secrets/speech-mock
chmod 755 secrets/speech-mock
