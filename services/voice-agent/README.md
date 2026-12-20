# voice-agent

The AI voice agent runtime: it answers or takes over a call, talks with the caller in
Arabic or English, uses tools under the AI gateway's policy, and hands the caller to a
human with a short brief. Contract: [ADR 0011](../../docs/adr/0011-ai-voice-agent.md).
REST: [openapi.yaml](openapi.yaml). Port 8101.

```
caller audio ─► VAD ─► STT ─► end-of-turn ─► ai-gateway (stream) ─► sentences ─► spoken forms ─► TTS ─► paced playback
                 └──── barge-in: pause at once, confirm on real words, keep only what the caller heard ◄────┘
```

## Try it (no keys, no GPU, no other services)

```
pip install -e ".[test]"
python -m voice_agent.demo          # a simulated bilingual call, printed with timings
python -m pytest -q                 # 68 tests: simulated calls end to end, units, contracts
```

The demo shows a tool call, a caller interrupting the agent (about 60 ms of agent audio
reaches the caller after they start talking), an Arabic answer read with Arabic number
rules, and a goodbye that ends the call through the gateway-authorised `end_call` tool.

With the real gateway: start services/ai-gateway, then
`AI_GATEWAY_URL=http://127.0.0.1:8091 SERVICE_SIGNING_KEY_FILE=… python -m voice_agent.demo`,
or set `AI_GATEWAY_TEST_URL` and `SERVICE_SIGNING_KEY_FILE` and run `tests/test_live_gateway.py`.

Run the service: copy `.env.example` to `.env`, then `voice-agent` (or the Docker image).

## What it does

- **Turns.** Energy VAD with an adaptive noise floor; end of turn waits longer after "and",
  "و" and other continuation words and less after a question or a short yes.
- **Barge-in.** Playback pauses as soon as the caller speaks; "uh-huh" or "تمام" resumes
  it, real words or half a second of speech confirm the interruption. The model's
  history keeps only the part of its reply the caller heard.
- **Spoken forms.** Money (with Arabic number-noun agreement), dates, times, phone
  numbers, IBANs, e-mail addresses, order references and percentages, per sentence in the
  language of the sentence's script. Agents can add a pronunciation lexicon.
- **Tools.** Every call, including `end_call`, `transfer_to_human` and `collect_dtmf`, is
  authorised by ai-gateway with trusted context: facts from the IVR or tool results,
  caller confirmation by keypad or a spoken yes/no, and supervisor approvals. Fails closed.
  Executors: `mock`, `http`, `knowledge` (conv-intel search) and `integration` (an action in
  services/integrations, sent with the AI gateway's single-use action grant, ADR 0023).
- **Handoff.** Caller asks for a person, emergency words, policy, low confidence, turn
  limits, model or speech failure: the caller hears one sentence, then the call goes to the
  ACD queue with language skills, intent and priority, plus a brief for the human agent.
  The fallback target (for example voicemail) is used if the transfer fails. Topics that
  always go to a person (`handoff.topics` on the agent, plus the company's list in
  ai-gateway) are blocked by the gateway before any model call, and the agent hands over
  at once with reason `policy` (P2-05).
- **Supervisors.** Watch live sessions, whisper guidance, approve tools, take over, end.
- **Never silence.** Model outage goes to a keypad menu or a human; an empty reply asks the
  caller to repeat; a slow tool gets a holding phrase.

## The five AI modes

Profiles in [config/agents.dev.json](config/agents.dev.json):

| Profile | Speech | Notes |
|---------|--------|-------|
| `cascade_cloud` | cloud STT/TTS | best quality where cloud is allowed |
| `cascade_local` | on-site STT/TTS (conv-intel STT, Kokoro or Piper TTS) | `local_only`: refuses cloud providers at load |
| `edge_local` | on-site, smaller models | for appliances without a GPU |
| `dual_brain` | as cascade | a fast route says a short acknowledgement while the main route thinks |
| `speech_to_speech` | one speech-to-speech provider | simulator only until a vendor is chosen |

## Not verified yet

- Real speech providers: the conv-intel STT client is tested against its handler with a
  mock recogniser; the OpenAI-compatible TTS client has not called a real server.
- Speech-to-speech is a simulator.
- Media path latency: the wire format is fixed, the FreeSWITCH side and its latency are not
  built yet (pbx-control work, ADR 0011 section 3).
- Arabic spoken forms need a review by a native speaker, especially dialect and gender
  agreement for less common nouns.
- The handoff brief is published for the agent's screen; speaking it to the agent as a
  whisper is not built.
- Sessions are in memory only; a restart hands live calls to humans after 30 s.

## Configuration

See [.env.example](.env.example). Secrets (media secret, signing key, provider keys) go
only in the git-ignored `.env` or files it points to.

## Agents a company publishes (ADR 0026)

Besides the file, the service watches the NATS key-value bucket `zc_ai_agents`, which web-admin
writes when a company publishes, rolls back or archives an agent in the console (migration 071).
The next call uses the new version, no restart. Company definitions may use only the mock,
knowledge and integration tool executors; the knowledge and integrations addresses come from
`VOICE_AGENT_KNOWLEDGE_URL` and `VOICE_AGENT_INTEGRATIONS_URL`. A definition that does not build is
logged and the previous version stays. `VOICE_AGENT_REGISTRY=0` turns the watch off.

## When the AI is off or down (ADR 0024)

Before a session takes a call, the runtime asks the AI gateway's off switches
(`GET /api/v1/tenants/{tid}/ai/features`, cached 5 s). If `voice_agent` is off, or the gateway
does not answer within `VOICE_AGENT_FEATURE_CHECK_TIMEOUT_S` (default 1.5 s, below pbx-control's
2 s), `session_open` is refused with `ai_off` or `ai_unavailable` and the agent's handover queue as
`fallback`, and pbx-control sends the caller straight there. A gateway without the endpoint (404)
counts as on. `VOICE_AGENT_FEATURE_CHECK=0` skips the check.
