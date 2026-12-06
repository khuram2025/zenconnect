# ai-gateway

Every AI call in ZenConnect goes through this service. It gives the voice and
chat agents, the IVR studio and the copilots one API over many model
providers, and it enforces guardrails that sit **outside the model**, so a
tricked or jailbroken model still cannot leak card numbers or run a forbidden
action.

Go 1.26, one static binary (about 20 MB, about 14 MB of RAM when idle). Dev port 8091 (ADR 0003).

## What it does

| Area | What is built |
|------|---------------|
| Providers | Claude (official Anthropic Go SDK), any OpenAI-compatible server (OpenAI, Azure OpenAI, vLLM, Ollama, llama.cpp, TGI, NVIDIA NIM, Groq, DeepSeek, Mistral, xAI), Google Gemini, and an offline mock. One `Provider` interface (`internal/ai`), complete and streaming. |
| Local / sovereign AI | Each provider is `local` or `cloud`. A tenant with `on_prem_only` never reaches a cloud provider: those targets are skipped, not tried. |
| Routing | Per tenant, named routes (`default`, `voice-fast`, `ivr-author`, ...) are ordered failover chains with per-target model and options (e.g. Claude `effort: low`). Attempt timeout, first-token timeout for streams, circuit breaker per provider (3 failures, 30 s cooldown, one probe), and a deterministic `fallback` (`human_queue`, `dtmf_menu`) returned when every target fails. A stream never fails over after text was sent. |
| Provider state | Claude thinking blocks and Gemini thought signatures come back as opaque `provider_state` on the assistant turn; callers pass it back unchanged and the same provider gets its native turn replayed. |
| Redaction | Cards (Luhn), IBANs (mod-97), national IDs (UAE Emirates ID, Saudi ID with checksum, Pakistani CNIC), emails, phone numbers. Arabic-Indic and Urdu digits are recognised. Categories are configured separately for cloud and local models (default: card, IBAN, national ID before cloud; card before local). Audit events are always redacted for every category. |
| Injection filter | English and Arabic patterns, robust to zero-width characters and Arabic diacritics. Tool outputs are always wrapped as `<tool_output>` data; outputs that try to instruct the model are withheld (`injection: block`) or only counted (`flag`). |
| Topic limits | Per-tenant deny list (English and Arabic). A match returns the tenant's refusal without calling a model. |
| Tool policy engine | Deterministic, outside the model (`internal/policy`). Per tool: JSON Schema for arguments (unsupported keywords are rejected at load, so nothing is silently unenforced), baseline effect, rules with `when` / `require` conditions over `args`, `facts` and `conversation`, effects `allow < confirm < approve < deny`, approver roles, and per-conversation call limits. Unknown tools are denied and are not even offered to the model. Duplicate JSON keys and trailing data are rejected, and the canonical checked arguments are returned for execution. |
| Limits and metering | Monthly budget per tenant, max cost and max turns per conversation, max output tokens; token and cost metering from a price table. |
| Auth | EdDSA service JWTs from web-admin (ADR 0003): issuer, audience `ai-gateway`, at most 5-minute lifetime, tenant in token must match the path (platform admins excepted), role checks per endpoint. JWKS fetched and cached 10 minutes. |
| Events | CloudEvents 1.0 on NATS JetStream stream `ZC_AI` (created on start): `zc.<tid>.ai.turn.completed`, `turn.failed`, `tool_call.decided`, `limit.reached`. `Nats-Msg-Id` = event id. Without `NATS_URL`, events go to the log. |

## How the call runtime uses it

The media path (FreeSWITCH, STT/TTS, turn-taking) is outside this service.
Whatever runs the conversation calls the gateway per turn:

1. `POST /api/v1/tenants/{tid}/ai/chat` with the conversation so far, the
   tools, `route` (e.g. `voice-fast` with `stream: true`), and `context`
   (verified facts about the caller). Each proposed tool call comes back with
   a `policy` verdict: `allow`, `needs_confirmation`, `needs_approval` or `deny`.
2. Before running a tool: `POST /api/v1/tenants/{tid}/ai/tool_authorizations`
   with the call and the **current** context (caller confirmation, supervisor
   approvals). Execute only on `allow`, with `policy.arguments`.
3. If chat returns 429 or 503, do what `fallback` says (human queue or DTMF
   menu); never leave the caller in silence.

`context` must come from systems the runtime trusts (identity checks, the
caller's DTMF "1 to confirm", a supervisor's click), never from model output.
That separation is what makes the guarantee hold.

### Example: refund policy (from `config/policy.dev.json`)

| Situation | Decision |
|-----------|----------|
| Caller identity not verified | deny |
| Refund of 50, verified | needs_confirmation, then allow once the caller confirms |
| Refund of 250 without OTP | deny |
| Refund of 250 with OTP | needs_approval (supervisor), then allow |
| Refund of 2,000, whatever the context | deny (finance team) |
| `{"amount": 50, "approved": true}` or `{"amount": 5000, "amount": 1}` | deny (schema / ambiguous JSON) |
| `take_payment` | deny: card payments go through the PCI DTMF-masked flow |

## Keys and models from the admin console (ADR 0016)

Company admins (`/<company short name>/ai`, e.g. `/acme/ai` in the web console) and site admins (`/platform/ai`) add provider
keys (OpenRouter, OpenAI, Anthropic, Gemini, Azure OpenAI, Mistral, Groq, DeepSeek, xAI, any
OpenAI-compatible server, Deepgram, ElevenLabs), test them, and pick a model per task. Tasks are
the route names callers already send (`voice-fast`, `copilot`, `call-summary`, ...), so no caller
changes. Order for a call: the company's picks, then the site's defaults (unless the company turned
that off), then this policy file's chain. Keys are AES-256-GCM encrypted in PostgreSQL
(`ai_credentials`, migration 019) with `AI_GATEWAY_SECRETS_KEYS`, never returned or logged.
`internal/catalog/catalog.json` holds the researched model recommendations per task (with
sources and the date); refresh it when models change.

Without `DATABASE_URL` all of this is off and the policy file decides, as before.

## Run it

```sh
cd services/ai-gateway
go test ./...                                   # unit + end-to-end tests (mock providers)
go run ./cmd/devtoken -init dev-keys            # dev signing key + jwks.json (git-ignored)
AUTH_JWKS_FILE=dev-keys/jwks.json AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 go run ./cmd/ai-gateway

TID=6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f
TOK=$(go run ./cmd/devtoken -keys dev-keys -tid $TID -sub service:agent-runtime)
curl -s localhost:8091/api/v1/tenants/$TID/ai/chat -H "Authorization: Bearer $TOK" \
  -d '{"messages":[{"role":"user","content":"hello"}]}'
```

With no API keys set, Claude/OpenAI/Gemini are disabled, the local vLLM
target is tried (and fails if nothing listens on :8000) and the local mock
answers. The mock gives fake answers, so it only runs with
`AI_GATEWAY_ENABLE_MOCK_PROVIDER=1` (dev and CI). Without that flag, and with no
working provider, chat answers 503 `providers_unavailable` with its `fallback`,
so an installation never serves fake AI text. The `attempts` array in every response shows that chain. Add keys to
`.env` (see `.env.example`) when they are issued; nothing else changes.

Settings tests start a throwaway PostgreSQL from the server binaries on the machine (or use
`AI_GATEWAY_TEST_PG_ADMIN_URL`) and skip when there are none.

Real-NATS test: `NATS_TEST_URL=nats://127.0.0.1:4222 NATS_TEST_USER=... NATS_TEST_PASSWORD=... go test ./internal/events/`.

## Configuration

`AI_GATEWAY_POLICY_FILE` (JSON, unknown fields rejected) holds providers,
prices and per-tenant policy. API keys are never in it: each provider names
its environment variable (`api_key_env`). A `"default"` tenant entry applies
to any tenant without its own; production should list tenants explicitly.
Environment variables are in `.env.example`; the HTTP API is in `openapi.yaml`.

## Not done yet

- Speech: streaming STT/TTS and speech-to-speech adapters (plan task 3.2).
- Durable usage counters (they are in memory and published as events; a
  Postgres store via a numbered migration is next), BYOK per tenant, and
  loading tenant policy from web-admin instead of a file.
- Bedrock and Vertex auth for Claude and Gemini (API-key forms work today).
- OpenTelemetry traces per turn; response grounding checks; AI disclosure checks.
- An OPA/Rego backend for the policy engine, if customers want to bring
  their own policies; the native engine covers the plan's examples.
