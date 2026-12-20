# ADR 0023: Action contract for AI agents and the copilot

Status: Proposed (build plan task P0-07, 2026-12-15). Owners to approve: ai-gateway, integrations,
voice-agent, channels (chat agent), conv-intel (copilot), web-admin (approval and audit screens).

## Context

The sales deck shows AI agents that do things in other systems: look up an order, open a case, book a
callback, issue a refund, update a CRM record. Pieces of this exist but do not join up:

- The AI gateway has a deterministic tool policy engine (`internal/policy`) and a binding check,
  `POST /tenants/{tid}/ai/tool_authorizations`, that returns `allow`, `needs_confirmation`,
  `needs_approval` or `deny` with the canonical arguments.
- The voice agent asks the caller to confirm and a supervisor to approve, then calls the binding
  check again before it runs a tool.
- integrations offers one read tool (`crm_lookup_contact`) at `POST /tenants/{tid}/tools/{tool}/invoke`.
  It accepts an `authorization_id` but does not check it: any service token can run any tool with any
  arguments, so the policy decision is advisory once a call leaves the gateway.
- Nothing writes an action to the audit log.

A write action needs the decision to be binding where the action runs, and a record a supervisor or
auditor can read later. The voice agent, the chat agent and the copilot must use the same path, so a rule
written once applies to all three.

## Decision

### 1. Declaring an action

integrations owns the action catalogue. `GET /tenants/{tid}/tools` returns each action as:

| Field | Meaning |
|-------|---------|
| `name` | Stable id the model sees, `snake_case` (`create_ticket`). |
| `description` | What the model is told the action does. |
| `input_schema` | JSON Schema of the arguments (the AI gateway's supported subset). |
| `kind` | `read` (no change anywhere) or `write` (changes something outside the conversation). |
| `risk` | `low`, `medium`, `high`. Drives the default policy below. |
| `reversible` | `true` when an `undo` action exists and is declared. |
| `undo` | Name of the action that reverses it, if any. |
| `idempotency` | `tool_call` (a retry with the same tool-call id does not repeat the change) or `none`. |
| `capability` | The connector capability that runs it (`contact_lookup`, `ticket_create`, ...). |
| `default_effect` | Suggested starting policy: `allow` for reads, `confirm` for low/medium writes, `approve` for high. |

The tenant's AI gateway policy (`tool_policy.tools.<name>`) is what decides. The catalogue's
`default_effect` is only a starting point the console offers when an admin turns an action on.
An action that is not in the tenant's policy is denied and never offered to the model.

### 2. Authorising one call: the action grant

The binding check stays `POST /tenants/{tid}/ai/tool_authorizations`. When the decision is `allow` and the
gateway has a grant key, the reply also carries `grant`: a compact JWS that says this exact call may run
once, now.

- Header: `alg EdDSA`, `kid ai-gateway`, `typ zc-action-grant+jwt`.
- Claims: `iss zenconnect/ai-gateway`, `aud integrations`, `sub service:ai-gateway`, `tid`, `jti` (UUIDv7,
  the grant id), `iat`, `exp` (60 s), `tool`, `args_sha256`, `conversation_id`, `tool_call_id`,
  `effect` (the effect the policy required: `allow`, `confirm` or `approve`), `caller_confirmed`,
  `approvals` (`[{role, by}]`), `source` (the caller's token subject, e.g. `service:voice-agent`).
- `args_sha256` is the hex SHA-256 of the canonical JSON of the arguments: parse, numbers as IEEE-754
  doubles, object keys sorted, no insignificant white space, no HTML escaping (Go `encoding/json` with
  `SetEscapeHTML(false)`, as both services implement it). Identifiers that do not fit in a double must be
  strings in the schema.
- The grant key is the gateway's own Ed25519 key (`AI_GATEWAY_GRANT_KEY` in `secrets/ai-gateway.env`, made by
  `service-keys.sh`). Its public key is in
  `secrets/action-grant-jwks.json`, which is mounted only into integrations. It is not in
  `service-jwks.json`, so a grant can never be used as a bearer token and no other service key can sign
  a grant.

The `tool_call.decided` event is unchanged and never carries the grant.

### 3. Running it

The runtime (voice agent, chat agent, copilot back end) calls
`POST /tenants/{tid}/tools/{tool}/invoke` with its own service token and

```json
{"arguments": {...}, "grant": "<jws>", "conversation_id": "...", "tool_call_id": "..."}
```

using the gateway's canonical `policy.arguments`. integrations checks, in order: the grant's signature,
`kid`, `typ`, `iss`, `aud`, lifetime (at most 120 s, not expired), `tid` equal to the path, `tool` equal to
the path, `args_sha256` equal to the hash of the arguments it received, and `jti` not used before. Any
failure is `403 grant_invalid` and nothing runs. A used `jti` is `409 grant_used` for a read action. For a
write action a used `jti` with the same arguments is a retry: integrations answers from the run log
(section 7) with `replayed: true` and runs nothing again.

- `write` actions always need a grant.
- `read` actions take a grant when one is sent (and check it). Without one they run for service callers,
  so existing callers keep working; `INTEGRATIONS_REQUIRE_GRANT_FOR_READS=1` makes the grant compulsory and
  will be the default from release 1.0.
- Used grant ids are kept in memory until they expire (one integrations instance per appliance). The HA
  task (P6) moves this to Postgres with a unique key.

### 4. People in the loop

The policy decides whether a person must agree; the runtime asks them; the gateway records who agreed:

- `confirm`: the customer agrees (voice: "press 1 or say yes"; chat: a confirm button). The runtime sends
  `context.caller_confirmed = true` on the binding check.
- `approve`: a person with one of the rule's `approver_roles` approves in the console (the voice agent's
  `POST /sessions/{sid}/approvals/{aid}` today; one approvals inbox for all channels in P2). The runtime
  sends `context.approvals = [{role, by}]`.
- Copilot: the agent who clicks "Run" is the person; the copilot sends `approvals = [{role: "agent", by}]`
  and policies that allow copilot use list `agent` as an approver role.

Context comes only from systems the runtime trusts, never from model output (unchanged from the gateway's
README). The grant copies `caller_confirmed` and `approvals`, so the audit row shows who agreed.

### 5. Audit

integrations writes one `audit_log` row (migration 003, append-only for `zen_app`) per invocation attempt
that passed authentication: `action` = `ai.action.executed`, `ai.action.failed` or `ai.action.refused`,
`target` = `action/<tool>`, and `detail`:

`tool, kind, risk, grant_id, conversation_id, tool_call_id, args_sha256, effect, caller_confirmed,
approvals, source, outcome, error, ms, connector, ref` (the record the action created, e.g. a ticket id).

Arguments and results are not stored (they can hold customer data); the hash proves which arguments ran.
It also publishes `zc.<tid>.integration.action.executed|failed|refused` (stream ZC_INTEGRATION) with the same detail.

### 6. First actions

| Action | Kind | Risk | Runs on |
|--------|------|------|---------|
| `crm_lookup_contact` | read | low | every connector with `contact_lookup` |
| `create_ticket` | write | medium | the first enabled connection with `ticket_create` (the webhook connector today; Dynamics, Salesforce, Oracle in P3) |

`create_ticket` sends the webhook envelope `ticket.create` with the tool-call id as the message id, and
returns `{ticket_id, url}` from the receiver's JSON reply when it gives one.

### 7. Run log, undo, dry run, limits (P3-02)

Every write action is recorded in `integration_action_runs` (migration 072, FORCE RLS) under an
idempotency key: the grant id, or `sha256(tid|conversation_id|tool_call_id)` when the runtime sends a call
id. The row holds the status (`running`, `succeeded`, `failed`, `undone`), the connector, the record it
made (`ref`), the result (at most 16 KB) and an undo plan.

- **Retries.** A second call with the same key and the same arguments returns the stored result with
  `replayed: true`; the same key with other arguments is `409 idempotency_conflict`; a call still running
  is `409 in_progress`. A failed run, or a run left `running` for more than five minutes, can be claimed
  again. Three retries of one booking make one booking.
- **Dry run.** `"dry_run": true` checks the arguments, picks the connection and returns what would be done
  (`would`) without a grant and without changing anything. It is audited as `ai.action.checked`; a replayed retry as `ai.action.replayed`.
- **Undo.** Actions that can be reversed store an undo plan (`create_booking` -> set status `cancelled`;
  `update_case` -> restore the earlier field values) and an undo window (default 24 h). The undo is a
  version-guarded update: if the record changed after the action, the undo is refused with
  `409 undo_conflict` and nothing is overwritten. A model undoes through the `undo_action` tool (write,
  needs a grant and, by default policy, the caller's confirmation). People undo with
  `POST /tenants/{tid}/tools/runs/{run_id}/undo` (supervisor or tenant admin, no grant; audited with the
  person's id). Errors: `not_found`, `already_undone`, `not_undoable`, `undo_expired`, `undo_conflict`.
- **Rate limits.** Per tenant and action per minute, before the grant is used: reads 120, writes 30,
  `undo_action` 10 (an action may declare its own). Over the limit is `429 rate_limited` with
  `Retry-After`. Limits are in memory (one instance per appliance; P6 moves them to a shared store).
- **What the model sees.** Results are trimmed to 4 KB (long strings and lists are cut and marked
  `truncated`). Supervisors see runs (without results) at `GET /tenants/{tid}/tools/runs` and
  `GET .../tools/runs/{run_id}`.
- **Retention.** Runs are purged after 30 days (`integrations_purge_action_runs`, never less than 7).

New actions on the record capability (`record_read`, `record_write`): `get_record`, `search_records`
(read), `create_booking`, `update_case` (write) and `undo_action`. The `sandbox` connector (no network,
in-memory synthetic orders, bookings and cases; `INTEGRATIONS_SANDBOX=0` hides it) implements both
capabilities so the framework is tested without any vendor account. Oracle, Dynamics and Salesforce
implement the same interface in P3.

`log_call_outcome` (write, P4-14) records a campaign attempt's result as an activity. It is the first
action limited to one caller (`only_for: service:dialer`, checked on the caller token and on the grant's
source), because no AI agent should write call records; ADR 0012 section 12 describes the dialer side.

### 8. Company permissions (P3-03)

A company admin sets, per action (a tool in the gateway's policy) and actor, what the action needs:
`allow`, `confirm`, `approve` (with approver roles) or `deny`, and an amount limit (`args.amount` above it
is refused). Actors, most specific first: `agent:<id>` (one AI agent; the voice agent sends
`context.agent_id`), `ai_agent` (all AI agents, `service:voice-agent`), `chat_bot` (`service:channels`),
`copilot` (`service:conv-intel`), `role:<role>` (people), `*` (everyone). The first actor with a row decides.

- Rows only make the policy file stricter: they are evaluated as extra rules after the tool's own, and a
  rule can only raise the effect or deny. Approver roles of a company `approve` row are added to the file's.
- A tool with no rows follows the policy file. Once a tool has rows, an actor that no row names is denied
  (default deny). Clearing the rows hands the tool back to the policy file.
- Stored in `ai_action_permissions` (migration 075, FORCE RLS). The gateway caches a company's rows for
  30 s, so a change applies on every gateway within a minute (at once on the one that saved it). When the
  rows cannot be read and none are cached, the call is denied.
- Every change writes `ai.permissions.changed` (before and after) to `audit_log` in the same transaction
  and publishes `zc.<tid>.ai.permissions.changed`.
- `GET .../ai/permissions/report.csv` exports the permission set: company rows, the default deny of
  managed actions, and the policy file's effect for the others.

### 9. Copilot actions started by a person (P2-11)

The copilot proposes actions only from the integrations catalogue: rules on what the customer said (an
order or case number, a complaint) and, with a real model, `kind: "action"` suggestions whose tool is in the
catalogue. A proposal is an `insight_suggestions` row of kind `action` with draft arguments (migration 081).
Nothing runs until the agent presses Run.

- `POST /api/v1/tenants/{tid}/conversations/{call_id}/actions` (conv-intel, people only, the call's agent or
  a supervisor) checks the arguments against the action's schema, then asks the gateway for the binding
  check with `context.on_behalf_of {user_id, roles}`. The gateway honours `on_behalf_of` only from
  `service:conv-intel`: the company row for the person's most specific role and the `copilot` row both
  apply (the stricter wins); with neither, the `*` row or the default deny decides.
- `confirm` is met when the agent ticks "Customer agreed" (`caller_confirmed`). For `approve`, the person's
  own Run counts only when they hold an approver role (conv-intel then repeats the check with their
  approval); otherwise the run is recorded as `needs_approval` and sent to an approver (below).
- Approval queue (migration 082): an agent's `needs_approval` run files an `insight_copilot_approvals`
  request (arguments kept only while it waits) and publishes `insight.approval_requested`. Supervisors see
  it on the same approvals card as the voice agent's (`GET .../copilot/approvals`) and decide with
  `POST .../copilot/approvals/{id}/decision {approved, note}`: only a person holding one of the request's
  approver roles, never the requester, and only once (the row is final after the decision; the arguments
  are cleared). On approval conv-intel repeats the binding check for the agent (`on_behalf_of` the agent,
  `approvals [{role, by: supervisor}]`) and runs the action; the run row carries `approval_id` and
  `approved_by`. A refusal or a request nobody answers within `COPILOT_APPROVAL_WAIT_S` (default 120 s,
  0 turns routing off) is recorded as a `refused` run with the reason, and nothing runs. Audit rows
  `copilot.approval.requested|approved|refused|expired`; events `approval_decided`, `approval_expired`.
- On allow, conv-intel invokes the action in integrations with the grant (its own key, `aud integrations`;
  integrations reads `conv-intel.json` from the gateway's caller directory, `AUTH_JWKS_DIR_ONLY`). The grant
  carries `on_behalf_of`, which integrations writes into its `ai.action.*` audit row.
- Every decided attempt (succeeded, failed, refused, needs_confirmation, needs_approval) is one
  `insight_copilot_actions` row (arguments hash only, a short result for the chip, the integrations run id)
  and one `audit_log` row `copilot.action.<status>` with the person as actor, in one transaction. The live
  event `zc.<tid>.insight.action_run` puts the result chip in the transcript. A failed run shows the
  reason; integrations' run log makes a write run once, so a failure leaves no partial change.

### 10. Systems that are down: retries, breaker, write queue (P3-14, migration 084)

- Reads and writes to a connected system are retried in the request (after 200 ms and 600 ms, honouring a
  `Retry-After` up to 2 s) while the error is retryable (unreachable, timeout, 408, 429, 5xx). Writes
  that are not idempotent at the system (update_case) are not retried in the request.
- A custom action has a circuit breaker: after 3 failures in a row it rests for 30 s, doubling up to
  5 minutes, so a dead system does not slow every call.
- When a write's system cannot be reached after the retries and the action may wait (create_booking,
  update_case, custom writes with `queue_when_down`), integrations queues it instead of failing:
  `integration_write_queue` holds the arguments AES-GCM encrypted (AAD tenant + `write_queue/<id>`), the
  run becomes `queued`, `ai.action.queued` is audited and `zc.<tid>.integration.write.queued` published.
  The invoke answer is 200 with `queued: true` and a result the model reads: `{queued, reference, say,
  offer_person: true}`. The voice agent passes it to the model like any result, so the caller hears that
  nothing is lost and is offered a person.
- A worker (every 2 s) sends due writes with the same idempotency key, 15 s after queueing and then
  doubling to 5 minutes, for 24 hours (`INTEGRATIONS_WRITE_QUEUE_WINDOW`). Success: run `succeeded`,
  `ai.action.executed` with `queued: true`, `integration.write.completed`. Past the window: run `failed`,
  `integration.write.failed` with `needs_person`, for a person to follow up. Supervisors see the queue in
  Integrations > Actions; administrators can send now or give up.
- A read that fails answers 502 with `customer_message` (a sentence for the caller) and `offer_person`.
- Known limit: a system that ignores `Idempotency-Key` may get a custom write twice if an answer was lost
  after it acted. A queued update_case re-reads the case, so its note may be appended twice in that case.

### 11. No-code REST actions (P3-10, migration 083)

- An administrator builds a custom action in Integrations > Actions from a template (courier status,
  payment link, delivery slots) or blank: method, URL, query, headers, JSON body with `{{input.x}}`
  placeholders (types kept), sign-in (bearer, basic, header, query) with `{{secret.x}}` only in query,
  headers and auth, input fields with types and patterns, and the values from the JSON answer the AI gets
  (`$.a.b[0]` paths). Credentials are AES-GCM encrypted (AAD tenant + `custom_action/<id>`) and never
  returned; the test shows the request with them masked.
- The AI calls them through two generic tools so the gateway policy stays static: `custom_action_read`
  (allow) and `custom_action_write` (confirm) with `{action, input}`. The gateway checks the shape;
  integrations checks the input against the action's own fields (422 with field errors).
- Egress guard per company: cloud metadata addresses are always refused; internal addresses (private,
  loopback, link-local, CGNAT) only when on the company's allowed list (`integration_egress_allow`,
  IPv4 /8 or narrower); plain http only to listed addresses; the check is made on the address actually
  dialled after DNS, redirects are not followed and listed internal targets never go through a proxy.
  `INTEGRATIONS_ALLOW_PRIVATE_NETWORKS` still governs only the built-in connectors.

### 12. Reminders and bookings (P4-06)

`schedule_reminder` (effect `confirm`, risk low, 30 a minute) lets an AI agent arrange an SMS, WhatsApp or e-mail
reminder: `channel`, `customer_phone` or `customer_email`, `customer_name`, `send_at`, `message` (3-500
characters, no card-like digit runs) and an optional `booking_id`. With a booking, the booking must exist and not
be cancelled, `send_at` must be before its start, the start becomes `not_after` and the reminder is linked
(`ref_object` booking). The run inserts into `chn_reminders` (ADR 0009 section 9) with the run's idempotency key, so
a replayed grant does not schedule twice. It has no undo of its own: staff cancel it in the Reminders list, and
changing the booking cancels it. `change_booking` moves (`start`) or cancels
(`cancel`) a booking and cancels its scheduled reminders; its undo restores the booking but not the reminders
(the agent schedules a new one). Undoing a booking write also cancels the booking's reminders.

## Consequences

- A tricked model, a bug in a runtime, or a stolen runtime token can no longer run a write action that the
  policy did not allow for those exact arguments in the last minute.
- Every runtime must pass the grant through. The voice agent does (`executor.type = integration`); the chat
  agent and copilot adopt it in P2-05 and P2-08.
- The appliance gets one more key to back up with `secrets/`.
- P3 adds actions by declaring them in integrations and adding the connector capability; no change to the
  gateway or the runtimes.

## Test

`tests/phase1m_test.sh` (make test-phase1m) on the running stack, offline mocks: a voice-agent session on
a simulated line, real AI gateway (mock model), real integrations and a webhook receiver. The caller asks
for `crm_lookup_contact` (read, allowed) and `create_ticket` (write, needs confirmation, the caller presses
1). Checks: both actions ran through grants, the receiver got exactly one `ticket.create`, both audit rows
are there with the grant ids, and integrations refuses a write without a grant, a replayed grant and a
grant for other arguments.

`tests/phase2b_test.sh` (make test-phase2b) covers section 7 on the sandbox connector: three retries make
one booking, a dry run changes nothing, undo by the model and by a supervisor, an undo after a later change
is refused, and the audit rows.

`tests/phase3a_test.sh` (make test-phase3a) covers sections 10 and 11: the egress guard, the courier action
built, tested and used by the AI through the gateway, the encrypted token, and five writes queued while the
sandbox and the payments API are down for 10 minutes, then each sent exactly once.

## Open questions

- Approvals inbox: one console screen for voice, chat and copilot approvals (P2).
- Undo and rate limits: answered in section 7 (P3-02). Open: whether tenants may change the limits and
  the undo window in the console.
