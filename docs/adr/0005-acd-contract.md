# ADR 0005: Contact center routing (ACD) contract

- Status: Accepted
- Date: 2026-12-02
- Owner: `services/acd`

## Context

ZenConnect routes calls to contact center agents with its own router (the ACD),
not FreeSWITCH `mod_callcenter`, because the plan needs skills-based routing,
bullseye widening, sticky agents and, later, AI predictive routing (plan task
2.1). FreeSWITCH stays the media engine and is driven only by the telephony
service `services/pbx-control` (ADR 0004). The wallboard and agent desktop in
`services/web-admin` and the IVR studio flows (`route` nodes with
`target.kind = "queue"`) depend on the ACD's events and commands.

This ADR fixes the subjects and JSON shapes between those services. It follows
ADR 0003 (subjects, CloudEvents envelope, REST, auth, data rules) and only adds
what is specific to the ACD.

## Decision

### 1. Responsibilities

| Concern | Owner |
|---------|-------|
| Queues, skills, agents, agent states, routing decisions, queue statistics | ACD (`services/acd`, tables `acd_*`) |
| Holding the caller (answer, music on hold), ringing the agent, bridging, transfers, hangups | `pbx-control` over ESL |
| Call facts (`call.started`, `call.answered`, `call.bridged`, `call.ended`) | `pbx-control` |
| People, sign-in, tokens, wallboard and desktop screens | `web-admin` |
| Flow definitions that send calls to queues | `ivr-studio` |

The ACD never talks to FreeSWITCH. `pbx-control` never decides which agent
gets a call.

### 2. Numbering

- Each tenant's queues have a dialable number `8000`-`8099`. The dialplan for
  those numbers answers, sets `zc_queue=<number>`, plays endless music on hold
  and has `pbx-control` send `queue.cmd.enqueue`.
- Agents are SIP extensions of the same tenant (`sip_subscribers`). The ACD
  stores the subscriber id and sends the extension (`username`) to
  `pbx-control`; the dial string is `pbx-control`'s business.
- Queues also have a `name` (`snake_case`, unique per tenant), which is what
  IVR flows use in `target.queue`.

### 3. Agent states

| State | Meaning | Gets new contacts |
|-------|---------|-------------------|
| `logged_out` | Not working | no |
| `available` | Ready | yes |
| `reserved` | A contact is ringing at the agent (desktop shows "Ringing") | no |
| `on_call` | Talking to a contact from a queue | no |
| `wrap_up` | After-call work; ends after the queue's `wrap_up_seconds` or when the agent says ready | no |
| `away` | Logged in, not ready. `reason`: `break`, `lunch`, `meeting`, `training`, `outbound` (working a dialer preview or manual outbound record), `other`, or set by the system: `no_answer` (missed an offer), `unregistered` (phone not registered when offered), `recovering` (ACD restarted mid-call) | no |

Allowed changes by people (agent for self, supervisor for anyone):
`logged_out -> available | away`, `available | away | wrap_up -> available | away | logged_out`.
`reserved` and `on_call` are entered only by the ACD. Asking for `away` or
`logged_out` while `reserved` or `on_call` is accepted as a *pending* state,
applied when the agent would otherwise become available again (after wrap-up,
or at once if an offer fails); the reply says `pending: true`. Asking for
`available` clears a pending state.

### 4. Routing rules

1. A contact waits in one queue. Contacts are served in order of `priority`
   (0-9, higher first; default from the queue), then `enqueued_at` (oldest
   first). A contact moved by overflow to another ACD queue keeps its
   `enqueued_at`.
2. An agent is eligible for a contact when: the agent is `available`, is a
   member of the queue, and has every skill the contact needs at the required
   level. A contact needs the queue's skills (each with `min_level` 1-5) plus
   any `required_skills` sent with the enqueue (for example `lang_ar`), which
   need level 1 or more.
3. **Bullseye**: if the queue's `bullseye_step_seconds` > 0, each full step the
   contact has waited lowers every queue skill's `min_level` by one (never below
   1). `required_skills` from the enqueue are never relaxed.
4. **Sticky agent**: an enqueue may name `preferred_extension` and
   `sticky_seconds`. Until that time passes only the preferred agent is
   eligible; if that agent is not logged in or not a member, the rule is
   skipped at once.
5. Among eligible agents the queue's `strategy` picks one:
   `longest_idle` (default; longest in `available`), `fewest_answered`
   (fewest answered contacts today, then longest idle), `most_skilled`
   (highest sum of the needed skill levels, then longest idle).
6. Routing runs whenever a contact arrives, an agent becomes available, a
   bullseye or sticky period expires, or configuration changes. Each pass is
   greedy in contact order.
7. **Offer**: the ACD marks the agent `reserved` and sends `call.cmd.bridge`.
   On `call.bridged` the agent goes `on_call`. On `call.bridge_failed`, or no
   answer within `ring_timeout_seconds + 5`, the contact goes back to the
   queue in its old place and the agent goes `away` with reason `no_answer`
   (or stays `available` if the queue's `no_answer_away` is false; for
   `unregistered` the agent always goes `away`).
8. **Overflow**: when a contact has waited `max_wait_seconds` (queue setting,
   or the smaller value sent with the enqueue), or the queue has no
   logged-in member and `overflow_when_no_agents` is set, the ACD sends the
   contact to the overflow target: another ACD queue (internal move) or, via
   `call.cmd.transfer`, an extension, voicemail box, IVR node or hangup.
   A queue with no overflow target keeps the caller waiting.
   Timers run every 250 ms, so a limit fires at most 250 ms late (plus one
   NATS round trip for the transfer). The limit applies while the contact
   waits, not while it is ringing at an agent: a contact offered at 1.9 s of
   a 2 s limit is not pulled back. Outbound campaign agents should therefore
   auto-answer (a header `pbx-control` adds on the bridge for campaign queues).
9. **Full queue**: when `max_waiting` contacts are already waiting, enqueue
   replies `queue_full` with the overflow target as `fallback`.
10. **Wrap-up**: when the call ends the agent goes `wrap_up` for
    `wrap_up_seconds` (0 = straight to `available`), then `available` unless a
    pending state was requested.

### 5. Commands the ACD serves (NATS request/reply)

Request bodies are CloudEvents envelopes (ADR 0003 section 3) whose `type` is
`zc.queue.cmd.<action>`; the ACD rejects a request whose `tenantid` differs
from the subject's tenant (`tenant_mismatch`). Replies are plain JSON objects
(not events) with `ok` and, on failure, `code` and `message`. Callers time out
after 2 s and then apply their own default.

**`zc.<tid>.queue.cmd.enqueue`** (sent by `pbx-control` for 80xx calls, and on
behalf of IVR `route` nodes)

```json
{
  "call_id": "6c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f10",
  "queue_number": "8000",
  "queue_name": null,
  "queue_id": null,
  "caller_number": "+971501234567",
  "caller_name": "Fatima",
  "priority": 5,
  "required_skills": ["lang_ar"],
  "language": "ar",
  "intent": "billing",
  "max_wait_seconds": 300,
  "on_timeout": {"type": "ivr", "value": "<flow_id>:<node_id>"},
  "preferred_extension": "1001",
  "sticky_seconds": 30
}
```

Exactly one of `queue_id`, `queue_name`, `queue_number` is needed; the rest is
optional. `call_id` is the FreeSWITCH A-leg `call_uuid`. Enqueuing a `call_id`
that is already waiting returns the existing contact (idempotent).

Reply:

```json
{"ok": true, "contact_id": "0193a1f2-...", "queue_id": "...", "position": 3}
{"ok": false, "code": "queue_full", "message": "...", "fallback": {"type": "voicemail", "value": "1005"}}
```

Codes: `unknown_queue`, `queue_disabled`, `queue_full`, `no_agents` (queue
has `overflow_when_no_agents` and nobody is logged in), `invalid`,
`tenant_mismatch`, `internal`. `fallback` is present when the queue has an
overflow target (for `queue_full` and `no_agents`).

**`zc.<tid>.queue.cmd.stats`** (pacing for the outbound dialer, or any
service that needs numbers right after it starts)

```json
{"queue_id": "..."}
```

`queue_id` may be omitted for every queue of the tenant. Reply
`{"ok": true, "queues": [<queue.stats_updated data>, ...]}`, or `ok: false`
with `unknown_queue`.

**`zc.<tid>.queue.cmd.agent_state`** (feature codes on desk phones, later)

```json
{"extension": "1001", "state": "away", "reason": "break"}
```

Reply `{"ok": true, "state": "away", "pending": false}`.

### 6. Commands the ACD sends to `pbx-control`

Same envelope rules, `type` `zc.call.cmd.<action>`. Commands are idempotent
on `(call_id, contact_id, attempt)`: a retried command is not executed twice,
while the next offer of the same contact to another agent has a higher
`attempt`. A new bridge for a call cancels any agent leg still ringing for it. A reply `{"ok": true}` means the command was
started (for a bridge: the agent leg is ringing), not that it finished.

**`zc.<tid>.call.cmd.bridge`**

```json
{
  "call_id": "6c0c1e0e-...", "contact_id": "0193a1f2-...", "queue_id": "...", "attempt": 1,
  "target": {"type": "extension", "value": "1001"},
  "ring_timeout_seconds": 20,
  "caller_id_name": "[sales] Fatima"
}
```

**`zc.<tid>.call.cmd.transfer`**

```json
{
  "call_id": "6c0c1e0e-...", "contact_id": "0193a1f2-...", "queue_id": "...", "attempt": 2,
  "target": {"type": "extension | voicemail | ivr | hangup", "value": "1005"}
}
```

If the ringing agent leg must be dropped without a new bridge (the ACD timed
the offer out), the ACD sends `zc.<tid>.call.cmd.cancel_bridge` `{call_id,
contact_id, attempt}`; the caller stays on hold.

Reply codes: `call_gone` (the ACD treats the contact as abandoned),
`tenant_mismatch`, `invalid`, `internal`. `pbx-control` sets the channel
variables `zc_contact_id` and `zc_queue_id` from the bridge command.

Later (callbacks, outbound): `zc.<tid>.call.cmd.originate` with the same reply
shape.

### 7. Call events the ACD consumes (published by `pbx-control`)

| Subject | `data` fields the ACD reads |
|---------|------------------------------|
| `zc.<tid>.call.bridged` | `call_id`, `contact_id`, `queue_id`, `attempt`, `extension`, `agent_leg_id`, `ring_seconds` |
| `zc.<tid>.call.bridge_failed` | `call_id`, `contact_id`, `queue_id`, `attempt`, `extension`, `cause` (`no_answer`, `busy`, `rejected`, `unregistered`, `timeout`, `call_gone`) |
| `zc.<tid>.call.ended` | `call_id`, `hangup_cause`, `contact_id`, `queue_id` (when set) |

`call.answered` is the A-leg answer only and is not used for agent answers.
The ACD ignores a `call.bridged` or `call.bridge_failed` whose `attempt` is not
the contact's current offer (a late result of a cancelled offer).

### 8. Events the ACD publishes

Subjects `zc.<tid>.agent.*` and `zc.<tid>.queue.*`, `source`
`service/acd`, `dataschema` `<type>/v1`, `correlationid` = the contact id for
contact events (and for agent changes caused by a contact).
Per ADR 0003, caller numbers and names are personal data and are **not** put
in `queue` or `agent` events; consumers join on `call_id` with
`call.started`, or read the authenticated wallboard snapshot.

| Type | `data` |
|------|--------|
| `zc.agent.state_changed` | `agent_id`, `extension`, `display_name`, `state`, `previous_state`, `reason` (or null), `pending_state` (or null), `since`, `contact_id`, `queue_id` (null when none) |
| `zc.queue.contact.enqueued` | `contact_id`, `queue_id`, `queue_name`, `call_id`, `priority`, `language`, `intent`, `required_skills`, `position`, `enqueued_at` |
| `zc.queue.contact.offered` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `attempt`, `wait_seconds` |
| `zc.queue.contact.offer_failed` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `cause`, `wait_seconds` |
| `zc.queue.contact.answered` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `wait_seconds`, `within_sla` |
| `zc.queue.contact.abandoned` | `contact_id`, `queue_id`, `call_id`, `wait_seconds`, `short_abandon` |
| `zc.queue.contact.overflowed` | `contact_id`, `from_queue_id`, `call_id`, `target` (`{type, value}`; type `queue` carries the new queue id), `reason` (`max_wait`, `no_agents`), `wait_seconds` |
| `zc.queue.contact.completed` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `wait_seconds`, `talk_seconds` |
| `zc.queue.stats_updated` | see below |

`zc.queue.stats_updated` (per queue, on change, at most once per second per
queue, and every 5 s while contacts wait):

```json
{
  "queue_id": "...", "name": "sales", "display_name": "Sales", "number": "8000",
  "waiting": 4, "longest_wait_seconds": 73,
  "agents": {"logged_in": 9, "available": 1, "reserved": 1, "on_call": 5, "wrap_up": 1, "away": 1},
  "today": {"offered": 412, "answered": 380, "abandoned": 22, "short_abandoned": 6,
            "overflowed": 10, "answered_within_sla": 331},
  "sla_seconds": 20, "service_level_pct": 83.6,
  "avg_wait_seconds": 14.2, "avg_talk_seconds": 211.0,
  "at": "2026-12-02T19:30:00Z"
}
```

`service_level_pct` = answered within SLA / (answered + abandoned − short
abandons) × 100, over the tenant's current day (UTC until tenants have time
zones); null when the denominator is 0. "Today" counters restart at midnight
and are rebuilt from `acd_contacts` when the ACD starts.

Streams: contact and agent events go to JetStream streams `ZC_QUEUE`
(subjects `zc.*.queue.contact.>`) and `ZC_AGENT` (`zc.*.agent.state_changed`),
created by the ACD. `queue.stats_updated` is core NATS only (it is a snapshot,
not a fact). Live screens subscribe with a plain NATS subscription to
`zc.<tid>.queue.>` and `zc.<tid>.agent.>` after loading the REST snapshot.

**Stream subjects must never cover `cmd` subjects**: JetStream answers a
request on a captured subject with its own publish acknowledgement, which the
requester would take as the reply. `ZC_CALL` should therefore capture
`zc.*.call.*` (four tokens), not `zc.*.call.>`.

### 9. REST (`/api/v1`, audience `acd`, dev port 8093)

| Method and path | Role |
|-----------------|------|
| `GET/POST /tenants/{tid}/skills`, `PATCH/DELETE .../skills/{id}` | read: supervisor; write: tenant_admin |
| `GET/POST /tenants/{tid}/queues`, `GET/PATCH/DELETE .../queues/{id}` (body includes `skills` and `members`) | read: supervisor; write: tenant_admin |
| `GET/POST /tenants/{tid}/agents`, `GET/PATCH/DELETE .../agents/{id}` (body includes `skills`) | read: supervisor; write: tenant_admin |
| `GET /tenants/{tid}/agents/me`, `PUT /tenants/{tid}/agents/me/state` | agent (by `user_id` = JWT `sub`) |
| `PUT /tenants/{tid}/agents/{id}/state` | supervisor, or the agent itself |
| `GET /tenants/{tid}/wallboard` | supervisor (snapshot: queues with stats, agents with state, waiting contacts with caller number and name) |
| `POST /tenants/{tid}/contacts` and `POST .../contacts/{id}/end` | service callers and tests: same as the NATS enqueue command / call end |

The full schema is `services/acd/openapi.yaml`.

### 10. Data

Tables `acd_skills`, `acd_agents`, `acd_agent_skills`, `acd_queues`,
`acd_queue_skills`, `acd_queue_members`, `acd_agent_status`,
`acd_agent_state_log` and `acd_contacts`, owned by the ACD, all with
`tenant_id` and FORCE row-level security. `acd_agents` points at
`sip_subscribers (id, tenant_id)` and optionally `web_users`. `acd_contacts`
holds caller numbers (personal data) and is the source for historical
reports; its retention follows the tenant's call-record retention once that
exists.

Live state (who is waiting, who is reserved) lives in the ACD's memory and is
written through to `acd_agent_status` and `acd_contacts`. On restart the ACD
reloads waiting contacts (offers in flight go back to waiting), and agents that
were `reserved`, `on_call` or `wrap_up` come back as `away` / `recovering`.
One ACD instance serves a tenant at a time; active/standby with a lease is
later work (appliance HA).

## Consequences

- Routing logic is plain Go code with a fake clock, so the plan's acceptance
  test (decision < 50 ms p99, a 10k contacts/hour simulation meeting SLA rules)
  runs in unit tests without telephony.
- One extra NATS round trip sits between a routing decision and the agent's
  phone ringing (well under 10 ms on one box).
- Adding chat, email and WhatsApp later means a `channel` field on contacts and
  per-channel capacity per agent; voice stays capacity 1.
