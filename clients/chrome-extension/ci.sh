#!/usr/bin/env bash
# CI hook for clients/chrome-extension (see ci/README.md): typecheck, unit tests, build, package,
# then the end-to-end test: the built extension in real Chromium against a real Kamailio SIP
# server with far-end WebRTC phones (test/e2e/run.mjs).
set -euo pipefail
cd "$(dirname "$0")"

npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
node scripts/package.mjs

if ! command -v kamailio >/dev/null || ! ls /usr/lib/*/kamailio/modules/websocket.so >/dev/null 2>&1; then
  if [ "${CI:-}" = "true" ] && command -v sudo >/dev/null; then
    sudo apt-get update -q
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
      kamailio kamailio-websocket-modules kamailio-tls-modules
    # The package starts a system Kamailio on 5060; the test runs its own.
    sudo systemctl stop kamailio 2>/dev/null || true
  else
    echo "::warning::Kamailio (with websocket and tls modules) is not installed; skipping the end-to-end test"
    exit 0
  fi
fi

if [ "${CI:-}" = "true" ] && [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  npx playwright install --with-deps chromium
fi
npm run e2e
# The popup agent features (People, Voicemail, Queue, sign-in by extension) against the API stand-in.
node test/e2e/popup-features.mjs
# Presence and team chat (People, status, chats) against the API stand-in with the collab stand-in.
node test/e2e/collab-features.mjs
# The same features against the real services/collab (throw-away PostgreSQL + the Go service);
# skips by itself without Go or the PostgreSQL server binaries.
node test/e2e/collab-real.mjs
