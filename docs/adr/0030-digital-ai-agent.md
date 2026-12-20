# ADR 0030: Digital AI agent and Inbox

- Status: Accepted (build plan tasks P4-03, P4-04, P4-05, P4-07)
- Date: 2026-12-16
- Owner: `services/channels` (AI turns, Inbox API, migrations `088_digital_ai_agent.sql`,
  `089_ai_email_drafts.sql`); UI: `services/web-admin` (Inbox page, channel bot settings)
- Builds on: ADR 0009 (digital channels), ADR 0022 (conversation model), ADR 0023 (actions),
  ADR 0024 (AI off switches), ADR 0025 (service identity), ADR 0026 (AI agent registry),
  ADR 0027 (audit log)

## Context

The chat, WhatsApp and email channels had a bot that could answer from a fixed prompt and hand over to
a queue. It could not use the AI agents that the voice side publishes in the registry, it could not
take actions, nothing showed a supervisor what it had read or done, and the Inbox page listed raw
conversations without any sense of who was handling them. The sales deck promises an AI agent that
works in messaging the same way it works on the phone, an Inbox where a person can see and take over
any conversation, AI email drafts that a person approves, and a panel that shows what the AI used and
did. This ADR fixes how those parts fit together.

## Decision

### 1. One agent definition for voice and messaging

A channel account's bot settings gain `bot.agent_id`. When it names an agent, channels follows the
registry bucket `zc_ai_agents` (ADR 0026) and uses that agent's published definition: instructions,
language, tools and handoff topics. `auto` (or empty) keeps the built-in assistant. The id must match
the registry pattern; an unknown or archived agent makes the bot refuse to start a session and hand
the conversation to the account's queue, never silently fall back to another agent.

Tools go through the same path as voice:

- executor `mock`: answered locally from the definition (demo and test agents);
- executor `knowledge`: conv-intel knowledge search (see gaps);
- executor `integration`: the gateway's `/ai/tool_authorizations` decides, then integrations
  `/tools/{tool}/invoke` runs it with the grant. Write tools ask the customer to confirm first
  ("reply YES to confirm"); the confirmation is read in English and Arabic.

The built-in tools are `transfer_to_human` and `end_conversation` (outcome `resolved`), both listed in
the gateway policy. Registry tool names must equal gateway policy names, because the policy denies by
default.

### 2. Sessions and steps

Each conversation the AI handles has one row in `chn_ai_sessions` (state `active`, `paused`,
`taken_over`, `handed_over`, `ended`; agent id and version; turn count; outcome) and one row in
`chn_ai_steps` per thing the AI read or did: `source` (knowledge or lookup), `action` (a tool that
changed something, with run id and status), `control` (pause, resume, takeover, release, handover).
Every step is written in the same transaction as an audit row (ADR 0027) with target
`conversation/<id>` and `detail.step_id`; the step keeps the audit id. Audit actions:
`ai.chat.source_used`, `ai.chat.action_taken`, `ai.chat.control`, `ai.chat.draft_sent`,
`ai.chat.draft_discarded`. Integrations still writes its own `ai.action.*` rows for the run itself.

### 3. A person typing pauses the AI

When a person types in a conversation (the existing typing endpoint), channels pauses the AI session
before it publishes the typing event, so the AI stops within one second. An AI turn that is already
running re-reads the session under a lock before it saves its answer and drops the answer if a pause
arrived meanwhile. The pause lasts `AIPause` (30 s) after the last keystroke; if the person sends a
message the conversation is theirs (`taken_over`). If they send nothing, the timer resumes the AI and
it answers the customer's last unanswered message. "Take over" (supervisors) makes the takeover
explicit; "Back to <agent>" releases it.

### 4. The "Resolved by AI" rule

`chn_conversations.resolved_by` is set once, when a conversation closes, by one function
(`core.ResolvedBy`):

- `agent`: a person wrote at least one message (an approved AI draft counts as the person's message);
- `ai`: no person wrote, the AI answered at least once, nobody took it over and it was never handed
  to a queue, and it closed because the AI ended it as resolved, or because the customer left or went
  quiet after the AI's last answer;
- `none`: everything else, including overflow, abandoned conversations and staff closing without a
  reply.

Reports and the Inbox header ("AI resolved today") read only this column.

For conversation scoring (conv-intel, migration 100), `conversation.message_sent` of an AI answer carries
`ai_agent_id`, and `conversation.ended` (except a transfer) carries `ai` when an AI agent worked on the
conversation: `agent_id, state, outcome, handover_reason, language, turns, tool_calls, tools_denied,
tools_failed` (counts only, never arguments or results). A conversation no person took is scored with the AI
agents' scorecard; one a person took is the person's, scored with the people's scorecard (the AI's lines stay
system lines there, so the person is never credited with them).

### 5. Email drafts

On email, the AI never sends by default. It writes a draft into `chn_ai_drafts` (one ready draft per
conversation) and the Inbox shows "Draft ready". A person can edit it, then approve (sent as their
message, audit `ai.chat.draft_sent`) or discard. Only the conversation's assignee or a supervisor may
decide; a decided draft cannot be decided again (409). An admin may allow sending without approval
per mailbox (`bot.email_auto_send`); it is off unless set.

### 6. Inbox API and live updates

`GET inbox` lists conversations for the views `all`, `needs_person`, `mine` and `closed`, each row with
a server-computed chip (`AI resolved`, `AI handling`, `AI paused`, `Draft ready`, `With you`,
`With a person`, `Needs a person · <queue>`, ...). Agents see only their own conversations; supervisors
see the tenant. `GET inbox/stats` returns today's AI-resolved share, first reply time and open counts
in the caller's time zone. `GET inbox/stream` is SSE: supervisors receive a small hint per change
(conversation id, status, channel, author, AI state), agents receive only `refresh`, never other
people's typing. `GET conversations/{id}/ai` returns the session, steps, drafts and chip for the
"What the AI used and did" panel, whose rows link to the audit log entry.

The AI events (`conversation.ai_state`, `ai_step`, `ai_draft`) are core NATS only, not stored in
`ZC_CONVERSATION`, because the steps already live in Postgres and the audit log.

### 7. Service trust

Channels signs its own service token (ADR 0025). The gateway already trusts it. Integrations reads
the same caller directory as the gateway for copilot actions (P2-11); `AUTH_JWKS_DIR_ONLY` now lists
`channels` next to `conv-intel`, and a key from `channels.json` verifies only tokens for
`service:channels`, so it cannot act as another service.

### 8. Data rules

All three tables carry `tenant_id` with FORCE RLS on `app_current_tenant()`. `zen_app` gets only the
grants it needs. `zen_report_reader` gets column grants without customer ids, user ids or text.
Due resumes are found by the SECURITY DEFINER function `chn_due_ai_resumes()`, which returns only ids.

## Consequences

- An agent published once in the registry answers on the phone, in chat, on WhatsApp and by email.
- Supervisors can trust the "Resolved by AI" figure because one rule decides it and the panel shows
  the evidence row by row.
- Integrations and the gateway need a restart to pick up `AUTH_JWKS_DIR_ONLY` and the
  `end_conversation` policy entry.

## Gaps

- Conv-intel does not trust the channels key yet, so `CHANNELS_KNOWLEDGE_URL` stays unset and
  knowledge tools fail in messaging with "knowledge search is not connected".
- Agents (not supervisors) cannot see or take over conversations the AI still holds; only
  supervisors can in this version.
- WhatsApp templates and real mail are untested (mock providers only).
