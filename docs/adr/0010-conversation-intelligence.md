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
| `suggestion_made` | `suggestion_id`, `kind` (reply, next_action, knowledge, compliance), `source` (rule, knowledge, model), `title`, `text`, `citations [{article_id, title}]` |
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
uses a GIN index on `to_tsvector('simple', text)` (migration 021); call
insights live in `insight_call_insights` (migration 021).

Speech provider keys chosen in the console (ADR 0016) are read from the AI
gateway per tenant and task (`stt-live`, `stt-batch`), cached for 60 s and
never logged; without picks the service's own `SPEECH_PROVIDERS` apply.

## Consequences

- The agent desktop and wallboard switch from simulated data to `insight.*`
  events with no shape changes beyond `call_id` naming; reporting reads
  `evaluation_completed`; CRM sync can write `summary_confirmed` to the call log.
- One STT integration serves copilot and voice agents; provider changes are one place.
- Quality of speech and model output is unmeasured until keys and the speech
  bake-off exist; the service runs end to end without them.
- conv-intel holds two recognizer streams per live call; capacity planning
  for the appliance must include them (`MAX_MEDIA_STREAMS`, default 200).
