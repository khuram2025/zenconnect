# conv-intel

Conversation intelligence for calls handled by people: a live transcript and
an AI copilot on the agent desktop, after-call summaries and wrap-up codes,
and automatic QA scoring of every call against the tenant's scorecard. It is
also ZenConnect's one speech-to-text layer: the AI voice agent runtime uses
its streaming STT endpoint instead of building its own.

Go 1.26, one static binary. Dev port 8102 (ADR 0003). Contract: [ADR 0010](../../docs/adr/0010-conversation-intelligence.md).
Schema: `deploy/compose/migrations/011_insight.sql`. HTTP API: [`openapi.yaml`](openapi.yaml).

## How a call flows

```
pbx-control ── zc.<tid>.call.bridged ──▶ conv-intel ── call.cmd.media_stream_start ──▶ media gateway
media gateway ══ ws /media/v1/streams (stereo L16: caller | agent) ══▶ conv-intel
     per channel: speech provider → card redaction → transcript segment
     customer lines: sentiment, escalation phrases, knowledge search, model suggestions
     agent lines: compliance prompts (e.g. recording disclosure within 60 s)
conv-intel ── zc.<tid>.insight.* ──▶ web-admin agent desktop + wallboard, reporting, CRM sync
pbx-control ── zc.<tid>.call.ended ──▶ conv-intel: summary (AI gateway) + QA evaluation per scorecard
```

Tenants can instead choose `post_call` mode: no live copilot; the recording
is transcribed when `call.recording_ready` arrives, then summarised and scored.

Every recorded call gets a labelled transcript, live mode included: the
recordings service (ADR 0021) records calls in stereo and `recording_ready`
carries `channel_roles` (`customer,agent`, or `agent,customer` when an
extension called out). Live listen audio is mono today, so live lines have
speaker `unknown`; after `call.ended` conv-intel holds the summary and QA
for up to 3 minutes, transcribes the stereo file per channel, replaces the
live lines, and only then summarises, scores and computes insights. The
tenant setting `recording_transcripts` (`replace_mono` default, `always`,
`never`) controls this. Calls nobody followed live (no copilot, a DID call
answered by a desk phone) are picked up from the recording too; calls
between two extensions are not analysed.
Chats, WhatsApp and e-mail from the channels service arrive as
`zc.<tid>.conversation.*` events (ADR 0009) on stream `ZC_CONVERSATION`
(durable consumer `conv-intel-conversations`): each message becomes a
transcript line (customer, agent, or system for bot messages), the agent who
accepted it is the one evaluated, and `conversation.ended` (except
`transferred`) runs the summary and QA. Silence and talk-ratio rules are N/A
for text. Anything else can be fed as text through
`POST .../conversations/{call_id}/segments`.

## What is built

| Area | What it does |
|------|--------------|
| Speech-to-text | `speech.Recognizer` with providers `mock` (offline, scripted), `whisper` (any OpenAI-compatible `/v1/audio/transcriptions`: local faster-whisper, whisper.cpp, vLLM, or OpenAI), `deepgram` (streaming) and `elevenlabs` (Scribe, batch). Keys picked in the console's AI settings come first: conv-intel reads them from the AI gateway (`GET .../ai/speech/stt-live` for live audio, `stt-batch` for recordings, cached 60 s, never logged); tenants without picks use `SPEECH_PROVIDERS` (`SPEECH_FROM_AI_SETTINGS=0` turns the lookup off). Tried in order; tenants marked on-prem-only skip cloud providers. Partials at most 300 ms apart, `finalize` flushes at once, language hints can change mid-stream, languages are BCP-47. |
| STT for other services | `GET /api/v1/tenants/{tid}/speech/stt` (WebSocket): JSON config frame, binary 20 ms L16 mono, JSON `ready` / `partial` / `final` / `error` back. The voice agent runtime uses it. |
| Card data never stored | Every result passes `redact`: card numbers in digits, spoken words ("four double one ..."), Arabic-Indic digits and Arabic number words, Luhn-checked (near-cards masked too when card words are near), CVV after security-code phrases, expiry after expiry phrases. A result ending in digits is held up to 2 s and merged with the next one, so a number split across two results is still caught. Partials mask every 4+ digit run. During a payment pause (`{"type":"pause"}` from the media gateway) audio is dropped, not transcribed; DTMF frames are never stored. The database refuses any 13-19 digit run in transcript and summary text as a last line of defence. No card digit reaches NATS, the AI gateway or PostgreSQL (asserted by the end-to-end test). |
| Live copilot | Knowledge suggestions (PostgreSQL full-text search over the tenant's articles, Arabic and English), model suggestions through the AI gateway (route `copilot`, at most one call in flight per call, citations limited to the articles offered), escalation alerts on phrases such as "cancel my contract" / "أبغى ألغي", compliance prompts when the agent has not said a required phrase in time, long-silence alerts. |
| Customer sentiment only | Lexicon scorer (English, MSA and Gulf Arabic, negation, intensifiers) on the customer's text only. Agents' emotions are never inferred, and nothing is read from voice (EU AI Act Art. 5(1)(f)). Mono mixed audio gets no sentiment at all. |
| After-call summary | Route `call-summary` returns summary, disposition from the tenant's codes and CRM-ready fields. Without a model it falls back to an extractive summary (first customer line, last agent line, follow-up promise, keyword disposition). The agent edits and confirms it in the wrap-up form; `insight.summary_confirmed` is what CRM sync should use. |
| Auto-QA | Versioned scorecards: weighted sections and criteria answered by rules (`phrase`, `phrase_absent`, `silence`, `talk_ratio`, `sentiment_end`) or by a model (`ai`, route `qa-score`) that must quote the transcript; quotes not found are flagged for review. Auto-fail criteria, N/A handling, a starter scorecard in English and Arabic (`GET /api/v1/scorecards/template`). |
| Human oversight | Every evaluation keeps who did what: `scored`, `rescored`, `reviewed`, `disputed`, `resolved`, append-only. Agents see and dispute only their own; supervisors review or resolve with per-criterion overrides; calibration shows how often reviewers change each automatic answer. `qa_requires_review` keeps AI answers provisional for EU tenants. |
| Call insights | After the summary: talk time per side, agent talk ratio, silence, overtalk, interruptions, longest monologue (from line timing), why the customer called, topics and promised follow-ups (route `call-insights`, or rules without a model), and tracker hits (tenant phrase lists in English and Arabic: cancellation, complaint, billing, technical, sales interest, agent empathy by default). Published as `insight.insights_generated`. |
| Search and scorecards | `GET .../transcripts/search?q=` finds calls and chats by what was said (all words, English and Arabic, matches marked « »; agents only their own). `GET .../quality/agents` is the agent scorecard: average score, pass rate, auto-fails, disputes, per-section scores and the previous period. `GET .../insights/overview` gives supervisors top reasons, topics, trackers and dispositions. |
| Data | Tenant tables with `FORCE` row-level security; cross-tenant scans only through `SECURITY DEFINER` functions returning ids. Durable post-call jobs (retry with backoff, 6 attempts). Retention purge per tenant (`retention_days`, default 90). |

## Run it

```sh
cd services/conv-intel
go test ./...                       # unit tests + end-to-end (needs PostgreSQL server binaries; skips without)
go run ./cmd/devtoken -init dev-keys
cp .env.example .env                # set DATABASE_URL; AUTH_JWKS_FILE=dev-keys/jwks.json
set -a; . ./.env; set +a; go run ./cmd/conv-intel

TID=6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f
TOK=$(go run ./cmd/devtoken -keys dev-keys -tid $TID -sub service:dev -roles tenant_admin)
curl -s localhost:8102/api/v1/tenants/$TID/conversations/demo-1/segments -H "Authorization: Bearer $TOK" \
  -d '{"speaker":"customer","text":"My internet keeps dropping","conversation":{"channel":"voice","agent_extension":"1001"}}'
curl -s -X POST localhost:8102/api/v1/tenants/$TID/conversations/demo-1/end -H "Authorization: Bearer $TOK"
curl -s localhost:8102/api/v1/tenants/$TID/conversations/demo-1 -H "Authorization: Bearer $TOK"
```

The end-to-end test (`internal/itest`) starts its own PostgreSQL (all
migrations), an in-process NATS with JetStream, a stand-in media gateway that
streams stereo audio, the mock speech provider and a stand-in AI gateway.

## What is not verified yet

No AI or speech API key exists and there is no GPU, so:

- **Speech quality is unmeasured.** Whisper and Deepgram adapters are tested
  against local fakes of their APIs only. Which provider is good enough for
  Gulf Arabic on 8 kHz telephone audio is the plan's speech bake-off, not
  assumed here. The mock produces scripted text or "(speech, 1.4 s)".
- **Model output is unmeasured.** Prompts for suggestions, summaries and
  QA questions have not run against a real model; parsing, validation and
  fallbacks are tested with a stand-in gateway. Plan exit criteria
  (after-call work down 50%, summary accuracy 4/5) need a pilot.
- **The sentiment lexicon is a baseline**, good enough to raise alerts on
  clear cases; it is not a measured model.
- **Live audio from the real phone system** comes from the telephony
  thread's media gateway (ADR 0004 section 7), which for now sends listen
  audio as mono mixed only (stock FreeSWITCH eavesdrop cannot split the legs).
  Live copilot lines therefore have speaker "unknown" and no customer
  sentiment; the stereo recording replaces them after the call (see above).
  Tested with a stand-in gateway only.
- Docker image build not run here (no Docker daemon in this container; CI builds it).

## Not done yet

- Azure and Google speech adapters; speaker diarisation for mono recordings.
- Supervisor features: live "join this call" ranking, coaching plans, QA sampling rules.
- Service-to-service token for the AI gateway (ADR 0003 has none yet; dev uses `AI_GATEWAY_TOKEN` or a signing key registered in the gateway's JWKS).
- Embedding search for knowledge (full-text only today); URL / PDF / Confluence import.
- Mid-call recording stops: `recording_ready` then arrives while the call is live and is retried for about 25 s only.
