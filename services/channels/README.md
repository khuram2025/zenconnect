# channels

ZenConnect's digital channels: **web chat** (with an embeddable widget),
**WhatsApp** and **email**, handled as conversations that agents answer from the
same queues as calls. Design: [ADR 0009](../../docs/adr/0009-digital-channels.md).
API: [openapi.yaml](openapi.yaml). Port 8100, JWT audience `channels`.

```
 website ── widget.js ─┐                                   ┌── zc.<tid>.queue.cmd.enqueue ──▶ ACD (one router for calls and conversations)
 Meta webhook ─────────┼──▶ channels ── chn_* tables ──────┤◀─ zc.<tid>.conversation.cmd.offer|cancel_offer|transfer
 IMAP mailbox (poll) ──┘      │  ▲                          └── zc.<tid>.conversation.<event> ──▶ ACD, web-admin, copilot, reporting
                              │  └── web-admin agent desktop (REST, below)
                              ├──▶ Graph API / SMTP (outbox with retries)
                              └──▶ ai-gateway (bot, optional)
```

## What it does

- **One customer, one history.** A customer has identities (phone in E.164,
  email, web visitor id). WhatsApp from +971... and a call from the same number
  land on the same customer; `GET .../customers/{id}/timeline` lists their chats,
  WhatsApp threads, emails and calls (from the CDRs) together. Supervisors can
  merge duplicates.
- **Routing through the ACD.** A new conversation is sent to the ACD with
  `channel`, queue, priority, skills (with `config.language_skills`, `lang_ar` is
  added for Arabic text; turn it on only when agents have that skill) and a
  preferred agent (whoever handled the customer last). The ACD offers it to an
  agent with capacity (`conversation.cmd.offer`); the agent accepts or declines
  in the agent desktop, or it is auto-accepted when the queue has `auto_answer`.
  Transfers to another queue or agent go back through the ACD with
  `replaces_contact_id`. There is no second router here.
- **When the ACD is unreachable** (NATS down, ACD stopped, appliance
  degraded) the conversation is parked in `backlog`, the customer gets the
  `offline_text`, and it is offered again every minute until the ACD answers.
  Nothing is lost.
- **Outbox.** Every outbound message is stored first (`queued`) and sent in the
  background, retried with backoff (5 s doubling to 15 min) for 24 hours.
  Permanent errors (bad address, WhatsApp re-engagement rule) fail at once with
  the reason shown to the agent. Delivery and read receipts update the message.
- **Lifecycle.** Idle chats close after 30 minutes, WhatsApp after 24 hours.
  A customer writing again within 24 hours reopens the same conversation and
  it goes back to the agent who had it. Email threads by `In-Reply-To` and
  `References`, then by the `[#ZC-xxxxxxxx]` subject tag.
- **Bot (optional).** With `config.bot.enabled` and `AI_GATEWAY_URL` set, a bot
  answers first through ai-gateway (`POST /api/v1/tenants/{tid}/ai/chat`, route
  `chat`). It hands over to the queue when the model calls
  `transfer_to_agent`, when the gateway falls back or refuses, after
  `max_turns`, or at once when the customer asks for a person ("agent",
  "human", "موظف", ...). The tenant's gateway policy must allow the
  `transfer_to_agent` tool.

### Channels

| | Web chat | WhatsApp | Email |
|---|---|---|---|
| In | widget → `/public/v1/widgets/{key}/messages` | Meta webhook `/webhooks/whatsapp/{key}` (signature checked) | IMAP poll every minute (UIDVALIDITY + last UID) |
| Out | live over server-sent events | Graph `POST /{version}/{phone_number_id}/messages` | SMTP (TLS, STARTTLS or plain on the LAN) |
| Rules | origin allow-list, rate limits per IP and visitor | free-form only within 24 h of the customer's last message, then approved templates | auto-replies and bulk mail are not answered; our own replies carry `Auto-Submitted` |
| Media | text only | inbound images, documents, audio, video (fetched from Meta on first view); outbound text and templates | inbound attachments (stored up to 10 MB each); replies are text or HTML |
| Arabic | right-to-left widget, Arabic UI strings | yes | UTF-8 and legacy charsets (windows-1256, ISO-8859-6) |

### Embedding the widget

Create a `chat` account, then put its `embed_code` on the website:

```html
<script src="https://chat.example.com/widget.js" data-key="PUBLIC_KEY" async></script>
```

`/widget/demo?key=PUBLIC_KEY` shows it on a test page. Set
`config.allowed_origins` to the website's origins.

### WhatsApp setup

Create a `whatsapp` account with `config.phone_number_id` and the secrets
`access_token` (a system user token), `app_secret` and a `verify_token` you
choose. In the Meta app, set the webhook URL to the account's `webhook_url`,
the verify token to the same value, and subscribe to `messages`. `POST
.../channel_accounts/{id}/check` tests the token.

## Configuration

See [.env.example](.env.example). Secrets (WhatsApp tokens, mailbox passwords)
are set through the API, stored encrypted with `CHANNELS_SECRET_KEYS`
(AES-256-GCM), and never returned; `secret_fields` says which are set.

## Running and testing

```sh
go run ./cmd/channels                 # needs CHANNELS_DATABASE_URL; NATS optional
go test -race ./...                   # or: ci/check-service.sh channels
```

The tests start their own PostgreSQL (the server binaries on the machine, as on
GitHub runners), an embedded NATS server with JetStream, and stand-ins for the
WhatsApp Graph API, an IMAP server, an SMTP server, the ai-gateway and the ACD.
They cover web chat end to end, offers (accept, decline, timeout, auto-accept),
the backlog when the ACD is down, transfer, WhatsApp (webhook, signature, 24-hour
window, templates, receipts, media, retries), email (threading, quoted text,
auto-replies, an Arabic windows-1256 reply), the bot handover, customers and the
timeline, tenant isolation and write-only secrets.

## Not verified yet

Nothing here has run against a real WhatsApp Business account or a real mail
server; there are none for this project yet. Before a customer relies on it:

- **WhatsApp**: built from Meta's Cloud API documentation (Graph v21.0) and
  tested against a stand-in. Check a real number end to end: webhook
  verification, signatures, templates with parameters, media download, and
  error codes. Sending images or documents is not built for WhatsApp or email
  (agents reply with text, HTML for email, or templates). **WhatsApp voice calls are not built.**
- **Offline appliances**: WhatsApp needs Meta to reach the webhook URL over the
  internet. An appliance with no inbound internet needs a relay (not built);
  until then WhatsApp messages do not arrive there, while email and web chat on
  the LAN keep working.
- **Email**: tested with an in-memory IMAP server and an SMTP sink, using
  username and password. Microsoft 365 and Gmail need OAuth2 (XOAUTH2) for IMAP
  and SMTP; that is not built.
- **Service token for the bot**: like ivr-studio, the call to ai-gateway uses
  `AI_GATEWAY_TOKEN` from the environment until web-admin issues
  service-to-service tokens (ADR 0003 tokens live 5 minutes).
- **CRM**: conversations are not logged to CRMs yet. integrations can consume
  `conversation.ended` the way it consumes `call.ended`.
