#!/usr/bin/env bash
# Dev-only signing keys for service JWTs until web-admin's JWKS is in the stack (ADR 0003 §5).
# Builds services/acd's devtoken tool once and creates secrets/acd-dev-keys/{private.key,jwks.json}.
# The ACD container verifies tokens with jwks.json (AUTH_JWKS_FILE); tests mint short-lived tokens
# with secrets/acd-dev-keys/devtoken. Idempotent; everything stays in the git-ignored secrets dir.
set -euo pipefail
cd "$(dirname "$0")"
K=secrets/acd-dev-keys
mkdir -p "$K"
chmod 700 secrets "$K"
if [ ! -x "$K/devtoken" ] || [ ! -s "$K/jwks.json" ]; then
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go -e CGO_ENABLED=0 \
    -v "$PWD/../../services/acd:/src:ro" -v "$PWD/$K:/keys" -w /src golang:1.26-alpine \
    sh -c 'go build -o /keys/devtoken ./cmd/devtoken && cd /keys && ./devtoken -init /keys' >/dev/null
  echo "created dev JWT keys in $K"
fi
chmod 600 "$K/private.key"
chmod 644 "$K/jwks.json"
