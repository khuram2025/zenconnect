# ADR 0025: Service identity for AI gateway calls

Status: accepted (build plan task P0-05, 2026-12-15)

## Context

Every model call goes through `services/ai-gateway`, which checks an EdDSA
JWT (ADR 0003: issuer `zenconnect`, audience `ai-gateway`, at most 5 minutes).
Web-admin signs tokens for people and forwards short tokens for the services
it fronts (reporting's "Ask your reports"). Services that call the gateway on
their own (conv-intel, the voice agent, the chat bot in channels, the IVR
builder in ivr-studio, reporting without a forwarded token) had no common
answer. Each README pointed at an `AI_GATEWAY_TOKEN` environment variable: one
long-lived shared secret. conv-intel and the voice agent already signed their
own tokens, but the gateway let any trusted key sign any subject, so one
service's key could act as another, or as a person.

## Decision

1. **Every service signs its own short-lived tokens.** Each call gets a fresh
   token: `sub=service:<name>`, `aud=ai-gateway`, `tid=<tenant>`, 60 seconds,
   random `jti`, signed with the service's own Ed25519 key. The voice agent
   keeps its cached 5-minute tokens, the gateway's maximum.
2. **A key signs for one subject only.** Public keys of these services live in
   `secrets/ai-gateway-callers/<service>.json`, one file per service. The
   gateway accepts a key from `<service>.json` only for
   `sub=service:<service>`. The voice agent's key is in the shared
   `service-jwks.json`, because conv-intel trusts it too; the gateway binds it
   with `AUTH_BOUND_KEYS=voice-agent=service:voice-agent`. Web-admin's key is
   not bound, because it signs for people.
3. **No static tokens.** `AI_GATEWAY_TOKEN` is removed from every service.
   A service with `AI_GATEWAY_URL` but no signing key refuses to start
   (channels, voice agent, ivr-studio) or logs that its model calls will be
   refused (conv-intel, which still works without AI).
4. **Rotation without downtime.** `deploy/compose/service-keys.sh rotate
   <service>` creates a new key with a new key id, publishes its public key
   next to the old one, and points the service's env file at it. Restart the
   service, then run `service-keys.sh retire <service>` to remove the old
   public key. The gateway re-reads the callers directory within about 10
   seconds of a change, so neither step restarts it. A file that does not parse
   is logged and the last good set stays in use.
5. **Audit.** `ai.turn.completed` and `ai.turn.failed` carry `caller`, the
   verified subject, so every model call can be traced to a service or person.

Keys are made by `service-keys.sh` (600 env files, 644 public JWKS, all in the
git-ignored `secrets/` directory):

| Service    | Private key (env file)        | Public keys                         |
|------------|-------------------------------|-------------------------------------|
| conv-intel | `secrets/conv-intel.env`      | `ai-gateway-callers/conv-intel.json` |
| channels   | `secrets/channels.env`        | `ai-gateway-callers/channels.json`   |
| ivr-studio | `secrets/ivr-studio.env`      | `ai-gateway-callers/ivr-studio.json` |
| reporting  | `secrets/reporting.env`       | `ai-gateway-callers/reporting.json`  |
| voice-agent| `secrets/voice-agent/signing.seed` | `service-jwks.json` (bound)     |

## Consequences

- The chat bot, the IVR builder and "Ask your reports" now reach the gateway
  in the compose stack; before, they were off there for lack of a token.
- The dev test key from `acd-dev-keys.sh` is still in `service-jwks.json` so
  the phase tests can mint tokens. It is a private key on the appliance's disk,
  not a shared token, but a release build must leave it out (Phase 6
  hardening).
- Rotating the voice agent's key means rewriting `service-jwks.json` and
  restarting the gateway and conv-intel; it is not covered by `rotate` yet.

## Test

`tests/phase1o_test.sh` on the appliance: each service's key is accepted for
its own subject and refused for another; wrong audience, an expired token and
a one-hour token are refused; channels, ivr-studio and reporting make real
gateway calls with their own tokens (seen as `caller` on `ai.turn.*`);
reporting's key is rotated and retired while the gateway keeps running; no
container has `AI_GATEWAY_TOKEN`.
