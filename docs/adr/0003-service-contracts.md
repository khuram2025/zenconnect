# ADR 0003: Service contracts (events, REST, auth, data access)

- Status: Accepted
- Date: 2026-12-02

## Context

Several services are now built in parallel (`services/web-admin`,
`services/ai-gateway`, `services/ivr-studio`, telephony in `deploy/compose`).
They need one way to publish events, expose HTTP APIs, authenticate callers and
touch tenant data, so they can be wired together later without rewrites.
This ADR is that contract. Change it only through a PR that updates this file.

## Decision

### 1. Repository and ownership

- Each service lives in `services/<name>/` with its own README, Dockerfile,
  `.env.example` and `openapi.yaml` (if it has an HTTP API).
- `deploy/compose/` and `tests/phaseN_*` belong to the telephony build. Other
  services change them only through small, additive PRs.
- Configuration comes from environment variables (ADR 0001). Secrets live only
  in a git-ignored `.env`; `.env.example` lists every variable with a dummy value.
- Every service exposes `GET /healthz` (process alive) and `GET /readyz`
  (dependencies reachable), unauthenticated, returning `{"status":"ok"}`.

### 2. NATS subjects

```
zc.<tenant_id>.<domain>.<event>
```

- `tenant_id` is the tenant's UUID from `tenants.id` (lower case, with dashes).
  Events that belong to no tenant use the literal `_platform`.
- `domain` is one lower-case word naming the owning area: `pbx`, `call`,
  `agent`, `queue`, `ivr`, `ai`, `admin`, `audit`, `integration` (ADR 0006),
  `voice` (AI voice agent sessions, ADR 0011), `dialer` (outbound campaigns,
  ADR 0012), `conversation` (chat, WhatsApp and email, ADR 0009), `insight`
  (ADR 0010), `collab` (presence and internal team chat, ADR 0015), `meeting`
  (meetings and video, ADR 0017), `recording` (call recordings, ADR 0021).
- `event` is one or more lower-case, dot-separated tokens, past tense for
  facts: `call.answered`, `extension.created`, `flow.published`,
  `agent.state_changed`. Use `snake_case` inside a token.
- Commands (request/reply) use `zc.<tenant_id>.<domain>.cmd.<action>`, for
  example `zc.<tid>.ivr.cmd.validate`. Replies use the standard NATS inbox.
- JetStream: one stream per domain, named `ZC_<DOMAIN>` (e.g. `ZC_CALL`),
  capturing the domain's event subjects. A stream must never capture `cmd`
  subjects: JetStream would answer the request with its own publish ack. Use
  `zc.*.<domain>.*` (or explicit event subjects), not `zc.*.<domain>.>`, when a
  domain also has commands (ADR 0005). The publishing service creates its stream
  idempotently at start-up. Consumers are durable and named `<service>-<purpose>`.
- Subscribers filter by tenant with the subject (`zc.<tid>.>`), never by
  reading the payload first.
- Credentials: `NATS_URL`, `NATS_APP_USER`, `NATS_APP_PASSWORD` from `.env`
  (per-service NKeys later).

### 3. Event envelope

Every message body is JSON in [CloudEvents 1.0](https://cloudevents.io)
structured mode, plus two extension attributes:

```json
{
  "specversion": "1.0",
  "id": "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10",
  "type": "zc.pbx.extension.created",
  "source": "service/web-admin",
  "time": "2026-12-02T19:30:00.123Z",
  "tenantid": "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f",
  "correlationid": "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b0f",
  "subject": "extension/1001",
  "datacontenttype": "application/json",
  "dataschema": "zc.pbx.extension.created/v1",
  "data": { "extension": "1001", "display_name": "Alice" }
}
```

- `id` is a UUIDv7 and is also sent as the `Nats-Msg-Id` header, so JetStream
  drops duplicates.
- `type` is `zc.<domain>.<event>` (the subject without the tenant).
- `tenantid` must equal the tenant in the subject; consumers reject mismatches.
- `correlationid` follows one call or user action across services; a service
  copies it from the event or request that caused its work (HTTP header
  `X-Correlation-Id`).
- `dataschema` versions the `data` shape. Adding optional fields keeps the
  version; removing or changing a field needs `/v2`, and the producer publishes
  both versions until consumers move.
- Never put secrets, passwords, HA1 hashes or full card numbers in an event.
  Personal data (caller numbers, transcripts, message text) is allowed only in
  the `call`, `ai`, `ivr`, `integration`, `voice`, `conversation` and `insight`
  domains, which have retention limits.

### 4. REST style

- Base path `/api/v1`. JSON in and out, `snake_case` field names (matching
  the database and events).
- Tenant-scoped resources sit under the tenant:
  `/api/v1/tenants/{tenant_id}/extensions/{id}`. The server checks that the
  caller belongs to that tenant (or is a platform admin) and sets the database
  tenant from the path, never from the body.
- IDs are UUIDs or database identities, returned as strings. Times are
  RFC 3339 in UTC.
- Lists: `GET ...?limit=50&cursor=<opaque>&q=<search>` returning
  `{"items": [...], "next_cursor": "..." | null}`. Maximum `limit` is 200.
- `POST` creates (201 + body), `PATCH` partially updates with JSON merge
  semantics, `DELETE` returns 204. `POST` accepts an optional
  `Idempotency-Key` header.
- Errors use RFC 9457 `application/problem+json`:
  `{"type": "https://zenconnect.dev/errors/<code>", "title": "...", "status": 409,
  "detail": "...", "code": "extension_exists", "errors": [{"field": "...", "message": "..."}]}`.
- Each service publishes `openapi.yaml` (OpenAPI 3.1) next to its code.

### 5. Authentication and authorisation

- **People** sign in to `web-admin`, which is the platform's identity provider
  for now. It keeps a server-side session and gives the browser only an
  `HttpOnly; Secure; SameSite=Strict` cookie (`zc_session`). Passwords are
  hashed with Argon2id. State-changing requests also need the
  `X-Requested-With: zenconnect` header (CSRF defence in depth). Later, OIDC/SAML
  (Keycloak or the customer's IdP) replaces the local login without changing the
  token claims below.
- **Service calls** carry `Authorization: Bearer <JWT>`:
  - signed with EdDSA (Ed25519) by `web-admin`; public keys at
    `GET /api/v1/auth/jwks.json`; services cache the JWKS for 10 minutes;
  - claims: `iss` = `zenconnect`, `sub` = user id or `service:<name>`,
    `aud` = target service name, `tid` = tenant UUID (absent for platform-only
    calls), `roles` = array, `exp` at most 5 minutes after `iat`, `jti`;
    optional `ext` = the user's own extension number when they have one, so a
    service can refuse agent actions for any other extension;
  - the browser never holds these tokens; `web-admin` mints one per
    downstream call on behalf of the signed-in user (backend-for-frontend).
- **Roles** (one set across services):

  | Role | Scope | Can |
  |------|-------|-----|
  | `platform_admin` | all tenants | create tenants, manage any tenant |
  | `tenant_admin` | one tenant | users, extensions, queues, IVR, AI settings |
  | `supervisor` | one tenant | wallboard, monitor/whisper/barge, agent state |
  | `agent` | one tenant | agent desktop, own state and calls |
  | `developer` | one tenant | API keys, webhooks, flow drafts |

  A service checks the role it needs, then the tenant, on every request.

### 6. Data access

- Services connect to PostgreSQL as `zen_app` (or a narrower role of their
  own), never as the owner. Tenant tables have `tenant_id` and `ENABLE` +
  `FORCE ROW LEVEL SECURITY` on `app_current_tenant()`.
- Every tenant-scoped query runs inside a transaction that starts with
  `SELECT set_config('app.tenant_id', $1, true)` (transaction-local), so pooled
  connections never leak a tenant. Session-level `SET app.tenant_id` is not
  allowed in services.
- Schema changes are new numbered files in `deploy/compose/migrations/`
  (`NNN_<what>.sql`, applied by `migrate.sh`); never edit an applied file.
  `initdb/` is first-boot only. Each migration states which service owns the
  tables it creates.
- Telephony owns `tenants`, `sip_subscribers` and `cdrs`. Other services read
  them and change them only through the owner's API or an agreed role; they do
  not create parallel tenant, extension or user tables.

### 7. Ports (dev)

| Service | Port |
|---------|------|
| web phone (telephony) | 8080 |
| web-admin | 8090 |
| ai-gateway | 8091 |
| ivr-studio | 8092 |
| acd | 8093 |
| device-provisioning (admin API) | 8094 |
| integrations | 8095 |
| device-provisioning (phones, HTTPS configs) | 8096 |
| device-provisioning (phones, plain HTTP bootstrap, never secrets) | 8097 |
| pbx-provisioner (health only, 127.0.0.1) | 8098 |
| pbx-control (health only, 127.0.0.1) | 8099 |
| channels (chat, WhatsApp, email) | 8100 |
| voice-agent (AI calls, media WebSocket) | 8101 |
| conv-intel (API, media and STT WebSockets) | 8102 |
| reporting | 8104 |
| dialer (outbound campaigns) | 8105 |
| collab (presence and team chat) | 8107 |
| recordings (recording policy, index, legal hold, retention) | 8108 |
| livekit (meetings SFU; 7881/tcp, 7882/udp media) | 7880 |

Dev data stores stay on `127.0.0.1` (ADR 0001).

## Consequences

- Services can be built and tested alone with a stub JWT issuer and a local
  NATS, then joined without changing payloads.
- CloudEvents keeps the door open to Kafka or webhooks later: the same envelope
  goes out on any transport.
- `web-admin` is on the critical path for authentication until an external
  IdP is added; it must stay small and highly available.
