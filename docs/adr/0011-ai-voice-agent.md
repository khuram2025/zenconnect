# ADR 0011: AI voice agent runtime and media streams

Status: accepted
Date: 2026-12-02

## Context

The plan puts AI call handling at the centre of the product: an AI agent answers or
takes over a call, talks in Arabic or English, uses tools under policy, and hands the
caller to a human with a short brief. The model and tool policy already sit behind
services/ai-gateway (ADR 0003 section 5). The PBX side (pbx-control, ADR 0004) and the
IVR studio (ai_agent node) need to know how a call's audio reaches the AI and what comes
back. The product ships as an on-site appliance, so speech providers must be swappable
for local ones, and nothing may depend on a GPU being present.

## Decision

### 1. One service, `services/voice-agent` (port 8101)

It owns the live conversation: voice activity and turn detection, barge-in, the loop
speech-in, gateway reasoning, speech-out, tools, handoff and supervisor actions. It holds
no model keys and makes no model call except through ai-gateway. It owns no database
table: a session lives in memory for the length of the call, and everything durable is
published as events (reporting and conv-intel store them).

### 2. Opening a session

pbx-control (or the media gateway) asks for a session when the dialplan or an IVR
`ai_agent` node reaches the AI:

```
request zc.<tid>.voice.cmd.session_open      (or POST /api/v1/tenants/{tid}/voice/sessions, service token)
{ "call_id", "agent_id", "language"?, "caller_number"?, "called_number"?, "contact_id"?,
  "flow_id"?, "sample_rate"? (8000|16000), "inputs"?, "facts"?, "node"? }
reply { "ok": true, "session_id", "url", "token", "sample_rate",
        "fallback": { "type": "queue", "value", "enqueue": { queue_name, language, required_skills, priority? } },
        "last_resort": { "type", "value" } | null }
      { "ok": false, "code": "invalid|unknown_agent|at_capacity|already_active", "message" }
```

- `facts` are trusted context (for example `identity.verified` set by an IVR PIN check).
  They feed the gateway's binding tool authorisation; the model never sets them.
- `node` carries the IVR node's overrides: instructions, language, max_turns, timeout_s,
  outcomes, outputs.
- The call is idempotent per `call_id` until the stream connects.
- `token` is an HMAC token bound to session, call and tenant, valid 60 s, single use.
- On `at_capacity` the caller goes to the human queue, never to silence.
- `fallback` is where the media side sends the caller if the stream closes without an
  `end` frame (the runtime crashed or lost the network): the agent's handoff queue with
  the ACD `enqueue` block. If that transfer fails, `last_resort` (for example voicemail);
  if that is null, the route's own fallback.

### 3. Media stream (WebSocket)

The media side connects to `url?token=…` (or `Authorization: Bearer`), within 60 s.

- First frame, text: `{"type":"start","stream_id","call_id","tenant_id","sample_rate","channels","legs"}`.
  `call_id` and `tenant_id` must match the token.
- Then binary frames: 20 ms of signed 16-bit little-endian PCM at `sample_rate`. With
  `channels: 2` the frames are interleaved and channel 0 is the caller.
- Text frames from the media side:
  - `{"type":"dtmf","digit"}`: one of 0-9, *, #, A-D.
  - `{"type":"mark","name"}`: echo of a mark once the audio before it has played.
  - `{"type":"pause","reason":"pci"}` and `{"type":"resume"}` (section 6).
  - `{"type":"stop","reason"}`: the caller hung up or the call moved on.
- From the runtime:
  - Binary audio in the same format. The runtime paces it in real time and keeps at most
    60 ms ahead of the media side, so a barge-in needs no large buffer flush.
  - `{"type":"clear"}`: drop queued playback now (barge-in, takeover).
  - `{"type":"mark","name"}`: tells the runtime which part of a reply the caller heard.
  - `{"type":"end","reason","outcome"}` before it closes. pbx-control then follows the
    transfer command it already received, or hangs up.

The media side is the media gateway (PR #23, ADR 0004), the WebSocket client. Measured on
the 2 GB dev VM through Kamailio and RTPEngine (2026-12-02): play-out buffer p99 80 ms
(capped at 100 ms); `clear` to silence 35-58 ms; marks echoed 20-41 ms before the caller
hears that point; 7-29 ms added round trip compared with a FreeSWITCH echo; 40 concurrent
streams. The end-to-end target stays under 800 ms from the caller's last word to the first
agent audio; it has not been measured with real speech providers yet.

After an `end` frame, pbx-control follows the `call.cmd.transfer` the runtime sent during
the session (handoff, takeover, or `hangup` after `end_call`); with none, it hangs up. A
socket that closes without `end` runs `fallback`, then `last_resort`, then the route's
fallback, then voicemail (section 2).

### 4. Domain `voice` on NATS

`ai` is the gateway's domain and its stream `ZC_AI` captures `zc.*.ai.>`, so the runtime
uses its own domain `voice`. Stream `ZC_VOICE` captures `zc.*.voice.*` (events only).
Events, in the CloudEvents envelope of ADR 0003:

| Event | When |
|-------|------|
| `voice.started` | the stream connected and the agent is about to speak |
| `voice.utterance` | each final caller or agent sentence (`role`, `text`, `language`, `interrupted`) |
| `voice.approval_requested` | a tool needs a supervisor's approval (`approval_id, tool, arguments, approver_roles, reasons, requested_at, timeout_s`) |
| `voice.approval_decided` | a supervisor approved or refused it (`approval_id, tool, approved, by, role, waited_ms`; P3-04) |
| `voice.approval_expired` | nobody decided within 90 s: the action does not run and the caller goes to a person (handoff reason `policy`; P3-04) |
| `voice.handoff_requested` | the brief for the human agent (section 5) |
| `voice.taken_over` | a supervisor took the call |
| `voice.tool_denied`, `voice.tool_failed`, `voice.provider_failed` | for reporting and alerts |
| `voice.tool_called` | a tool finished: `tool`, `ms`, `turn` (no arguments or results: they can hold customer data) |
| `voice.turn_latency` | the first reply audio of a caller turn was queued: `turn`, `endpoint_ms` (caller silence before the turn was judged over), `stt_final_ms` (end of turn to final text), `model_first_text_ms`, `tts_ms`, `eot_to_first_audio_ms` |
| `voice.ended` | once per session, with the reporting payload |

`voice.ended` data: `channel`, `agent_id`, `agent_name`, `flow_id`, `language`,
`languages_used`, `intent`, `started_at`, `ended_at`, `duration_sec`, `turns`, `outcome`
(`contained | handoff | abandoned | error`), `flow_outcome`, `handoff_reason`,
`handoff_queue`, `contact_id`, `tools_called`, `barge_ins`, `ai_profile`, `outputs`, `latency_ms` (the
`voice.turn_latency` data of each turn).

Commands, request/reply, queue group `voice-agent`:
`zc.<tid>.voice.cmd.{session_open,takeover,whisper,approve,end}`. The same actions are on
REST under `/api/v1/tenants/{tid}/voice/sessions/{sid}/…` for supervisors.

A supervisor limited to their own queues (migration 115, ADR 0035 section 8) sees and steers only the live calls of AI
agents that hand over to one of those queues; other calls answer 404. web-admin puts the names and numbers of the
queues in the token (`queues`); a token without the claim is not limited. Administrators see every call.

conv-intel consumes `voice.started`, `voice.utterance`, `voice.tool_failed`, `voice.tool_denied`,
`voice.provider_failed` and `voice.ended` (durable consumer `conv-intel-voice`, migration 100): each session
becomes a conversation with call id `ai:<session_id>` (redacted lines, no live copilot or compliance timers),
its facts (outcome, handoff reason, disclosure, tool and provider problems) are kept with it, and the post-call
job scores it with the AI agents' scorecards (`applies_to = ai_agents`, starter "AI agent conversation"). A call
handed to a person keeps its own conversation for the person's part, scored with the people's scorecards.
Test calls (P2-04) publish nothing and are not scored.

`voice` carries personal data (transcripts, caller numbers) and is added to ADR 0003's
list of domains with retention limits.

### 5. Handoff to a human

The runtime hands over when the caller asks for a person, on policy, on low confidence (a
stuck tool loop, a turn limit), when a provider or the model fails, or when it meets
emergency words. It:

1. says the handoff sentence, then publishes `voice.handoff_requested` with the brief:
   `brief` (two sentences for the agent's screen or whisper), `summary`, `sentiment`,
   `intent`, `identity`, `tried`, `reason`, `language`. The gateway writes the brief when
   it can; otherwise it is built from rules, so a handoff never waits on the model.
   Since P2-06 it also carries `actions` (each tool the AI tried: `tool`, `label`, `outcome`
   one of done, simulated, not allowed, caller said no, not approved, failed; names only,
   never arguments or results), `agent {id, name}`, `turns` and `handed_over_at`.
   web-admin keeps the brief with the live call and shows it on the agent desktop while the
   call rings (`GET /tenants/{tid}/live/calls/{call_id}` -> `brief`), so the agent reads it
   before answering and does not ask a verified caller to identify again. The live stream
   carries only `{call_id}` for this event; the brief itself follows the call detail's access
   rule (supervisors, or the agent the call is offered to). Waiting time is the ACD's
   `enqueued_at`, which is the moment of the handover.
2. sends `zc.<tid>.call.cmd.transfer` with `target {type:"queue", value}` and
   `enqueue {queue_name, language, required_skills, intent, priority}` for the ACD
   (ADR 0005). `required_skills` comes from the agent's per-language skills.
3. if the transfer fails, sends the agent's fallback target (for example voicemail).

Supervisor takeover: playback stops at once and the call is transferred to the
supervisor's extension (`outcome: handoff`, reason `supervisor`). Whisper adds guidance to
the agent's instructions for the next turn and is not spoken to the caller.

### 6. Payments and PCI

The model never handles card numbers. An agent ends with outcome `payment`, and the IVR or
PBX routes to the secure payment flow. While the media side sends `pause` (`reason: pci`),
the runtime withholds caller audio from speech recognition and the transcript until
`resume`. `collect_dtmf` is described to the model as never for cards or PINs, and its `purpose`
list has no card or PIN option.

### 7. Tools

Every tool call, including the control tools `end_call`, `transfer_to_human` and
`collect_dtmf`, runs only after ai-gateway's binding authorisation says `allow`, with the
gateway's canonical arguments. The runtime supplies trusted context: `facts` (from the
session open and from tool results mapped in the agent's config), `caller_confirmed`
(keypad 1/2 or a spoken yes/no, decided without the model) and `approvals` (from a
supervisor). It fails closed. Business tools run through a configured executor (`mock`,
`http`, or `knowledge`, which searches conv-intel's knowledge base, ADR 0010).

### 8. AI modes and speech providers

The plan's five modes are profiles in the agents file: `cascade_cloud`, `cascade_local`,
`edge_local`, `dual_brain` (a fast route speaks a short acknowledgement while the main
route thinks) and `speech_to_speech`. A profile names its STT, TTS (or S2S) providers and
gateway routes. Providers declare `locality`; a profile marked `local_only` refuses any
cloud provider at load time, which is how an appliance proves no audio leaves the site.
Provider types today: conv-intel's STT socket (ADR 0010 section 3), OpenAI-compatible
`/audio/speech` (covers cloud TTS and local Kokoro or Piper servers), and simulators.

### 9. Spoken forms

Model text is normalised before TTS per sentence, in the language of that sentence's
script: money with currency names and Arabic number-noun agreement, dates, times, phone
numbers digit by digit, IBANs, e-mail addresses, order references and percentages. Agents
can add a pronunciation lexicon and choose day-first or month-first dates.

### 10. Durable sessions (build plan P2-07)

A runtime can die mid-call (crash, out of memory, `docker kill`). The caller
must reach a person within 3 s, and the person must still get a brief.

- **Caller.** The media WebSocket closes when the process dies. The media
  gateway pings every `WS_PING_INTERVAL_S` (0.5 s) with a `WS_PING_TIMEOUT_S`
  (1.25 s) timeout and waits at most `WS_CLOSE_TIMEOUT_S` (0.25 s) for the
  close handshake, so a hung process is noticed within about 2 s. (With the
  library's default 10 s close wait a frozen runtime took about 12.6 s, and
  with 1 s / 1.5 s / 0.5 s about 4 s, on ZCC; the target is the caller with
  a person within 3 s.)
  pbx-control sees a close without an end frame (`call.ai_ended` reason
  `no_end_frame`) and runs the fallbacks from `session_open`: the agent's
  handover queue, then the route's. This depends on no runtime being alive.
- **Brief and record.** Each runtime writes a checkpoint of each live session
  to the NATS KV bucket `zc_voice_sessions` (key `s.<tid>.<session>`, TTL 6 h)
  whenever the conversation changes. It also writes a heartbeat `i.<instance>`
  every second.
- **Claiming.** Every runtime follows the bucket. A session whose runtime has
  not beaten for `VOICE_AGENT_DURABLE_STALE_S` (3 s), or that marked itself
  gone, is claimed by deleting its key at the revision seen. Only one claimer
  wins. The claimer publishes `voice.handoff_requested` (brief from the
  checkpoint, reason `runtime_lost`, `recovered: true`) and `voice.ended`
  (outcome `handoff`). With one runtime (the appliance), the restarted process
  claims at start.
- **Payments.** While a card number may be spoken, the checkpoint holds no
  caller words.
- **Clean exit.** A clean stop drains for `VOICE_AGENT_DRAIN_SECONDS` (default
  5) and hands callers over itself.
- **Switch.** `VOICE_AGENT_DURABLE=0` turns checkpoints off.

`tests/phase2o_test.sh` kills and freezes the runtime mid-call on the
appliance.

### 11. Language detection and switching (build plan P5-07)

The caller's language is decided per finished caller turn, before the reply, by `voice_agent/language.py`:

- **Two signals.** The recognizer's language label and the words. Arabic letters decide against any label (a
  recognizer only writes them when it decoded Arabic); so does a sentence of four or more clear words. Arabizi
  (Arabic in Latin letters, "abi a3ref") counts as Arabic. Words both groups say ("ok", "thank you", "yalla",
  "inshallah", "salam alaikum") carry no language, and the label on them alone is too weak to switch.
- **When to switch.** At once on a clear utterance (two or more words, evidence 0.9 or more), so the reply to
  it is already in the new language; on the first telling utterance of a call that came without a language
  (greetings do not settle it); or after two weaker utterances in a row. A call with a known language (IVR
  choice, campaign, transfer) needs clear evidence from the start. Only the agent's `languages` count.
- **Effects.** The system prompt, the voice and number reading, the recognizer's language hints and the
  handoff's language skill follow `lang`; test calls show a `language` step in the debug trace. Console test
  calls type text without a label, so the words decide.
- **Messaging.** `services/channels` runs a port (`core/language.go`) over the customer's messages for the AI
  agent's answer language and stores the conversation's language when it changes, so a handover routes with the
  right `lang_<code>` skill. Both implementations are checked against `tests/data/language/calls.jsonl` (500
  synthetic calls with noisy labels, `tests/tools/gen_language_calls.py`): right by the second utterance 99.6%,
  switches followed in the same turn 100%, no wrong switches; the Go port decides identically on every utterance
  and its word lists are checked against the Python ones. Real-audio accuracy waits for the recognition bake-off
  (P5-01/P5-02); the label noise in the test calls (10% wrong, 5% missing) is an assumption until then.

## Consequences

- PBX work for AI calls is: send `session_open`, connect the stream, follow the transfer
  command. No AI logic lives in the dialplan.
- Losing the runtime mid-call loses that conversation; the media side treats a closed
  socket without an `end` frame as a handoff to the `fallback` from the session open.
- No durable session state: on restart the runtime lets live calls finish for up to 30 s,
  then hands the rest to a human, instead of resuming them.
- The speech-to-speech provider is a simulator until a vendor is chosen.
