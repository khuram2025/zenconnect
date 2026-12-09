# ivr-studio

Prompt-to-IVR studio for ZenConnect. An admin describes a call flow in plain
language, gets a complete draft with test calls, edits it on a visual canvas,
runs simulated calls, and publishes a version only after the validator and the
flow's own tests pass. Versions are immutable; rolling back is publishing an
older one.

This service does **not** run calls. The phone system's IVR runtime
(pbx-control) runs published flows; it reads them through
`ivr_published_flow()` (see [`docs/flow-format.md`](docs/flow-format.md#running-a-flow-call-runtime)).

| Part | Where |
|------|-------|
| Flow format `zenconnect.ivr/v1` | [`docs/flow-format.md`](docs/flow-format.md), [`schema/flow.v1.schema.json`](schema/flow.v1.schema.json), `src/flow/types.ts` |
| Validator (publish gate) | `src/validator/` |
| Simulator, flow tests, coverage | `src/simulator/` |
| Prompt-to-flow | `src/generator/` (rules-based `mock`, AI gateway client) |
| Version diff | `src/flow/diff.ts` |
| Storage | `src/store/` (memory, PostgreSQL), `deploy/compose/migrations/004_ivr_flows.sql` |
| HTTP API | `src/server.ts`, [`openapi.yaml`](openapi.yaml) |
| Visual builder | `web/` (served at `/studio/`) |
| Shared business hours, holidays, override switch | `src/flow/schedule.ts`, `/ivr/schedules`, migration `018_ivr_schedules.sql` |
| Public-holiday suggestions (AE, SA, QA, KW, BH, OM, PK, EG, US, GB) | `src/holidays/` |
| Recorded prompts (WAV) | `/ivr/prompts`, `src/audio/wav.ts` |
| What the call runtime runs | `ivr_published_flow()` (SQL) and `GET .../flows/{id}/runtime` |

## What the validator blocks

A version with any error cannot be published.

- **Dead ends**: a missing `next` / `on_failure` / `on_error` / `else`, or one that points at a node that does not exist.
- **No way out**: a node or loop from which no path reaches a hangup, route or transfer.
- **Infinite loops**: a loop that never waits for the caller (e.g. HTTP retry loops). Caller-driven loops such as "press 9 to hear the menu again" are fine.
- **Missing timeout or error paths**: every collect, route, transfer, AI agent and HTTP node must have one, and every timeout and attempt count must be in range.
- **Emergency bypass**: the flow must carry the emergency numbers from the tenant's country pack and a dialable destination. Emergency numbers dialled at any prompt, or an AI agent's `emergency` outcome, skip the IVR.
- **PCI**: digits marked `sensitive` (card number, CVV, PIN) are never read back, never given to an AI agent, never put in a URL, and only sent over https.
- **Translations**: every prompt has text or audio in every flow language.

Warnings (shown, not blocking): unreachable nodes, unknown queues/extensions/agent profiles (when the tenant's lists are passed), undefined variables, audio before answer, and menu keys that start an emergency number.

Publishing also runs the flow's stored `tests` through the simulator; any failure blocks it.

## Digital receptionist by chat

`POST .../ivr/assistant {messages, spec?, flow_id?, context?}` sets up a
front-door IVR through conversation ("We are Acme. Press 1 for sales, 2 for
support at extension 1002, 0 for the receptionist. Open Sunday to Thursday 8
to 5. After hours voicemail 1000. Use +971 4 234 5678.") and edits it later
("remove option 2", "send sales to Sara", "closed on 2-3 December for National
Day", "add the UAE public holidays", "close now because of the storm").

- The assistant edits a small **receptionist spec** (`src/receptionist/spec.ts`:
  greeting, languages, menu options and their targets, dial-by-extension,
  repeat key, no-input and no-answer handling, hours (always, a shared schedule,
  or the flow's own), after-hours and holiday handling, numbers). The spec is
  compiled into a full `zenconnect.ivr/v1` flow with failure paths and test
  calls, validated and tested on every turn, so every draft can be published.
  The spec rides in the flow as `meta.receptionist`; pass `flow_id` to edit a
  saved receptionist by chat (canvas-built flows answer 409 `not_receptionist`).
- Stateless: nothing is saved by this endpoint. The reply carries `reply`,
  `spec`, `flow`, `validation`, `test_run`, `summary`, `suggestions` and
  `actions` for the admin to confirm (`publish`, `assign_number` through
  web-admin's DID API, `add_holidays` / `set_override` / `clear_override` on a
  shared schedule).
- `context` passes what the tenant has (queues, extensions, DID numbers,
  agents, country) so the assistant uses real names and refuses numbers the
  tenant does not own. Shared schedules are read here.
- Understanding: rule-based (`src/receptionist/parse.ts`, English) by default;
  with `IVR_GENERATOR=gateway` a model behind the AI gateway reads each message
  and returns the spec (`src/receptionist/gateway.ts`), and the rules answer if
  the gateway fails.
- Flow tests use `scenario.schedules` (forced open/closed/holiday), so they keep
  passing when the shared hours change.

## Prompt-to-flow

`POST .../ivr/generate {"prompt": "..."}` returns a draft flow, its validation,
the result of its generated test calls, and notes on what was assumed
(time zone, opening hours, placeholder CRM URLs, missing agent profiles).

- `IVR_GENERATOR=mock` (default): a rule-based generator that recognises
  languages, business hours, callbacks, verification (account number, date of
  birth), VIP routing, menu choices ("press 1 for sales" or named intents) and
  self-service intents that get an AI agent. It needs no model and always
  produces a valid flow; it is the baseline a model must beat.
- `IVR_GENERATOR=gateway`: calls `services/ai-gateway`
  (`POST /api/v1/tenants/{tid}/ai/chat`, route `ivr-author`, JSON mode). The
  validator's errors are fed back for up to two repair rounds. If the gateway
  fails, the rule-based generator answers and the response says so. No model
  key is ever held here.

Whatever a generator returns, the tenant's emergency pack is written over the
draft's `emergency` block.

## Run locally

```sh
cd services/ivr-studio
npm ci
npm run build
AUTH_MODE=dev-insecure node dist/src/main.js
# open http://127.0.0.1:8092/studio/?tenant=00000000-0000-4000-8000-000000000001
```

Without `DATABASE_URL` flows are kept in memory; without `NATS_URL` events are
not published. See `.env.example` for every variable.

## Tests

```sh
npm test                  # unit + API tests (no services needed)
TEST_DATABASE_URL=postgres://zen_app:...@127.0.0.1:5432/zenconnect \
TEST_DATABASE_ADMIN_URL=postgres://<owner>@127.0.0.1:5432/zenconnect \
  npm test                # also runs the PostgreSQL store tests (RLS, immutability, concurrency)
```

## API (summary)

All under `/api/v1/tenants/{tenant_id}/ivr`, Bearer JWT from web-admin
(`aud=ivr-studio`), errors as RFC 9457 problem+json. Full spec in `openapi.yaml`.

| Method and path | Role | Does |
|---|---|---|
| `POST /validate` | author | Validate a flow |
| `POST /simulate` | author | Run one scripted call |
| `POST /test` | author | Run the flow's tests, with path coverage |
| `POST /diff` | author | Structural diff of two flows |
| `POST /generate` | author | Prompt to draft flow |
| `GET /flows`, `POST /flows` | read / author | List (paged), create (optionally with version 1) |
| `GET/PATCH/DELETE /flows/{id}` | read / author / publish | Read, rename, delete |
| `GET/POST /flows/{id}/versions` | read / author | History, save a new immutable version |
| `GET /flows/{id}/versions/{v}[/diff?against=n]` | read | One version, or its diff |
| `POST /flows/{id}/publish {"version": n}` | publish | Publish or roll back |

Roles: author = `tenant_admin`, `developer`, `platform_admin`; publish =
`tenant_admin`, `platform_admin`; read adds `supervisor`.

Events on NATS (CloudEvents 1.0, stream `ZC_IVR`):
`zc.<tid>.ivr.flow.created`, `flow.version_created`, `flow.published`
(with `previous_version` and `rollback`), `flow.deleted`. The telephony
runtime listens for `flow.published` to load the new version for new calls;
calls in progress finish on the old one.

## Not done yet

- Executing flows on FreeSWITCH (telephony thread).
- Speech input (Gather by voice), subflows, sandboxed code, survey and
  voicemail nodes; flow import from 3CX/Asterisk/Genesys; staged rollout and
  A/B; approval workflow; synthetic AI callers in the simulator.
- A service token for ivr-studio to call the AI gateway: ADR 0003 has web-admin
  mint user tokens per call, but nothing yet for service-to-service. Dev uses
  `AI_GATEWAY_TOKEN`.
- `Idempotency-Key` on POST.
