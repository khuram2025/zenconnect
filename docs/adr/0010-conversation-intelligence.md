# ADR 0010: Conversation intelligence (transcripts, copilot, summaries, QA) and the shared speech-to-text layer

- Status: Accepted
- Date: 2026-12-02
- Owner: `services/conv-intel`
- Builds on: ADR 0003 (subjects, envelope, REST, auth, data), ADR 0004 (call facts),
  ADR 0008 (media streams, telephony thread; number taken at merge)

## Context

The plan's agent copilot, after-call summaries and auto-QA need the words of
every human-handled call. The AI voice agent runtime needs speech-to-text too.
No AI or speech keys exist yet, the appliance may have no GPU, calls are in
English and Arabic, and some tenants are in the EU, where inferring workers'
emotions is prohibited (AI Act Art. 5(1)(f)) and scoring workers needs human
oversight. Card numbers must never reach transcripts, events or models.

## Decision

### 1. One service, one speech layer

`services/conv-intel` (port 8102, JWT audience `conv-intel`) owns speech-to-text
for the whole platform. Its `speech.Recognizer` interface has providers
`mock`, `whisper` (OpenAI-compatible transcription servers, local or cloud) and
`deepgram`; more are added behind the same interface. Providers are tried in
order; tenants with `on_prem_only` never reach a cloud provider. The voice agent
runtime does not build STT adapters; it calls the endpoint in section 3.

### 2. Live audio in

On `zc.<tid>.call.bridged`, if the tenant's mode is `live`, conv-intel requests
`zc.<tid>.call.cmd.media_stream_start` `{call_id, mode:"listen", legs:"both",
sample_rate:16000, url, token}`. The media gateway connects to
`ws://<host>:8102/media/v1/streams` and sends:

- `{"type":"start", stream_id, call_id, tenant_id, sample_rate, channels, legs, token}`;
- binary 20 ms L16 little-endian frames, stereo interleaved (ch0 caller, ch1 agent),
  or mono with `channels:1, legs:"mixed"` (speaker `unknown`, no sentiment,
  QA flagged for review);
- `{"type":"dtmf"}` (ignored, never stored), `{"type":"pause","reason":"pci"}` /
  `{"type":"resume"}` (audio between them is dropped; a system line marks the gap),
  `{"type":"stop"}`.

The token is an HMAC over (tenant, call, expiry) with `MEDIA_TOKEN_KEY`; streams
for calls conv-intel does not follow are refused. On `call.ended` it sends
`call.cmd.media_stream_stop`. In `post_call` mode, `call.recording_ready
{call_id, path, channels}` (path relative to the read-only recordings mount)
is transcribed instead. Call events are consumed from `ZC_CALL` with durable
consumer `conv-intel-calls`.

Digital conversations (ADR 0009) are consumed from `ZC_CONVERSATION` with
durable consumer `conv-intel-conversations`: `message_received` /
`message_sent` become transcript lines keyed by `conversation_id` (as
`call_id`; `whatsapp` is stored as channel `chat`; bot and system messages as
speaker `system`; `start_ms` from `sent_at`), `accepted` sets the evaluated
agent, and `ended` with any reason but `transferred` runs the summary and QA.
Silence and talk-ratio QA rules are N/A for text.

### 3. Streaming STT for other services

`GET /api/v1/tenants/{tid}/speech/stt` (WebSocket; `Authorization: Bearer` or
`?access_token=`; services, `tenant_admin`, `developer`):

| Direction | Frame |
|-----------|-------|
| client → | `{"type":"config", call_id, language_hints:["en","ar"], sample_rate:8000\|16000, encoding:"l16", channel_label}` first |
| ← server | `{"type":"ready", provider}` |
| client → | binary 20 ms mono L16 frames |
| ← server | `{"type":"partial", text, lang, start_ms, end_ms, confidence}` at most 300 ms apart while speech continues (text may be empty when the provider has no interim text) |
| client → | `{"type":"finalize"}`: flush now |
| ← server | `{"type":"final", text, lang, start_ms, end_ms, confidence, from_finalize}` |
| client → | `{"type":"config", language_hints}` mid-stream: change language hints |
| ← server | `{"type":"error", code, message}` |

`lang` is BCP-47. All text is already card-redacted (section 4).

### 4. Card data

Every recognition result passes the deterministic redactor before anything
else sees it: 13-19 digit runs passing Luhn (or failing Luhn with card words
near), in digits, English digit words, Arabic-Indic digits or Arabic number
words; CVV after security-code phrases; expiry after expiry phrases. Finals
ending in digits are held up to 2 s and merged with the next final so a number
split across results is caught (`finalize` releases them at once). Partials
mask every run of 4+ digits. API-fed text goes through the same redactor. The
store rewrites any remaining 13+ digit run, and `insight_segments` and
`insight_summaries` have a CHECK refusing 13-19 digit runs.

### 5. Events (domain `insight`, stream `ZC_INSIGHT` capturing `zc.*.insight.*`)

All use the ADR 0003 envelope, `correlationid` = `call_id`, `subject` = `call/<call_id>`,
`dataschema` = `zc.insight.<event>/v1`, and carry `call_id`, `agent_extension`, `queue_id`.

| Event | Data |
|-------|------|
| `segment_transcribed` | `segment_id`, `seq`, `speaker` (customer, agent, system, unknown), `text`, `lang`, `start_ms`, `end_ms`, `confidence` |
| `live.segment_partial` | core NATS only, not stored: `speaker`, `text`, `lang`, `start_ms`, `end_ms` |
| `sentiment_scored` | `speaker` (always `customer`), `score` (-1..1), `label`, `trend` (rising, steady, falling), `method`, `at`, `segment_end_ms` |
| `suggestion_made` | `suggestion_id`, `kind` (reply, next_action, knowledge, compliance, action), `source` (rule, knowledge, model), `title`, `text`, `citations [{article_id, title}]`; kind action also `action {tool, arguments}` (P2-11); P2-09 replies also `language`, `english` (the reply in English when the customer's language is not English), `rephrase_of` |
| `segment_translated` | a live line in the other side's language (P2-10): `segment_id`, `seq`, `speaker`, `lang` (source), `target_lang`, `translation`, `translation_ms` |
| `suggestion_used` | the agent pressed Use reply (P2-09): `suggestion_id`, `by`, `at` |
| `detected_updated` | core NATS and stream, the live "detected so far" chips (P2-09): `chips [{kind, label, value}]` (kind language, reference, email, sentiment, wants_person) |
| `action_run` | a copilot action the agent ran (P2-11, ADR 0023 section 9): `copilot_action_id`, `tool`, `status` (succeeded, failed, refused, needs_approval, needs_confirmation), `summary` (chip text), `reason`, `run_id`, `suggestion_id`, `by`, `approval_id`, `approved_by`, `at` |
| `approval_requested` | an agent's copilot action waits for a supervisor (ADR 0023 section 9, migration 082): `copilot_approval_id`, `call_id`, `tool`, `status` pending, `requested_by`, `agent_extension`, `approver_roles`, `reasons`, `expires_at` (no arguments) |
| `approval_decided` | a supervisor approved or refused it: the same fields with `status`, `decided_by`, `decided_role`, and `copilot_action_id`, `run_status`, `summary` of the resulting run |
| `approval_expired` | nobody decided in time: the same fields, `status` expired; the resulting run is `refused` |
| `alert_raised` / `alert_resolved` | `alert_id` (stable per call and kind), `kind` (negative_sentiment, escalation_risk, compliance, long_silence), `severity`, `message` |
| `summary_generated` / `summary_confirmed` | `summary`, `disposition`, `fields`, `status`, `method`, `contact_id` (`confirmed_by` on confirmed) |
| `evaluation_completed` | `evaluation_id`, `contact_id`, `agent_id` (acd_agents.id), `extension`, `scorecard_id`, `scorecard_name`, `scorecard_version`, `score_pct`, `passed`, `auto_fail`, `evaluator` (ai, human), `status` (auto, reviewed, disputed, resolved), `needs_review`, `evaluated_at`, `sections [{name, score_pct}]`, `customer_sentiment` (positive, neutral, negative, null). Re-published with the same id after reviews; consumers keep the latest. |

| `insights_generated` | `contact_id`, `reason`, `topics`, `trackers` (names), `action_items` (count), `agent_talk_ratio`, `silence_ms`, `overtalk_ms`, `method` (model, rules). Full detail at `GET .../conversations/{call_id}` (`insights`). |

`insight` joins the ADR 0003 list of domains allowed to carry personal data;
its retention is the tenant's `retention_days` (default 90).

### 6. Models

Every model call goes through `services/ai-gateway` with routes `copilot`,
`call-summary`, `qa-score` and `call-insights` (tenants without those routes use `default`).
Prompts mark transcripts and articles as data, not instructions. Outputs are
validated: suggestion kinds whitelisted, citations limited to the articles
offered, dispositions limited to the tenant's codes, QA quotes checked against
the transcript. If the gateway is absent, failing or only the offline mock,
summaries are extractive and AI scorecard questions are left for a person.

Coaching moments (ADR 0060, migration 161) use `qa-score` too: when the company switched them on, each finished call a
person handled is read once for a few moments, stored in `insight_coaching` with quotes checked against the transcript.

### 7. Sentiment and worker scoring

Sentiment is computed from the customer's text only; the code refuses any other
speaker, and nothing is inferred from voice. QA evaluations of agents are drafts
until a person acts: agents see and dispute only their own (mapped through
`acd_agents.user_id`), supervisors review or resolve with per-criterion
overrides, and every action is appended to `insight_evaluation_events`. Tenants
can set `qa_requires_review` so AI answers stay provisional until reviewed.

### 8. Data

Migration `011_insight.sql` (tables `insight_*`, all `FORCE` RLS). Scorecard
versions and the oversight trail are append-only for the app. Cross-tenant work
(due post-call jobs, live-call recovery, retention) uses `SECURITY DEFINER`
functions owned by `zen_definer` that return ids only.

### 9. Transcripts from recordings (added 2026-12-05 with ADR 0021)

Recorded calls are stereo and `call.recording_ready` carries `channel_roles`
(`customer,agent`; `agent,customer` when an extension called out). conv-intel
transcribes each channel separately, so speakers are labelled without
diarisation. In live mode a recording that arrives before `call.ended` is
retried until the call ends; `call.ended` with `recording: true` queues the
post-call job 3 minutes later when the live transcript is empty or unlabelled
(or the tenant chose `recording_transcripts: always`), the stereo transcript
then replaces the live lines (`conversation.source` = `recording`) and the job
runs at once. conv-intel also follows `call.answered` (with
`answered_by_extension`) so calls without ACD are analysed. Transcript search
matches a stored `search_tsv` = `to_tsvector('kb_text', kb_normalize(text))`
(migrations 101-102, replacing 021's 'simple' index: under FORCE RLS a
full-text index is never used for zen_app because `@@` is not leakproof, so
the tenant's lines are scanned and the vector is computed once, on write),
the knowledge base's Arabic / English normalisation and stemmers, so Arabic
spellings of a word find each other;
tracker, reason-keyword, copilot and QA phrase matching and Ask's topic
matching fold text with the same rules (kbtext.Normalize) (build plan P5-10).
Call insights live in `insight_call_insights` (migration 021).

Speech provider keys chosen in the console (ADR 0016) are read from the AI
gateway per tenant and task (`stt-live`, `stt-batch`), cached for 60 s and
never logged; without picks the service's own `SPEECH_PROVIDERS` apply.

### 10. Suggested reply in the customer's language (P2-09, added 2026-12-16)

Each finished customer sentence on a live call starts one suggested reply
(kind `reply`), at most one in flight per call; a sentence that arrives
meanwhile replaces the waiting one, so the agent always sees a reply to the
latest thing said. The customer's language comes from the segment's `lang`,
else the conversation's, else the script of the text. The knowledge base is
searched with the last two customer lines in that language, falling back to
any language. With a model (gateway configured and `model_suggestions` on) the
reply is asked for as JSON `{reply, english, citations}` within an 1800 ms
budget, `english` kept only when the language is not English and citations
only to articles offered. Without a model (mock or no key) the reply is the
best-matching passage of the article, so there is no English line.
Rephrase (`POST .../suggestions/{id}/rephrase`, live calls only) asks the model
for another wording or takes the next passage; `rephrase_of` links it.
Use reply (`POST .../suggestions/{id}/use`) stamps `used_at` / `used_by` once
and publishes `suggestion_used`. "Detected so far" chips (language, order or
reference numbers, e-mail, customer sentiment, asked for a person) are kept in
memory per live call, published as `detected_updated` when they change and
served at `GET .../conversations/{call_id}/detected`. Migration 106 adds
`language`, `english`, `rephrase_of`, `used_at`, `used_by` to
`insight_suggestions`.

### 11. Live translation (P2-10, added 2026-12-16)

Each finished live segment not in its reader's language is translated through the AI gateway route
`translate` (its own task in the model catalogue; the copilot off switch covers it): the customer's lines
into the agents' language (setting `translate_to`, default `en`), the agent's lines into the customer's latest
language. The source language is the recognizer's, else the letters. At most three translations run at once
per call, and one not ready within 1400 ms of the segment is dropped, so a late line never appears out of
place (the plan's target is 1.5 s). The translation is stored on the segment (`translation`,
`translation_lang`, `translation_ms`, migration 107, same card-number rule and erasure as the text) and
published as `segment_translated`. With only the offline mock there is no translation and
`GET .../detected` reports `translation: no_model`; `live_translation: false` turns it off (`off`).

### 12. Voicemail to text (added 2026-12-22, migration 156)

Off until a company turns it on (`pbx_voicemail_policy.transcribe`, console: Dial codes and voicemail). When a
caller has left a message, pbx-control requests `zc.<tid>.insight.cmd.voicemail_transcribe` with
`{message_id, extension, path}`, the path being `<profile>/<company domain>/<extension>/msg_<id>.wav` under the
voicemail volume (mounted read-only, `VOICEMAIL_DIR`). conv-intel refuses a path that is not in that extension's
box of that company, reads at most ten minutes with the batch speech chain (the AI settings provider first, the
on-premises rule kept, card numbers masked before the text leaves the stream) and never with the offline mock,
whose text is a placeholder. Two messages are read at once; more wait.

The reply is `{ok: true, text, language}` or `{ok: false, code}` with `off`, `unavailable` (no provider),
`no_speech`, `not_found`, `invalid` or `failed`. The text is stored in `voicemail_transcripts`, which web-admin
joins to the mailbox list (`GET .../me/voicemail`, `transcript`). A second request for the same message gets the
stored answer.

The voicemail e-mail is in pbx-control's spool before the request is sent and is held for at most 90 seconds, so
a slow or absent speech service delays the mail and never loses it. A text that comes later is only in the app.

The text lives as long as the message: pbx-control deletes it when the message is deleted in the console, in the
phone app, after an "attach and delete" e-mail or by voicemail retention, and once a day removes the texts of
messages deleted from a phone's voicemail menu. pbx-control's database role can delete texts but not read them.

## Consequences

- The agent desktop and wallboard switch from simulated data to `insight.*`
  events with no shape changes beyond `call_id` naming; reporting reads
  `evaluation_completed`; CRM sync can write `summary_confirmed` to the call log.
- One STT integration serves copilot and voice agents; provider changes are one place.
- Quality of speech and model output is unmeasured until keys and the speech
  bake-off exist; the service runs end to end without them.
- conv-intel holds two recognizer streams per live call; capacity planning
  for the appliance must include them (`MAX_MEDIA_STREAMS`, default 200).
