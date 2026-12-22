# ADR 0028: Public API keys, callbacks and signed webhooks

- Status: Accepted (build plan task P3-13)
- Date: 2026-12-16
- Owner: `services/web-admin` (API keys, `/api/public`, developer portal, `api_keys` and
  `api_callback_requests`); `services/integrations` (webhook subscriptions and deliveries)
- Migration: `085_public_api_and_webhooks.sql`
- Builds on: ADR 0003 (events, problem documents), ADR 0023 section 11 (egress guard), ADR 0027 (audit log)

## Context

The deck promises that a company's own systems can work with ZenConnect: ask for a customer to be called
back from a web form or a CRM, and hear about what happens. The plan's done-when: an outside script creates
a callback and receives a signed webhook; a revoked key stops working within 60 seconds; the portal is
generated from the same OpenAPI files that CI tests.

Service JWTs (ADR 0003, 0025) are for ZenConnect's own services and expire in minutes; a company's script
needs a long-lived credential it can be given, limited and taken away.

## Decision

### 1. API keys

- A key is `zck_<prefix>_<secret>`: 12 lower-case characters that find it, and 32 random bytes (base64url).
  Only the SHA-256 of the secret is stored; the key is shown once. Administrators and developers create,
  rename, re-limit and revoke keys in Integrations > API & webhooks (`/api/v1/tenants/:tid/api-keys`),
  each change audited (`api_key.*`).
- Scopes `<area>:read|write` (`callbacks:read`, `callbacks:write`; write implies read). Each key has its
  own limit per minute (default 120, fixed one-minute windows, 429 with `Retry-After` and
  `X-RateLimit-*` headers) and an optional expiry.
- Keys are found before the company is known, so the lookup is `api_key_lookup(prefix)`, a SECURITY
  DEFINER function owned by `zen_definer` with column grants only; it returns the hash, never a secret.
  Lookups are cached for at most 30 s, so a revoked or expired key stops on every instance within 30 s
  (at once on the instance that revoked it). `last_used_at` is written at most once a minute per key.
- The public API takes no cookie and no CSRF header, and never answers CORS preflights, so a browser on
  another site cannot use it with a key it does not hold.

### 2. Public API v1

- `/api/public/v1`: `GET /me`, `POST /callbacks` (idempotent on `external_ref`), `GET /callbacks`
  (keyset paging), `GET /callbacks/{id}`, `POST /callbacks/{id}/cancel`. Errors are RFC 9457 problems.
- Creating or cancelling publishes `zc.<tid>.callback.requested|cancelled` (stream `ZC_CALLBACK`, created by
  web-admin if missing) and appends `api.callback.*` to `audit_log` with no user and the key id.
- Versions: in the path. Within v1 fields and endpoints are only added; a breaking change becomes `/v2`,
  and v1 stays for at least 12 months. Every answer carries `ZenConnect-Api-Version: 1`.
- The ACD does not yet place the callback; the request and its webhook are the contract it will consume.

Reading people, queues and calls was added in API 1.1, and an address for outside AI tools: ADR 0037.

### 3. One OpenAPI file for the API, the portal and the tests

`services/web-admin/openapi-public.json` describes v1 and the webhook events (OpenAPI 3.1 `webhooks`).
`ci/check-contracts.sh` lints it with the service specs. `server/scripts/gen-public-spec.mjs` copies it into
the server (`spec.gen.ts`); the server serves it at `/api/public/v1/openapi.json` and renders the developer
portal at `/api/public/docs` from it (plain HTML, no scripts, works offline). `test/public-api.test.ts`
fails when the copy is stale, when a route and the spec differ, or when an answer does not match the
documented schema.

### 4. Signed webhooks (integrations)

- Administrators subscribe URLs to event types (callbacks, calls, AI writes waiting for a system, connection
  status, test). The signing secret (`whsec_` + 32 bytes) is shown once and stored AES-GCM encrypted.
- Deliveries follow Standard Webhooks: `webhook-id` (the event id), `webhook-timestamp`,
  `webhook-signature: v1,<base64 HMAC-SHA256(id.timestamp.body)>`. The body is the CloudEvents envelope.
- Retries after 10 s, 30 s, 2 min, 10 min, 30 min, then hourly for 24 hours; a 4xx other than 408 and 429
  stops at once. One delivery per subscription and event (`UNIQUE (subscription_id, event_id)`), so
  redelivery from the bus does not send twice. Payloads are kept until delivered or given up; rows are
  purged after 7 days.
- Targets pass the company's egress guard (ADR 0023 section 11): internal receivers must be on the allowed list.
- Statistics per subscription for 24 hours: delivered, failed, retrying, average and p95 answer time,
  last status; a delivery log with redeliver and a test button.

## Consequences

- Companies can wire ZenConnect into their own systems without a ZenConnect engineer.
- A leaked key is limited to its scopes, its company and its limit, and can be revoked in seconds.
- The portal cannot drift from the API: CI fails first.
- One more stream (`ZC_CALLBACK`) and two background loops in integrations (webhook deliveries, purge).

## Test

`tests/phase3b_test.sh` (make test-phase3b) on the running stack: the portal and OpenAPI document, a
callback from curl with a key, a receiver on the host that verifies the signature, a retry with the same
`external_ref`, scopes and company isolation, a key limited to 2 a minute, the delivery statistics and a
revoked key refused within 60 s.
