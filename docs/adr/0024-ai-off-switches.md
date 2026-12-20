# ADR 0024: AI off switches and the fallback to people

- Status: Accepted (build plan task P0-11)
- Date: 2026-12-15
- Owner: `services/ai-gateway` (switches, migration `065_ai_feature_switches.sql`); users: voice-agent,
  pbx-control, reporting, web-admin
- Builds on: ADR 0011 (voice agent runtime and its fallback chain), ADR 0004 (call commands),
  ADR 0016 (AI settings), ADR 0023 (actions)

## Context

Every AI feature must be something a company can turn off on the spot (a bad model release, a
complaint, a regulator's question, a provider outage) without the contact center stopping. The
sales deck promises "AI first, never AI only". Before this ADR:

- there was no switch: the only way to stop the AI voice agent was to edit IVR flows;
- when the AI gateway was down, a caller sent to an AI agent heard the agent's greeting and only
  then was handed to a person, after the first model call failed;
- when the voice runtime was down, callers in a flow without an `on_error` path heard "not
  available" and were hung up.

The chat bot (channels), copilot, summaries, insights and auto-QA (conv-intel) already fall back
without AI when the gateway fails: the chat goes to the human queue, summaries and insights use the
rule-based methods, copilot is silent.

## Decision

### 1. One switch per feature, three levels

| Feature id | What it covers | When it is off |
|---|---|---|
| `voice_agent` | AI voice agents on calls (every call the voice-agent service makes) | Calls for an AI agent go straight to the agent's handover queue |
| `chat_bot` | Chat and WhatsApp bot (service:channels) | New chats go to the human queue |
| `copilot` | Live agent assist (route `copilot`) | No live suggestions; calls unaffected |
| `call_summary` | Call summaries (`call-summary`) | Agents write wrap-up notes; rule-based draft |
| `call_insights` | Call insights (`call-insights`) | Keyword topics only |
| `qa_score` | Auto-QA (`qa-score`) | Supervisors score by hand |
| `analytics` | Ask your reports (service:reporting, `analytics`) | Report builder and dashboards keep working |
| `ivr_author` | IVR and receptionist builder (`ivr-author`) | Flows are built step by step |

`all` turns every call off, including calls on the `default` route by people and developers.

A switch is off if any level says so, strongest first:

1. **Appliance**: `AI_GATEWAY_FEATURES_OFF` in the gateway's environment. Works with no database;
   the switch of last resort for the operator.
2. **Site**: `ai_platform_settings.features_off`, set by the site admin.
3. **Company**: `ai_tenant_settings.features_off`, set by the company admin. A company admin may
   turn its own features off even when the site manages its AI (`managed_by = platform`): turning
   AI off is always allowed.

### 2. The gateway enforces it

On `chat` and `tool_authorizations` the gateway works out the call's feature from the caller
(`service:voice-agent`, `service:channels`, `service:reporting` run one feature each) or else the
route, and refuses a call whose feature is off with `503 ai_feature_off {feature, off_by,
fallback}` before limits, guardrails or any model. `fallback` is the route's usual fallback, so
callers that already handle "AI unavailable" need no change. Each refusal publishes
`zc.<tid>.ai.feature.refused`; each change publishes `zc.<tid>.ai.features.changed` (`platform`
for the site).

Switches are cached for 5 seconds per company and dropped at once on the gateway that saved the
change. If the database cannot be read, the saved switches count as on and only the appliance list
applies (logged as a warning): a database outage must not turn the AI off by itself, and the
operator still has the environment switch.

`GET /api/v1/tenants/{tid}/ai/features` (any signed-in user or service of the company) lists every
feature with `enabled` and `off_by`; `PUT {off: [...]}` sets the company list (company admins);
`/api/v1/ai/platform/features` does the same for the site (site admins).

### 3. Calls never wait for an AI that cannot answer

The voice runtime asks the switch before it reserves a session (`voice.cmd.session_open`). When
`voice_agent` is off, or the gateway does not answer within 1.5 s (below pbx-control's 2 s
session_open timeout), it refuses with `ai_off` or `ai_unavailable` and the agent's handover queue
(with its language skill) as `fallback`. pbx-control already sends a refused call to `fallback`;
it now also publishes `call.ai_unavailable {call_id, agent_id, reason, message, fallback}` and the
IVR records the real destination (`queue:support`) as the node's target. A call already holding a
session keeps it (pbx-control may retry the open).

When the voice runtime itself is down, pbx-control gets no reply and uses the IVR node's
`on_error` path (required by the flow validator). Flows should point `on_error` at a queue, not
at a hang-up; the phase 1n test does.

### 4. Screens explain, they do not fail

- AI models and keys > **On and off** (company) and AI providers > **On and off** (site): one
  switch per feature, saying what happens when it is off; switches set at a higher level show as
  locked.
- New IVR: with `ivr_author` off or the gateway unreachable, the AI starts (receptionist by chat,
  describe it, templates) are disabled with a one-line reason; Blank stays.
- Agent desktop: the AI assist card says assist is off or not available instead of "listening".
- Reports > Ask: reporting turns `ai_feature_off` into "Ask your reports is turned off by your
  admin. You can still use the report builder and dashboards."

## Consequences

- One place answers "is this AI feature on", for services and screens alike.
- A company can stop its AI voice agents in one click, and callers reach people within the same
  call setup (no greeting from an AI that cannot think).
- An outage of the AI gateway costs callers at most 1.5 s before they are queued for a person.
- Switches do not stop speech-to-text for recordings or the voice runtime's own text-to-speech
  configuration; those are not model calls through the gateway.

## Test

`tests/phase1n_test.sh` (`make test-phase1n`) on the appliance, with the phase 1l DID and an IVR
flow whose `on_error` goes to the support queue:

1. switch: the company turns `voice_agent` off through the gateway API; a carrier call to the AI
   DID reaches queue `support` with no AI session (`call.ai_unavailable` reason `ai_off`), and the
   gateway refuses the voice agent's model calls with `ai_feature_off`;
2. gateway: the switch back on, the `ai-gateway` container stopped; the call reaches the queue
   (`ai_unavailable`) and the console's pages still load;
3. runtime: the gateway back, the `voice-agent` container stopped; the call reaches the queue
   through the IVR's `on_error` (`no_reply`);
4. back to normal: everything started; the switches read on.

The console screens were also checked in a browser with the gateway stopped (every company page
loads without an error message) and the new tab passed axe in light and dark at 320, 768 and
1440 px.
