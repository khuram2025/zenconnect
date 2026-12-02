# Headless Chromium + playwright-core, used by the Phase 1 WebRTC check.
FROM node:22-alpine
RUN apk add --no-cache chromium
WORKDIR /t
RUN npm install --no-audit --no-fund playwright-core@1.52.0
COPY webrtc_call.mjs .
ENTRYPOINT ["node", "webrtc_call.mjs"]
