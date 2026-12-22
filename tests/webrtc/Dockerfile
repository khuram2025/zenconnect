# Headless Chromium + playwright-core, used by the Phase 1 WebRTC check.
# Microsoft's Playwright image ships the matching Chromium build (installing Alpine's chromium
# package on the dev VM stalled repeatedly).
FROM mcr.microsoft.com/playwright:v1.52.0-noble
WORKDIR /t
RUN npm install --no-audit --no-fund playwright-core@1.52.0
COPY webrtc_call.mjs console_phone.mjs multi_call.mjs .
ENTRYPOINT ["node", "webrtc_call.mjs"]
