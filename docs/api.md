# ZenConnect APIs

Build plan task P6-14. Two kinds of API:

## Public API (for your own systems)

- **What**: `/api/public/v1` on the console's address: read people, queues and calls, request and cancel
  callbacks, plus signed webhooks for events. Design: [ADR 0028](adr/0028-public-api-and-webhooks.md) and
  [ADR 0174](adr/0174-wider-public-api-and-outside-ai-tools.md).
- **Guide**: [partner-guide.md](partner-guide.md), for companies connecting their product.
- **Keys**: company admins and developers create keys in **Integrations > API & webhooks**. A key is shown
  once; give it only the scopes it needs (`directory:read`, `queues:read`, `calls:read`, `callbacks:read`, `callbacks:write`) and an expiry.
- **Reference**: the appliance serves the developer portal at `/api/public/docs` and the OpenAPI file at
  `/api/public/v1/openapi.json` (source: `services/web-admin/openapi-public.json`). Both work offline.
- **Stability**: within v1 fields and endpoints are only added; a breaking change becomes `/v2` and v1 stays
  for at least 12 months. Every answer carries `ZenConnect-Api-Version: 1`.

## Outside AI tools (MCP)

- **What**: `/api/public/mcp` on the console's address, for AI tools that speak the open Model Context Protocol:
  queues, call totals and colleagues, and if allowed the call list and callbacks.
- **Approval**: a company administrator approves each tool in **Integrations > API & webhooks > Outside AI tools**
  and chooses what it may do. It gets its own key. Design: [ADR 0174](adr/0174-wider-public-api-and-outside-ai-tools.md).
- **Sign-in with OAuth**: for AI tools that take no key, such as ChatGPT. Off until an administrator switches on
  **Sign-in for AI tools** there and lists the maker. It needs `ZC_PUBLIC_URL` to be the server's https address on the
  internet, and the server must be able to read the maker's address. Design:
  [ADR 0175](adr/0175-ai-tools-sign-in-with-oauth.md).

## Directory sync (SCIM 2.0)

- **What**: `/api/public/scim/v2` on the console's address: Microsoft Entra ID, Okta or another SCIM 2.0 client
  adds, changes and disables people (`/Users`) and keeps groups (`/Groups`); groups can set roles. Discovery at
  `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`.
- **Auth**: `Authorization: Bearer <API key>` with the scope `directory:write` (Developers > API keys); the key's
  per-minute limit applies. In Entra ID: tenant URL = that address, secret token = the key.
- **Rules**: Sign-in and access > "Directory sync" (`GET/PUT /api/v1/tenants/{tid}/directory-sync`). Behaviour,
  limits and safety rules: ADR 0035 section 13.

## Service APIs (between ZenConnect's own services)

Each service describes its REST API in OpenAPI 3.1. These are internal: they take short-lived service or
user tokens ([ADR 0025](adr/0025-service-identity.md)), not public API keys, and may change between
releases. `ci/check-contracts.sh` lints every file on each change.

| Service | What it does | API |
|---------|--------------|-----|
| web-admin | console, sign-in, users, live views, public API | [openapi.yaml](../services/web-admin/openapi.yaml) |
| acd | queues, routing, agent state | [openapi.yaml](../services/acd/openapi.yaml) |
| ai-gateway | every model call, AI settings, permissions, usage | [openapi.yaml](../services/ai-gateway/openapi.yaml) |
| voice-agent | AI voice agent sessions, test calls | [openapi.yaml](../services/voice-agent/openapi.yaml) |
| conv-intel | transcripts, copilot, translation, summaries, QA, knowledge | [openapi.yaml](../services/conv-intel/openapi.yaml) |
| channels | web chat, WhatsApp, SMS, e-mail, reminders | [openapi.yaml](../services/channels/openapi.yaml) |
| integrations | CRM and business-system connectors, actions, webhooks | [openapi.yaml](../services/integrations/openapi.yaml) |
| dialer | outbound campaigns | [openapi.yaml](../services/dialer/openapi.yaml) |
| ivr-studio | IVR flows | [openapi.yaml](../services/ivr-studio/openapi.yaml) |
| reporting | reports and analytics | [openapi.yaml](../services/reporting/openapi.yaml) |
| recordings | recording policy and files | [openapi.yaml](../services/recordings/openapi.yaml) |
| collab | presence and team chat | [openapi.yaml](../services/collab/openapi.yaml) |
| device-provisioning | desk phone set-up | [openapi.yaml](../services/device-provisioning/openapi.yaml) |
| ops | health, alerts, backups status, licence | [openapi.yaml](../services/ops/openapi.yaml) |

Events between services use NATS subjects `zc.<company>.<domain>.<event>` with a CloudEvents envelope
([ADR 0003](adr/0003-service-contracts.md)); each service's ADR lists its events.
