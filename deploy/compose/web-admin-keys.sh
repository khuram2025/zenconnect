#!/usr/bin/env bash
# web-admin secrets for the compose stack (idempotent; everything stays in the git-ignored secrets dir):
#   secrets/web-admin/jwt.key   Ed25519 private key web-admin signs service JWTs with (600)
#   secrets/web-admin.env       env_file for the web-admin container: JWT_PRIVATE_KEY_PEM and the
#                               first-start platform admin (ZC_BOOTSTRAP_ADMIN_*) (600)
#   secrets/web-admin-logins.txt  sign-in details for people (600); web-admin-seed.sh adds tenant users
#   secrets/livekit.env         LIVEKIT_KEYS for the meetings SFU; the same key goes into web-admin.env (600)
#   secrets/service-jwks.json   public keys the ACD and the dialer accept: web-admin's key plus the
#                               dev key from acd-dev-keys.sh, so test tokens keep working (644, public)
set -euo pipefail
cd "$(dirname "$0")"
umask 077
W=secrets/web-admin
mkdir -p "$W"
chmod 700 secrets "$W"
if [ ! -s "$W/jwt.key" ]; then
  openssl genpkey -algorithm ed25519 -out "$W/jwt.key" 2>/dev/null
  echo "created web-admin JWT signing key"
fi
chmod 600 "$W/jwt.key"

LOGINS=secrets/web-admin-logins.txt
ENVF=secrets/web-admin.env
if [ ! -s "$ENVF" ]; then
  pw=$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 20)
  {
    printf 'JWT_PRIVATE_KEY_PEM=%s\n' "$(awk 'NF {printf "%s\\n", $0}' "$W/jwt.key")"
    printf 'ZC_BOOTSTRAP_ADMIN_EMAIL=admin@zenconnect.local\n'
    printf 'ZC_BOOTSTRAP_ADMIN_PASSWORD=%s\n' "$pw"
  } > "$ENVF"
  {
    echo "# ZenConnect web console sign-ins (dev VM only; never commit)"
    echo "platform admin   admin@zenconnect.local   $pw"
  } >> "$LOGINS"
  echo "created $ENVF and the platform admin login in $LOGINS"
fi
chmod 600 "$ENVF"

# Meetings (LiveKit): one API key "zenconnect" shared by the SFU (secrets/livekit.env) and web-admin.
LKENV=secrets/livekit.env
if [ ! -s "$LKENV" ]; then
  lks=$(head -c 48 /dev/urandom | base64 | tr -d '/+=\n' | head -c 48)
  printf 'LIVEKIT_KEYS=zenconnect: %s\n' "$lks" > "$LKENV"
  echo "created $LKENV"
fi
chmod 600 "$LKENV"
if ! grep -q '^LIVEKIT_API_SECRET=' "$ENVF"; then
  lks=$(sed -n 's/^LIVEKIT_KEYS=zenconnect: //p' "$LKENV")
  printf 'LIVEKIT_API_KEY=zenconnect\nLIVEKIT_API_SECRET=%s\n' "$lks" >> "$ENVF"
  echo "added the LiveKit API key to $ENVF"
fi
[ -f "$LOGINS" ] && chmod 600 "$LOGINS"

# JWKS the ACD and the dialer verify with: web-admin's public key (+ the dev key while tests mint with it)
python3 - "$W/jwt.key" secrets/acd-dev-keys/jwks.json secrets/service-jwks.json <<'PY'
import base64, hashlib, json, os, subprocess, sys
key, dev, out = sys.argv[1:4]
der = subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
x = base64.urlsafe_b64encode(der[-32:]).rstrip(b"=").decode()
kid = base64.urlsafe_b64encode(hashlib.sha256(x.encode()).digest()).rstrip(b"=").decode()[:16]  # as web-admin computes it
keys = [{"kty": "OKP", "crv": "Ed25519", "x": x, "kid": kid, "alg": "EdDSA", "use": "sig"}]
if os.path.exists(dev):
    keys += [k for k in json.load(open(dev)).get("keys", []) if k.get("kid") != kid]
tmp = out + ".tmp"
with open(tmp, "w") as f:
    json.dump({"keys": keys}, f)
os.chmod(tmp, 0o644)
os.replace(tmp, out)
PY
chmod 644 secrets/service-jwks.json
