# ADR 0016: AI provider keys and per-task model choices

Status: accepted (2026-12-05)
Owner: services/ai-gateway. Screens: services/web-admin (`/<company short name>/ai`, e.g. `/acme/ai`, `/platform/ai`).
Migration: `deploy/compose/migrations/019_ai_settings.sql`.

## Context

Until now the AI gateway took provider keys only from environment variables named in its
policy file, so every company on an installation shared the same keys and models, and nobody
could change them without a redeploy. Husnain asked (2026-12-05) for an admin screen where a
provider such as OpenRouter and its key are entered at company level, or assigned by the site
admin, with the latest recommended model for each job (live calls, transcripts, summaries,
quality scoring and so on).

## Decision

1. **The gateway owns keys.** Keys are saved through the gateway's API (proxied by web-admin's
   BFF) and stored in `ai_credentials`, AES-256-GCM encrypted with a master key that exists only
   in the gateway's environment (`AI_GATEWAY_SECRETS_KEYS`, `id:base64`, comma-separated for
   rotation; `service-keys.sh` creates it). The associated data is the row id and owner, so a
   ciphertext moved to another row or tenant does not decrypt. Only the last four characters are
   kept in clear for display. Keys never go back to a browser, never into logs or events, and
   provider error text is scrubbed of the key before it is stored or shown.
2. **Two levels.** `tenant_id NULL` rows are site (platform) keys. Site admins choose default
   models per task for every company (`ai_platform_settings`), share a key with all companies or
   grant it to some (`ai_tenant_settings.granted_credentials`), lock a company's AI
   (`managed_by = platform`) and allow or forbid company keys (`allow_own_keys`). Company admins
   add their own keys and choose models per task unless locked.
3. **Tasks are route names.** Each LLM task id is the gateway route other services already send
   (`voice-fast`, `default`, `chat-fast`, `copilot`, `call-summary`, `call-insights`, `qa-score`,
   `analytics`, `ivr-author`), so no caller changes. Speech tasks are `stt-live`, `stt-batch` and
   `tts`. A task holds up to three targets (main + two fallbacks), each a key + model id + options.
4. **Resolution order for a chat call:** the company's picks for the task, else its `default`
   task; then, unless the company turned `fallback_to_platform` off, the site's picks for the task
   (else its `default`), then the policy file's chain as before. With no picks anywhere the gateway
   behaves exactly as before. Picks are cached per tenant for 15 s and dropped on every change.
5. **Catalog.** `services/ai-gateway/internal/catalog/catalog.json` lists providers, models
   (ids per provider, list prices) and per-task recommendations, researched on its `as_of` date
   with sources. It is advice only; `GET /api/v1/ai/catalog` serves it to the console. It must be
   refreshed by hand as models change (tests check its internal consistency).
6. **Test connection** makes one free, read-only call (model list or key endpoint, never a
   completion) and stores the provider's model list for the model picker.
7. **SSRF guard.** Company keys may not point at private, loopback or link-local addresses
   (checked on the resolved IP at connect time, and on the target when an outbound proxy is used),
   must use https, and redirects are never followed. Site keys, and installations that set
   `AI_GATEWAY_ALLOW_PRIVATE_URLS=1` (an on-site appliance whose customer runs vLLM on the LAN),
   may use private addresses. Only self-hosted keys may be marked on-premises, which on-prem-only
   tenants need.
8. **Speech keys** are used by conv-intel (STT) and voice-agent (TTS), which call the providers
   themselves. They read the decrypted choice from
   `GET /api/v1/tenants/{tid}/ai/speech/{task}`, allowed only for service tokens with
   `sub` `service:conv-intel` or `service:voice-agent`; 404 `no_speech_settings` means "use your own
   configuration".
9. **Row-level security.** Tenant rows use `app_current_tenant()` as everywhere. Site rows and the
   cross-tenant list are visible only in a transaction that sets `app.ai_scope = 'platform'`, which
   the gateway does for site-admin requests and to read the site defaults a tenant falls back to.

## API (all under `/api/v1`, problem+json errors, ADR 0003)

| Method and path | Who |
|---|---|
| `GET ai/catalog` | anyone signed in |
| `GET, PUT tenants/{tid}/ai/settings` | company admin, site admin (site-only fields: `managed_by`, `allow_own_keys`, `granted_credentials`) |
| `GET, POST tenants/{tid}/ai/credentials`; `PATCH, DELETE …/{id}`; `POST …/{id}/test`; `GET …/{id}/models` | company admin (unless locked), site admin |
| `GET tenants/{tid}/ai/speech/{task}` | `service:conv-intel`, `service:voice-agent` |
| `GET, PUT ai/platform/settings`; `GET, POST ai/platform/credentials` and the same `{id}` routes | site admin |

web-admin's BFF forwards `ai/platform/*` for platform admins only, and adds `platform_admin` to
the token's roles when a platform admin acts in a tenant (`platformRole` in `SERVICES`).
Callers that sign their own gateway tokens put their public JWKS in
`deploy/compose/secrets/ai-gateway-callers/` (`AUTH_JWKS_DIR`).

## Consequences

- Usage is still metered in memory; durable usage per key is a follow-up.
- Prices for console-chosen models come from the catalog; the policy file's price table wins.
- Model quality, Arabic dialect handling and latency of the recommended models are not verified
  with real keys yet (none exist); the recommendations cite public benchmarks, several of them
  vendor-written.
