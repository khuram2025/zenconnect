# Data-flow statement: what leaves the appliance

Build plan task P6-06. Status: draft for the owner and the customer's data protection officer, checked against
the code on 2026-12-16 (branch `claude/project-thread-3lxnyd`). Re-check when a connector or provider is added.

ZenConnect runs on the customer's site as one appliance. With every item below switched off, no customer data
leaves it: calls, call and screen recordings, transcripts, chats, reports, logs and backups stay on the appliance's disks.
Each outside service is used only when a company admin turns it on and enters its account details; the keys are
kept encrypted in the database (ADR 0016, ADR 0006) and never written to logs (checked by `tests/phase6d_test.sh`).

## Outside services, by what they receive

| Outside service | Turned on in | What is sent | When |
|---|---|---|---|
| **Cloud AI models**: OpenAI, Azure OpenAI, Anthropic, Google Gemini, OpenRouter, other OpenAI-compatible endpoints | Admin settings > AI models and keys (ai-gateway) | Conversation text (what callers said, chat messages), the AI agent's instructions, knowledge-base passages, customer facts a connector returned, tool calls | Every AI answer, summary, score, copilot suggestion or topic analysis routed to a cloud model. Before sending, the gateway removes the categories the company chose (cards, IBANs, national IDs, email addresses, phone numbers: `RedactBeforeCloud`). A local model (vLLM or another OpenAI-compatible server on site) keeps all of it on site. |
| **Cloud speech**: Deepgram, ElevenLabs, OpenAI Whisper API | Admin settings > AI models and keys (conv-intel speech settings, voice agent) | Call audio (live or recorded), voicemail recordings when a company turns on voicemail to text, and the text to be spoken | Live transcription, post-call transcripts and AI voices, when a cloud provider is chosen. Card numbers are removed from transcripts as they arrive; the audio itself is not altered. Local speech keeps audio on site (speech decision pending, build plan G1). |
| **WhatsApp Business Cloud API** (Meta) | Messaging channels | Every WhatsApp message both ways, customer phone numbers, profile names, attachments | Whenever WhatsApp is connected. The on-premises API ended in 2025, so WhatsApp always passes through Meta. |
| **Messenger and Instagram** (Meta Graph API), **Telegram** | Messaging channels | Messages, sender ids, names, attachments | Whenever the channel is connected |
| **SMS provider** (adapter `sms`) | Messaging channels | Message text and phone numbers | Whenever SMS is connected |
| **Email** (the company's own SMTP/IMAP server) | Messaging channels; scheduled report emails; alert emails | Emails and attachments; report files; alert text | Whenever an email channel, report schedule or email alert is set up |
| **CRM and business systems**: Salesforce, HubSpot, Microsoft Teams (Graph), any webhook or custom action URL | Integrations | Caller number or email for look-ups; the fields of each action (notes, cases, bookings, refunds) | On each look-up (screen pop, customer card, AI tool) and action, within the company's AI permissions |
| **Public API webhooks** | Integrations > API and webhooks | Event payloads (call and conversation events, which can include numbers) | For each subscribed event, to the URL the company entered |
| **Outside AI tools** (any AI assistant that speaks MCP) | Integrations > API and webhooks > Outside AI tools | Queue figures, call totals, staff names and extensions; only if the administrator ticks them, the call list and callback requests with customers' names and numbers | Each time the AI tool asks, within what was approved (ADR 0174); each use is in the audit log. When a listed AI tool signs in (ADR 0175, off by default), the server also reads one public document from its maker and sends nothing about the company |
| **Alert notifications** (Teams, webhook, SNMP, syslog, email) | System > Alerts | Alert text (service names, numbers of calls; no conversation content) | When an alert opens or closes |
| **SIP trunk carriers** | Phone lines | Calls (audio), caller and called numbers | Every outside call; this is the phone network |
| **Power BI** (Microsoft, through the on-premises data gateway) | Not built yet (plan P1-07) | Report tables the company exposes | Only if the company installs the gateway |

Nothing else is contacted at run time: no telemetry, no usage reporting, no licence server (the licence is checked
offline), no crash reporting. Installing and updating the appliance pulls software from package registries; that
carries no customer data.

## Inside the appliance (for completeness)

- Logs: services log to Docker on the appliance (and to the ops log store when the logging override is used:
  secrets removed from every line, kept 7 days by default). `tests/phase6d_test.sh` finds no secret from `.env`,
  no signed token, bearer header, private key or password value in them. Logs can still contain phone numbers
  and SIP addresses (the phone system logs call routing; PostgreSQL logs the failing row of a refused write);
  the support bundle removes those before anything leaves (package `redact`, contentRules).
- Backups: on the appliance's backup disk; they keep erased customers until they age out (ADR 0034 section 3).
- Event streams (NATS): kept 7 to 90 days by stream, on the appliance.

## Erasure

`POST /tenants/{tid}/privacy/erase` (Audit log > Customer data) removes one customer from every store on the
appliance (ADR 0034). It does not reach copies already held by an outside service above: the company asks each
provider it uses to delete them under that provider's own terms (for AI providers, check whether the account
keeps prompts at all; most business API accounts do not train on them and keep them for a limited time).

## Open points for the owner

1. Which outside services the first customers will use (AI and speech decision at gate G1).
2. Whether the support bundle may be sent to the vendor at all, and by whom.
3. Whether PostgreSQL should log less detail (`log_error_verbosity = terse`) so refused writes never put a
   customer's row in the log, at the cost of harder support.
