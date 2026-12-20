# ADR 0022: One conversation and customer model

Status: Accepted for test builds (build plan P0-06, P1-01), pending owner review. Needs approval from the owners of `reporting`, `conv-intel`,
`channels`, `acd` and `voice-agent`. The ADR number may clash with ADRs on review branches; renumber on merge.

## Context

The sales deck's analytics, call intelligence and "Ask your contact center" screens all count *conversations*:
who handled one (AI or person), who resolved it, in which language, why the customer got in touch, how it ended,
how the customer felt and what they scored it. Today each service keeps its own partial record:

| Record | Service | Key | What it knows |
|---|---|---|---|
| `cdrs`, `rpt_calls` | phone system, reporting | `call_id` | timing, numbers, extensions, hang-up cause |
| `acd_contacts`, `rpt_queue_legs`, `rpt_offers` | acd, reporting | `contact_id` + `call_id` | queue, wait, SLA, agent, abandon |
| `rpt_ai_sessions` | reporting (from `voice.ended`) | `session_id` + `call_id` | AI agent, turns, outcome, handoff, tools |
| `chn_conversations`, `chn_messages` | channels | conversation id | chat / WhatsApp / email thread, agent, close reason |
| `insight_conversations`, `insight_call_insights` | conv-intel | `call_id` (text) | transcript, sentiment, reason, topics, summary |
| `chn_customers`, `chn_customer_identities` | channels | customer id | name, language, phone / email / web visitor |

There is no single id that ties a call that started with the AI agent, waited in a queue, was transferred and was
followed up by WhatsApp. "Resolved by AI" cannot be computed, and the customer profile only exists for digital
channels (voice callers are not linked to it).

## Decision

### 1. A conversation id on every interaction

- `conversation_id` is a UUIDv7. It is created by the first service that sees a new customer interaction:
  pbx-control for an inbound or outbound call (`call.started`), channels for a new thread
  (`conversation.created`).
- For voice it is the `call_id` itself when the call id is a UUID (FreeSWITCH uuids are), so no extra lookup is
  needed and existing events already carry it. For digital channels it is `chn_conversations.id`.
- Every event about the interaction carries it in the CloudEvents `correlationid` (already true for `call.*` and
  `voice.*`) and, new, in `data.conversation_id` for `queue.contact.*`, `insight.*`, `message.*` and `csat.*`.
- A transfer, an AI-to-human handover and a callback keep the conversation id. A new call from the same customer
  is a new conversation, linked by the customer id (repeat contacts are then a query, not a field).

### 2. Segments

A conversation is an ordered list of segments: `ai` (one voice-agent or chat-bot session), `queue` (one wait in
one queue), `agent` (one person handling it), `ivr`, `voicemail`, `callback`. Each segment has
`started_at`, `ended_at`, the handler (`agent_id` / AI `agent_id` / queue id) and an outcome. The segments come
from events the services already publish; no service has to change how it works, only add the id.

### 3. Conversation facts (one row per conversation)

| Field | Source |
|---|---|
| `channel`, `direction`, `started_at`, `ended_at`, `language` | first and last events |
| `customer_id` | customer resolution (section 4) |
| `handled_by` (`ai`, `agent`, `ai_then_agent`, `self_service`, `none`) | segments |
| `resolved_by` (`ai`, `agent`, `none`) | last segment with outcome `resolved`/`contained`, else `none` |
| `reason`, `topics` | conv-intel insights (`insight.insights_generated`) or the AI intent |
| `outcome` (`resolved`, `handed_over`, `abandoned`, `callback`, `voicemail`, `failed`) | segments |
| `sentiment_start`, `sentiment_end` | conv-intel |
| `csat` (1-5, nullable) | post-call survey (migration 054 on review branch) |
| `first_contact_resolution` | no new conversation from the same customer within N days (tenant setting, default 7) |
| `wait_seconds`, `talk_seconds`, `ai_seconds`, `transfers` | segments |

### 4. One customer profile

- `chn_customers` becomes the company-wide customer table (kept under its name to avoid a rename; a view
  `customers` is added). `chn_customer_identities.kind` gains `whatsapp` and `crm` (value `<connector>:<record id>`).
- Voice: on `call.started` with a caller number, reporting looks up the `phone` identity (E.164) and links the
  conversation; unknown numbers create a customer only when the call is answered or reaches an AI agent (no
  profiles for robocalls). integrations' `crm_lookup_contact` adds the `crm` identity when it finds a match.
- Merges keep `merged_into` (already there). Deleting a customer (privacy request) deletes identities and blanks
  the link on conversations, which stay for statistics.

### 5. Who owns it

`reporting` builds and owns the read model (`rpt_conversations`, `rpt_conversation_segments`) from JetStream, the
same way it builds `rpt_calls` today. It is the only writer. Other services read it through reporting's API, never
by joining its tables. The customer tables stay with `channels`; reporting writes the voice identities through
channels' API (`POST /customers/resolve {kind, value}` → `customer_id`), so there is one writer per table.

### 6. Rules that keep it correct

- Events can arrive out of order and twice: segment rows are keyed by `(tenant_id, conversation_id, kind,
  source_id)` and upserted; facts are recomputed from segments, not incremented.
- A conversation with no event for 24 h is closed with `outcome = failed` if it never ended (lost events).
- RLS on `tenant_id` like every table (ADR 0003).

## Consequences

- One query answers "conversations by language, handled by AI, resolved by AI, by reason, last 30 days", which the
  analytics, insights and Ask screens need (build plan P1-01, P1-09, P2-16).
- Services add `conversation_id` to some events: acd (`queue.contact.*`), conv-intel (`insight.*`), channels
  (`message.*`). Additive, no consumer breaks.
- Backfill: a one-off job builds conversations for existing `rpt_calls`, `rpt_ai_sessions` and
  `chn_conversations`; reasons and sentiment only where conv-intel has insights.

## Migrations

`deploy/compose/migrations/068_conversation_model.sql` (was drafted as 064, which is taken):
`rpt_conversations`, `rpt_conversation_segments`, the `customers` view, identity kinds `whatsapp` and `crm`,
`rpt_settings.fcr_days`, and the SQL functions reporting uses:

- `rpt_conversation_refresh(tenant, call_id)` rebuilds one call's segments and facts from `rpt_calls`,
  `rpt_queue_legs` and `rpt_ai_sessions`. reporting calls it in the same transaction as every `call.*`,
  `queue.contact.*` and `voice.ended` event, so order and redelivery do not matter.
- `rpt_conversation_close_stale(tenant)` closes conversations with no event for 24 h as `failed`.
- reporting's conversation builder backfills calls that have no conversation (older calls, demo data written
  straight to `rpt_calls`) once a minute, 2000 calls per tenant per round (`REPORTING_CONVERSATIONS=off` stops it).

`069_conversation_csat_fcr.sql` adds CSAT (the post-call survey's 1-5 answer to a question tagged `csat`, `rating`,
`satisfaction` or `score`; a finished survey updates its conversation through a trigger) and first-contact resolution
(resolved, and no other conversation from the same customer number within `rpt_settings.fcr_days`; provisional until
a repeat contact turns it false). The number is not stored: `contact_key` is a per-company hash of its last nine
digits, hidden from report readers. `model_version` records the rules a row was built with; the builder rebuilds
older rows.

`070_customer_voice_link.sql` (P1-02) links calls to customers: `chn_resolve_phone_customer()` holds channels' phone
identity rules (E.164, one customer per number, merges followed) and creates a profile only for a handled call.
reporting serves a customer's conversations at `GET /tenants/{tid}/reporting/customers/{id}/conversations` (agents
too); the console's customer panel shows who handled each call, AI resolution and CSAT.

Version 1 (build plan P1-01) covers voice calls with an outside party. Still to come: digital conversations from
channels events, reason/topics/sentiment from conv-intel
(P2-14).

## Open questions

1. Is a callback the same conversation (proposed: yes) or a new one linked to it?
2. Should an internal call (extension to extension) be a conversation at all (proposed: no, calls only)?
3. FCR window default 7 days, or per queue?
