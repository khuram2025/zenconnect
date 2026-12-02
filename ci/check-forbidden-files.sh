#!/usr/bin/env bash
# Fail if a file that must never be committed is tracked (for example added with `git add -f`):
# .env files (except .env.example), private keys and certificates, generated SIP credentials,
# appliance signing keys and backups.
set -euo pipefail
cd "$(dirname "$0")/.."

bad=$(git ls-files | grep -E '(^|/)\.env$|(^|/)[^/]*\.env$|\.(pem|key|p12|pfx|jks)$|(^|/)\.sip-credentials|(^|/)id_(rsa|ed25519|ecdsa)$|\.zcbackup$|(^|/)signing/.*private' \
      | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$bad" ]; then
  echo "::error::these files must not be committed (secrets live only in git-ignored files):"
  echo "$bad"
  exit 1
fi
echo "no forbidden files tracked"
