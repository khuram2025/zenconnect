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
| `away` | Logged in, not ready. `reason`: `break`, `lunch`, `prayer`, `meeting`, `training`, `outbound` (working a dialer preview or manual outbound record), `other`, or set by the system: `no_answer` (missed an offer), `unregistered` (phone not registered when offered), `recovering` (ACD restarted while the agent was ringing or in wrap-up, or their call could not be matched) | no |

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
   `unregistered` the agent always goes `away`). For `busy` the agent always
   stays `available` and gets no voice offer for 10 s: pbx-control does not ring
   an agent who is on any other call, and that is not a missed offer.
8. **Overflow**: when a contact has waited `max_wait_seconds` (queue setting,
   or the smaller value sent with the enqueue), or the queue has no
   logged-in member and `overflow_when_no_agents` is set, the ACD sends the
   contact to the overflow target: another ACD queue (internal move) or, via
   `call.cmd.transfer`, an extension, voicemail box, IVR node, `play` (play
   the prompt `value`, then hang up) or hangup.
   A queue with no overflow target keeps the caller waiting.
   Timers run every 250 ms, so a limit fires at most 250 ms late (plus one
   NATS round trip for the transfer). The limit applies while the contact
   waits, not while it is ringing at an agent: a contact offered at 1.9 s of
   a 2 s limit is not pulled back. Outbound campaign queues should therefore
   set `auto_answer`: every bridge for the queue then carries
   `"auto_answer": true` and `pbx-control` makes the agent's phone answer by
   itself.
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
  "caller_id_name": "[sales] Fatima",
  "auto_answer": true
}
```

`auto_answer` is present (true) only for queues with `auto_answer` set.

**`zc.<tid>.call.cmd.transfer`**

```json
{
  "call_id": "6c0c1e0e-...", "contact_id": "0193a1f2-...", "queue_id": "...", "attempt": 2,
  "target": {"type": "extension | voicemail | ivr | play | hangup", "value": "1005"}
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
| `zc.agent.state_changed` | `agent_id`, `extension` (null for agents without a phone), `display_name`, `state`, `previous_state`, `reason` (or null), `pending_state` (or null), `since`, `contact_id`, `queue_id` (null when none), `load` and `capacity` (contacts held and allowed per channel, section 11) |
| `zc.queue.contact.enqueued` | `contact_id`, `queue_id`, `queue_name`, `call_id`, `priority`, `language`, `intent`, `required_skills`, `position`, `enqueued_at` |
| `zc.queue.contact.offered` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `attempt`, `wait_seconds` |
| `zc.queue.contact.offer_failed` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `cause`, `wait_seconds` |
| `zc.queue.contact.answered` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `wait_seconds`, `within_sla` |
| `zc.queue.contact.abandoned` | `contact_id`, `queue_id`, `call_id`, `wait_seconds`, `short_abandon` |
| `zc.queue.contact.overflowed` | `contact_id`, `from_queue_id`, `call_id`, `target` (`{type, value}`; type `queue` carries the new queue id), `reason` (`max_wait`, `no_agents`), `wait_seconds` |
| `zc.queue.contact.completed` | `contact_id`, `queue_id`, `call_id`, `agent_id`, `extension`, `wait_seconds`, `talk_seconds` |
| `zc.queue.stats_updated` | see below |

Every `zc.queue.contact.*` event also carries `channel` and
`conversation_id`; `call_id` is null for chat, WhatsApp and email contacts,
`conversation_id` is null for calls, and `extension` is null for agents
without a phone (section 11).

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
| `GET /tenants/{tid}/agents/me`, `PUT /tenants/{tid}/agents/me/state` | agent (by `user_id` = JWT `sub`; an agent with an extension and no `user_id` of its own uses the web user linked to that extension) |
| `PUT /tenants/{tid}/agents/{id}/state` | supervisor, or the agent itself |
| `GET /tenants/{tid}/wallboard` | supervisor (snapshot: queues with stats, agents with state, waiting contacts with caller number and name) |
| `POST /tenants/{tid}/contacts` and `POST .../contacts/{id}/end` | service callers and tests: same as the NATS enqueue command / call end |

With the company rule "supervisors see only the queues they supervise" (migration 115, ADR 0035 section 8), a
supervisor gets only their queues, the agents of those queues and themselves, and the contacts of either. Any other
queue or agent answers 404, also for `PUT .../agents/{id}/state`.

The full schema is `services/acd/openapi.yaml`.

### 10. Data

Tables `acd_skills`, `acd_agents`, `acd_agent_skills`, `acd_queues`,
`acd_queue_skills`, `acd_queue_members`, `acd_agent_status`,
`acd_agent_state_log` and `acd_contacts`, owned by the ACD, all with
`tenant_id` and FORCE row-level security. `acd_agents` points at
`sip_subscribers (id, tenant_id)` (optional since section 11) and optionally
`web_users`. `acd_contacts`
holds caller numbers (personal data) and is the source for historical
reports; its retention follows the tenant's call-record retention once that
exists.

Live state (who is waiting, who is reserved) lives in the ACD's memory and is
written through to `acd_agent_status` and `acd_contacts`. On restart the ACD
reloads waiting contacts (offers in flight go back to waiting) and connected
calls. An agent whose saved status names a connected call comes back `on_call`
on it, with the original time; others that were `reserved`, `on_call` or
`wrap_up` come back as `away` / `recovering`.

**Lost call events.** At start and every 30 seconds the ACD asks pbx-control
which of the calls that are with agents still exist: request
`zc.<tid>.pbx.cmd.calls_alive` `{call_ids}` (at most 200), reply
`{"ok": true, "alive": [...]}`. A call missing from two answers in a row is
ended. No answer, or an unclear one, ends nothing. When nobody can tell how long
such a call lasted, `queue.contact.completed` has `talk_seconds` null.

One ACD instance serves a tenant at a time; active/standby with a lease is
later work (appliance HA).

### 11. Chat, WhatsApp and email

The `channels` service (ADR 0009) routes conversations through the same
queues and agents. Everything above holds for them except as follows.

**Enqueue.** `zc.<tid>.queue.cmd.enqueue` takes `channel` (`voice` by
default, `chat`, `whatsapp`, `email`) and, for the digital channels,
`conversation_id` instead of `call_id`; the enqueue is idempotent on it while
the contact is live. `preferred_agent_id` is the agent-id form of
`preferred_extension` (give at most one; an unknown id is ignored).
`replaces_contact_id` names a connected contact of the same conversation that
the ACD completes in the same step, for an agent who transfers a conversation
back to a queue before its `conversation.ended` arrives. New reply code:
`channel_not_allowed` when the queue does not take that channel.

**Queues** have `channels` (default `["voice"]`); `number` is required only
when `voice` is in it. `auto_answer` (section 4, rule 8) also makes digital
offers carry `auto_accept`, so `channels` assigns at once.

**Agents** have `capacity` per channel (defaults `voice 1, chat 3,
whatsapp 3, email 2`; 0 = never offered that channel; voice is 0 or 1). An
agent may have no extension; it then needs a `user_id` and never gets voice.
An agent is eligible for a digital contact when it is `available`, enabled, a
member, the skill and sticky rules hold, and it holds fewer contacts of that
channel (offered or open) than its capacity. Voice is offered only to an agent
with no open or offered chat or WhatsApp contact; email does not block voice.
`reserved`, `on_call` and `wrap_up` block every channel. An agent keeps the
`available` state while it holds digital contacts; `agent.state_changed` is
also published when only its `load` changes. `longest_idle` uses the later of
"became available" and "last received an offer of any channel", which leaves
voice routing unchanged.

**Offers.** The ACD sends to `channels`, with the envelope, idempotency and
`attempt` rules of section 6 (`type` `zc.conversation.cmd.<action>`):

| Subject | Data |
|---------|------|
| `zc.<tid>.conversation.cmd.offer` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `agent_id`, `user_id`, `offer_timeout_seconds` (the queue's ring timeout), `auto_accept` (when set) |
| `zc.<tid>.conversation.cmd.cancel_offer` | `conversation_id`, `contact_id`, `queue_id`, `attempt` |
| `zc.<tid>.conversation.cmd.transfer` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `target` (overflow to a non-queue target; `channels` parks the conversation as backlog) |

Reply codes: `conversation_gone` (abandoned), `agent_offline` (the offer goes
back to the queue and the agent goes `away` / `offline`), `tenant_mismatch`,
`invalid`, `internal`; any other failure retries after 2 s as for calls. The
ACD's own offer timer is `offer_timeout_seconds` + 5 s, after which it sends
`cancel_offer`; `channels` normally reports a timeout first.

**Events the ACD consumes** (published by `channels`, read through the
durable consumer `acd-conversation-events` on stream `ZC_CONVERSATION`, or a
plain subscription until that stream exists):

| Subject | Data the ACD reads | Effect |
|---------|--------------------|--------|
| `zc.<tid>.conversation.accepted` | `conversation_id`, `contact_id`, `attempt`, `agent_id` | contact answered (counts as for calls) |
| `zc.<tid>.conversation.offer_declined` | same + `cause` (`declined`, `timeout`, `agent_offline`) | contact back to waiting; `declined` and `timeout` put the agent `away` / `no_answer` unless the queue's `no_answer_away` is false, `agent_offline` puts it `away` / `offline`. An agent with a voice contact gets this as a pending state. Open conversations stay with the agent. |
| `zc.<tid>.conversation.ended` | `conversation_id`, `contact_id`, `reason` | waiting or offered: abandoned; open: completed, the slot frees at once (no wrap-up for digital contacts) |

Events without `contact_id` are ignored (conversations the ACD never
routed). Overflow of a digital contact moves it to another queue only if that
queue takes the channel; any other target goes out as
`conversation.cmd.transfer`.

**Restart.** Open digital contacts come back open with their agent (they do
not make the agent `away` / `recovering`); offered ones go back to waiting
after a `cancel_offer`.

**Data** (migration `009_acd_channels.sql`): `acd_queues.channels`,
`acd_queues.auto_answer`, nullable `acd_queues.number`, `acd_agents.capacity`
(jsonb), nullable `acd_agents.sip_subscriber_id`, and `acd_contacts.channel`,
`conversation_id`, `preferred_agent_id` with `call_id` nullable.

Queue statistics stay per queue across channels; a per-channel breakdown is
later work.

**Large ring_all queues.** pbx-control rings at most 50 targets per bridge
command. A `ring_all` queue with more free members rings them 50 at a time,
each round starting after the last member of the round before.

### 12. Queue targets (build plan P1-10, migration 073)

- `acd_queues.service_level_goal_pct` (numeric 5,2, nullable, above 0 and at most 100) is the share to answer
  within `sla_seconds`, which stays the threshold. `acd_queues.abandon_limit_pct` (nullable, 0-100) is the most
  callers who may hang up waiting, short abandons left out. `null` = no target; consoles show 80% as a labelled
  reference, never as the queue's goal (owner decision 2026-12-09).
- `queue.stats_updated` carries both, `abandon_rate_pct` and `below_target` (`service_level`, `abandon`). A
  queue is judged once it has 10 contacts today (answered + abandoned - short abandons).
- When the set of missed targets changes, the ACD publishes `zc.<tid>.queue.below_target` (some missed) or
  `zc.<tid>.queue.on_target` (none), stored in JetStream: `queue_id`, `name`, `display_name`, `below_target`,
  `previous`, `service_level_pct`, `service_level_goal_pct`, `sla_seconds`, `abandon_rate_pct`,
  `abandon_limit_pct`, `supervisor_extensions`, `at`. The console flags the queue on the wallboard and in
  Analytics and shows supervisors a banner. E-mail for these events is later work (pbx-control's
  `queue_notify` is per contact).

### 14. Predictive routing (improvement plan phase 6, migration 176)

Off for every queue until a company switches it on. When a new caller could go to more than one free agent, the
ACD may choose the agent with whom calls like this one have gone best, instead of the queue's `strategy`.

- **What it may do.** It only chooses among the agents sections 4 and 11 allow (membership, skills, bullseye,
  sticky agent). It never changes which caller is next and never holds a caller for a better agent. So it matters
  when agents wait for calls, and does nothing while callers wait for agents.
- **Normal routing decides** when the mode is off, there is no ready model or it is older than 48 hours, fewer than
  two agents are free, the first offer was not answered, for callbacks and digital contacts, and when the model
  expects less than 0.01 (of 1) to gain. `ring_all` queues cannot use it. An agent who answered more than 1.5 times
  the average of the queue's logged-in agents plus 3 calls today is not suggested, so the best agents do not get
  everybody's calls.
- **What it learns from.** The queue's completed inbound calls of the last 180 days (at most 100,000) joined with
  `rpt_conversations`: agent, `intent`, `language`, the caller's `contact_key` (a per-company hash) and the result.
  `predictive_goal` says what a good result is: `resolution` (first-contact resolution, once the repeat window has
  passed) or `satisfaction` (survey rating). Caller names, recordings and transcripts are not used. No AI
  provider is involved and nothing leaves the server.
- **The model** (`internal/predict`) adds up the queue's average, what is usual for the reason and language and for
  this caller, and what the agent adds overall, for the reason, for the language and with this caller before. Each
  part is pulled towards zero by how little evidence there is. Before it is used it must predict the newest fifth of
  the calls better with the agent than without (one-sided 95%). It needs 500 calls and two agents with 30 each.
  Otherwise the queue stays on normal routing and says why (`not_enough_calls`, `few_agents`, `no_gain`).
- **Training** runs in the ACD when a queue is switched on, after a restart and every 12 hours. The model lives in
  memory only. `acd_predictive_models` keeps the latest run's figures, nothing about callers. After a customer's
  data is erased (ADR 0034) the next training no longer knows them.
- **Measuring.** `shadow` records what the model would do and changes nothing. With `on`,
  `predictive_control_pct` of the callers (default 20, picked at random) still get normal routing. Each choice is a row
  in `acd_routing_decisions`: arm, normal agent, suggested agent, predicted scores. `GET .../queues/{id}/predictive`
  compares the arms on the calls where the two would choose differently, by what happened afterwards, with a 95%
  interval. The control share also keeps every agent getting some of every kind of call, which the model needs to
  keep learning.
- **People.** Scores are for routing only: no screen or API ranks agents by them. Laws on automated decisions at
  work differ by country. The EU AI Act, for example, lists systems that allocate tasks based on individual behaviour
  as high-risk (Annex III, point 4). A company should check its duties, and tell its agents, before switching this on.

### 15. What waiting callers are told (improvement plan phase 3, migration 155)

- Queue fields: `announce_position`, `announce_wait`, `announce_hold_message` (all false by default),
  `announce_interval_seconds` (0 = once, or 20-600, default 60; counted from the end of the last one),
  `announce_languages` (`caller` = the caller's language, else `prompt_language`; `both` = that one, then the
  other) and `comfort_prompts` (at most 14 recording names, played in turn after `comfort_prompt`).
- The enqueue reply's `media` carries `comfort_prompts` and `announce {position, wait, hold_message,
  interval_seconds, languages}`; `announce` is left out when all three are off.
- Just before each announcement pbx-control asks `zc.<tid>.queue.cmd.position {call_id}`. Reply: `{ok, contact_id,
  queue_id, status: waiting|offered, position, expected_wait_seconds}` or `{ok: false, code: "not_waiting"}`.
  Nothing is said while an agent's phone rings (`offered`), and a caller is never told a worse place than before.
- `expected_wait_seconds` = place in line x average handling time (last 50 calls, talk + wrap-up) / agents working
  in the queue. An agent who also serves other queues with waiting callers counts for a part. It is `null`, and
  not spoken, with fewer than three finished calls to go by or no working agent.
- The spoken sentences ship with pbx-provisioner (`sounds/<lang>/queue/<name>.wav`, texts in `sounds/texts/`), one
  whole sentence per number, English and Arabic. `services/pbx-control/queueannounce.py` lists the names.

## Consequences

- Routing logic is plain Go code with a fake clock, so the plan's acceptance
  test (decision < 50 ms p99, a 10k contacts/hour simulation meeting SLA rules)
  runs in unit tests without telephony.
- One extra NATS round trip sits between a routing decision and the agent's
  phone ringing (well under 10 ms on one box).
- Chat, email and WhatsApp (section 11) share queues, skills and agents with
  voice through a `channel` field on contacts and per-channel capacity per
  agent; voice stays capacity 1.
