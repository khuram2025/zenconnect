# ADR 0009: Digital channels (web chat, WhatsApp, email)

- Status: Proposed
- Date: 2026-12-02
- Owner: `services/channels`
- Amends: ADR 0005 (ACD) for non-voice contacts, ADR 0003 (personal data domains, ports)

## Context

The plan (task 2.2) asks for one agent inbox across voice, chat, email and
WhatsApp, with one history per customer. Calls are already routed by the ACD
(`services/acd`, ADR 0005). Digital conversations must use the **same queues,
skills and agents**, not a second router, and the appliance must keep working
when it is offline (cloud channels such as WhatsApp degrade, local web chat and
on-site mail keep working).

## Decision

### 1. Responsibilities

| Concern | Owner |
|---------|-------|
| Conversations, messages, customers and their identities, channel adapters (web chat widget, WhatsApp Cloud API, IMAP/SMTP email), bot hand-off, delivery retries | `services/channels` (tables `chn_*`) |
| Which agent gets which conversation, agent capacity per channel, queue statistics | ACD (`services/acd`) |
| AI replies and bot turns | `services/ai-gateway` (channels never calls a model provider directly) |
| Agent inbox, conversation screens, admin screens for channels | `services/web-admin` (calls channels' REST API as a backend-for-frontend) |

`channels` is to digital conversations what `pbx-control` is to calls: it moves
messages; it never decides which agent gets a conversation.

### 2. Channels and identities

`channel` is one of `voice`, `chat` (web chat widget), `whatsapp`, `email`.
SMS, Messenger, Instagram and Telegram are later adapters of the same shape.

A **customer** is a tenant-scoped person with one or more **identities**:
`phone` (E.164, shared by voice, WhatsApp and SMS), `email` (lower-cased),
`web_visitor` (widget visitor id). An inbound message finds or creates the
customer by identity. Agents can merge two customers; identities move to the
survivor. A customer's **timeline** is their conversations plus their calls
(`cdrs` rows whose caller or destination matches a phone identity).

### 3. Conversation lifecycle

```
bot -> queued -> offered -> assigned -> closed
          ^         |           |
          +---------+-----------+  (decline / timeout / transfer)
```

- `bot`: an AI bot answers through `ai-gateway` (optional, per entry point).
  The bot hands over on its `transfer_to_agent` tool, on the customer asking
  for a person, or when the gateway returns a `human_queue` fallback.
  If `ai-gateway` cannot be reached, the conversation goes straight to `queued`.
- `queued` -> ACD contact. One ACD contact per queue visit; a transfer ends the
  contact and enqueues a new one.
- A new message from the customer on a `closed` conversation reopens it if it
  closed less than `reopen_window_hours` ago (default 24), otherwise starts a
  new conversation. Email threads by `Message-ID` / `In-Reply-To` /
  `References`, then by a `[#ZC-<short id>]` tag in the subject.

### 4. Routing through the ACD (amends ADR 0005)

**Enqueue.** `channels` sends the existing `zc.<tid>.queue.cmd.enqueue` with two
new fields:

```json
{
  "channel": "chat",
  "conversation_id": "0193a1f2-...",
  "queue_name": "support",
  "caller_name": "Fatima",
  "caller_number": "+971501234567",
  "language": "ar",
  "required_skills": ["lang_ar"],
  "priority": 5,
  "preferred_agent_id": "<acd agent id of the customer's last agent>",
  "sticky_seconds": 120,
  "replaces_contact_id": "<on transfer: the contact this one replaces>"
}
```

`lang_<code>` is added to `required_skills` for a detected non-English
language only when the account's routing sets `language_skills`: the ACD holds
a contact whose skill no agent has, so it is off by default.

`channel` defaults to `voice`. For other channels `conversation_id` replaces
`call_id` (the enqueue is idempotent on it) and `caller_number` /
`caller_name` carry the customer's handle and name for the wallboard snapshot
only (never in events, as for calls). `preferred_agent_id` is the agent-id
form of `preferred_extension`, because digital agents may have no phone.

**Agent capacity.** Each agent has a capacity per channel (defaults
`voice: 1, chat: 3, whatsapp: 3, email: 2`; 0 = never offered that channel).
An agent is eligible for a digital contact when its presence is `available`,
it holds fewer active contacts of that channel than its capacity, it is not
`reserved`, `on_call` or in voice `wrap_up`, and the queue/skill rules of
ADR 0005 section 4 hold. Voice is offered only to an agent with no active
`chat` or `whatsapp` conversation (email does not block voice). An agent
keeps the `available` state while it holds digital contacts below capacity;
`agent.state_changed` gains optional `load` and `capacity` objects
(`{"chat": 2, "whatsapp": 0, "email": 1}`) and is also published when only
the load changes. Strategies apply as for voice; `longest_idle` uses the time
since the agent last received any contact.

**Offer and answer.** The ACD sends to `channels`, with the same envelope,
idempotency and attempt rules as `call.cmd.*`:

| Subject | Data |
|---------|------|
| `zc.<tid>.conversation.cmd.offer` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `agent_id`, `user_id`, `offer_timeout_seconds` (the queue's ring timeout), `auto_accept` (when set) |
| `zc.<tid>.conversation.cmd.cancel_offer` | `conversation_id`, `contact_id`, `attempt` |
| `zc.<tid>.conversation.cmd.transfer` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `target` (overflow to a non-queue target) |

Reply `{"ok": true}` means the offer was shown to the agent's desktop (for
`transfer`: done). Codes: `conversation_gone`, `agent_offline` (no desktop
connected), `tenant_mismatch`, `invalid`, `internal`.
A queue with `auto_answer` (ADR 0005) sends digital offers with
`auto_accept: true`; then `channels` assigns at once and publishes
`conversation.accepted` without waiting for a click.

**Transfer.** An agent's transfer to another queue or agent publishes
`conversation.ended` (`transferred`) for the old contact and enqueues again
with `replaces_contact_id` set to it, so the ACD counts one transfer, not an
abandon. Enqueue replies with an error, or no reply at all, park the
conversation in `backlog` and it is enqueued again every minute; repeated
enqueues of the same `conversation_id` are safe.

`channels` publishes (and the ACD consumes, as it does `call.*`):

| Type | Data | ACD effect |
|------|------|------------|
| `zc.conversation.accepted` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `agent_id` | contact answered; agent load +1 |
| `zc.conversation.offer_declined` | same + `cause` (`declined`, `timeout`, `agent_offline`) | as `call.bridge_failed` (`no_answer` -> agent away unless the queue's `no_answer_away` is false) |
| `zc.conversation.ended` | `conversation_id`, `contact_id`, `queue_id`, `reason` (`closed_by_agent`, `closed_by_customer`, `expired`, `transferred`, `bot_resolved`, `overflow`) | waiting/offered: abandoned; connected: completed, agent load -1 (no wrap-up state for digital) |

Overflow targets for digital contacts: `queue` (internal move, as for voice);
any other type is sent as `conversation.cmd.transfer` and `channels` parks the
conversation as unassigned backlog with an automatic reply (`hangup` closes
it with that reply). A presence change to `away` stops new offers at once and
keeps the agent's open conversations; `logged_out` with open conversations is
allowed, the conversations stay assigned and supervisors reassign them.
On ACD restart, connected digital contacts come back connected (they do not
make the agent `away/recovering`).

Queues gain `channels` (allowed channels, default `["voice"]`) and `number`
becomes optional for queues without `voice`. Queue statistics stay per queue;
a `by_channel` breakdown is optional and later.

### 5. Events `channels` publishes

Subjects `zc.<tid>.conversation.<event>` (one token after the domain, never
the `cmd` subjects). The stream `ZC_CONVERSATION` captures the event subjects
listed here explicitly, except `typing` and `channel_health`, which are core
NATS only. `source` `service/channels`, `correlationid` = conversation id,
CloudEvents `id` also sent as `Nats-Msg-Id`. Every conversation event also
carries `customer_id`.

| Type | Data |
|------|------|
| `zc.conversation.created` | `conversation_id`, `channel`, `customer_id`, `status`, `subject`, `language`, `account_id`, `outbound` (agent-started) |
| `zc.conversation.status_changed` | `conversation_id`, `channel`, `status`, `previous_status`, `queue_id`, `queue_name`, `agent_id`, `user_id` |
| `zc.conversation.offered` | `conversation_id`, `contact_id`, `queue_id`, `attempt`, `agent_id`, `user_id`, `channel`, `expires_at`, `preview` (first 140 characters), `auto_accept` |
| `zc.conversation.accepted`, `offer_declined`, `ended` | see section 4 |
| `zc.conversation.message_received` | `conversation_id`, `message_id`, `channel`, `author` (`customer`), `text`, `attachments[]` (id, name, type, size), `sent_at`, `status`, `subject` (email) |
| `zc.conversation.message_sent` | same, `author` `agent` / `bot` / `system`, `agent_id`, `user_id` (published when stored as `queued`; delivery follows in `message_status`) |
| `zc.conversation.message_status` | `conversation_id`, `message_id`, `status` (`queued`, `sent`, `delivered`, `read`, `failed`), `error` |
| `zc.conversation.typing` | `conversation_id`, `author` (core NATS only) |
| `zc.conversation.channel_health` | `channel`, `account_id`, `status` (`ok`, `degraded`, `down`), `detail` (core NATS only) |
| `zc.conversation.reminder.<status>` | `reminder_id`, `channel`, `status` (`scheduled`, `sent`, `skipped`, `failed`, `cancelled`), `source`, `send_at`, `ref_object`, `ref_id`, `reason`, `conversation_id`. No address or text (section 9) |

Message text is personal data: ADR 0003 section 3 now lists `conversation`
with `call`, `ai`, `ivr` and `integration`. Retention follows the tenant's
conversation retention setting (default 365 days) once retention jobs exist.

### 6. REST (`/api/v1`, audience `channels`, dev port 8100)

Agent and supervisor API (web-admin calls it on behalf of the person):
conversations (list with `assigned_to=me`, `status`, `channel`; get; messages
with cursor; reply; accept/decline an offer; close with disposition and note;
transfer to a queue or agent; outbound start for email and WhatsApp
templates), customers (search, get, edit, merge, timeline).
Admin API: web chat widgets, WhatsApp numbers, email mailboxes.
Public API (no JWT, per widget key, origin allowlist, rate limits):
`/public/v1/widgets/{widget_key}/...` for the embeddable widget, and the
WhatsApp webhook `/webhooks/whatsapp/{public_key}` (Meta signature check).
Full schema: `services/channels/openapi.yaml`.

### 7. Credentials

WhatsApp access tokens, app secrets and mailbox passwords are entered in the
admin screens, stored only encrypted (AES-256-GCM, keys `CHANNELS_SECRET_KEYS`
from `.env`), never returned by the API (write-only), never in events or logs.

### 8. Offline behaviour (appliance)

- Web chat and on-site email (IMAP/SMTP on the customer network) need no
  internet.
- Outbound messages are stored first (`chn_messages` with status `queued`,
  which is the outbox) and are retried with backoff for up to 24 hours; the agent sees `queued` until the provider
  accepts them, then `sent` / `failed`.
- WhatsApp needs a public HTTPS URL for Meta's webhook. An on-site appliance
  either exposes `/webhooks/whatsapp` through the customer's reverse proxy, or
  (later) uses a ZenConnect cloud relay that stores webhooks and lets the
  appliance pull them. Until either exists, WhatsApp is unavailable offline and
  its health shows `down`.
- WhatsApp voice calls (Business Calling API over SIP) are a separate,
  later task on the telephony side; they enter queues as `voice` contacts.

### 9. Reminders (P4-06, migration 105)

A reminder is one outbound message at a set time: an appointment reminder an AI agent arranges during a call,
or a message another system schedules. `chn_reminders` holds them; `channels` owns sending.

- **Who schedules.** Staff and services through `POST .../reminders` (source `person` / `api`), and the
  integrations service's `schedule_reminder` action (source `ai`, ADR 0023 section 12). integrations cannot mint
  tokens to call `channels`, so it inserts into `chn_reminders` in the shared database as `zen_app` under RLS,
  with the same validation, and `channels` picks the row up like any other. The one quiet-hours rule lives in
  SQL (`chn_reminder_due`), so both writers compute the same due time.
- **Quiet hours.** Per company: time zone, quiet start and end (default 21:00-08:00 UTC). A send time inside
  them moves to the end (`due_at`). With `not_after` (a booking's start) a due time after it is refused at
  scheduling (422 on `send_at`), and a reminder still held when quiet hours would pass it is skipped.
- **Sending.** A loop every 5 s takes due rows through `chn_due_reminders()` (SECURITY DEFINER, ids only, all
  companies) and sends each in its company's transaction with `FOR UPDATE SKIP LOCKED`, so a reminder arrives
  within seconds of its time and two replicas never send twice. The message is a `system` message in the
  customer's open conversation on that account, otherwise in a new closed conversation (`close_reason`
  `reminder`); a reply starts a normal conversation. It then goes through the outbox like any message. WhatsApp
  uses the company's approved template (`{{1}}` name, `{{2}}` text) because a reminder is outside the 24-hour
  window; no template set means `failed` with a reason. The account is the one in the settings, else the only
  switched-on account of that kind.
- **Opt-out across channels.** `STOP` / `توقف` (and the other stop words) over SMS or WhatsApp sets
  `chn_customers.messages_opted_out_at`; `START` clears it; staff can set or clear it
  (`PATCH customers/{id}` `messages_opt_out`). Merged customers share it. At send time an opted-out customer, or a
  number on an active `dialer_dnc` entry, is `skipped` with the reason, on every channel.
- **Cancelling.** `POST .../reminders/{id}/cancel`, and integrations cancels a booking's reminders when
  `change_booking` moves or cancels it, or when the booking write is undone.
- **Personal data.** Events carry no address or text. Customer erasure (ADR 0034) deletes a customer's reminders
  (count `reminders`).

## Consequences

- One router, one set of queues and agents, one wallboard: digital contacts
  appear in the same statistics as calls.
- The ACD engine needs per-channel load instead of one contact per agent; the
  voice rules and the simulation tests stay as they are.
- Agents need the desktop open to receive digital offers (`agent_offline`
  otherwise), which is also how voice works for WebRTC agents.
