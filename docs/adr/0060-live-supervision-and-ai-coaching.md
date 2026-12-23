# ADR 0060: Live supervision (listen, whisper, barge) and AI coaching

- Status: proposed (draft pull request)
- Date: 2026-12-22
- Owners: `services/web-admin` (rules, record, screens), `services/pbx-control` (joining the call),
  `services/conv-intel` (AI moments); migrations `160_live_monitoring.sql` and `161_coaching_ai.sql`
- Builds on: ADR 0004 (call commands), ADR 0010 (conversation intelligence), ADR 0024 (AI off switches),
  ADR 0027 (audit log), ADR 0034 (data erasure), ADR 0035 section 12 (supervisors limited to their queues)

## 1. Who may listen, and is the agent told

The product owner has not decided this yet, and the law differs between countries. So it is a company setting with
the most cautious default:

| Setting | Default |
|---------|---------|
| Listening to live calls | **off** for every company until an administrator switches it on |
| Who | supervisors and administrators; a supervisor limited to their queues only on calls of those queues |
| Agent told | **always**: two beeps on the agent's phone and a banner in Arabic and English with the supervisor's name |
| Calls | calls that came through a queue only, not direct calls |
| Ways | listen, whisper and barge (each can be taken away) |

Only an administrator changes the settings. Taking a right away ends the sessions it covered at once. Demo companies
with simulated calls count as switched on, because nobody real is on those calls.

## 2. How a supervisor joins

web-admin checks the rule, writes the record (`live_monitor_sessions` and the audit log) and only then asks
pbx-control (`call.cmd.monitor`, ADR 0004). If the record cannot be written, nobody listens. pbx-control rings the
supervisor's own phone and, when it is answered, attaches it to the **agent's** leg with FreeSWITCH `eavesdrop`:

| Way | Agent hears the supervisor | Customer hears the supervisor |
|-----|------|------|
| listen | no | no |
| whisper | yes | no |
| barge | yes | yes |

- The session ends when the agent leaves the call, also when the call moves on to somebody else, and when the agent's phone is
  connected to another call (`agent_left`). A colleague whom the agent calls to ask something (`*4`) is not another call:
  FreeSWITCH's `originator` names the agent's leg there. The same goes for a call that the agent placed. FreeSWITCH also ends the session by itself, so while `pbx-control` is down too.
- Nothing is heard before it is allowed. The phone that answers is parked in silence and attached only when FreeSWITCH has
  confirmed that no payment is being taken and has played the notice to an agent who must be told.
- Whatever cannot be confirmed (a refusal, a timeout, a lost event socket) ends the session, never the customer's call. A
  hangup of the supervisor's phone that is not confirmed is repeated until it is; until then `pci_pause` answers
  `monitored` instead of ok. After every new event socket the sessions are compared with FreeSWITCH.
- During a payment pause the supervisor hears silence and cannot speak; a session cannot start then. This goes for a payment
  on the call and for one on the leg that is listened to.
- Keys on the supervisor's phone do nothing. The way changes only through the console, so every change is recorded.
- All registered phones of the supervisor ring, each on its own channel. The result of the originate job names the one that
  answered, and only that one is attached. The agent is likewise joined on the phone that answered the call.
- The supervisor's phone is offered the codecs of the agent leg's rate only. `eavesdrop` paces by the target's rate, and
  an Opus phone on an 8 kHz call got a third of the audio.
- web-admin compares its open records with pbx-control every minute and after a restart, and closes what is gone.
- An agent's screen gets the monitor events only when the company tells its agents.

Audit actions: `live.monitor.settings_changed`, `requested`, `joined`, `mode_changed`, `mode_refused`, `ended`. The record
holds no caller number or name. The service cannot delete it.

## 3. Live team

`/live-team` lists everyone signed in: state, away reason, time in it, the call, who is listening, and why somebody needs
attention: the customer's words (transcript sentiment), alerts, long call, long away, long wrap-up (limits in the same
settings). Those who need attention come first.

Away reasons are one list (`web-admin/server/src/lib/away.ts`, the ACD's `AwayReasons`): break, lunch, prayer, meeting,
training, outbound, other. They are stored in `acd_agent_state_log.reason` and reported by "Agent away time by reason".

## 4. AI coaching moments

Off until an administrator switches it on in Quality > Coaching (`coach_settings.ai_moments`): it is one more AI request for
each call, and it is about people's work. Then conv-intel reads each finished call that a person handled, after scoring,
on the gateway route `qa-score`, so the `qa_score` off switch and the AI budgets cover it.

The model gives at most four moments (to improve, or done well). A moment is kept only when:

- its quote is in the transcript, word for word; the time comes from that line, not from the model;
- it says nothing about feelings, mood, tone of voice, accent or other traits. **Nothing is inferred from voice**: the
  model sees text only, the prompt forbids it, and `qa.ParseMoments` throws such answers away;
- praise is about the agent's own words;
- the transcript says who spoke. Mixed audio without speaker labels is not read.

A failure here never holds up the summary or the score. No model, or only the offline mock: no moments.

## 5. Feedback

The AI drafts, a person decides. "Write feedback" puts a draft together from the moments the supervisor picks. It is
an ordinary text field; nothing is stored or sent before Send. The agent sees the message with the quotes, marks it as
read and can answer once. A message can only carry moments of that agent.

Quotes are not copied into the message. They are shown from `coach_moments`, whose rows now go with their conversation
(retention and customer erasure), so the customer's words do not outlive the call.

## Release order

Migrations 160 and 161 first, then `pbx-control`, `acd`, `collab`, `conv-intel`, `reporting` and `web-admin` together.
An older pbx-control answers nothing to `call.cmd.monitor`, and the console then says that the phone system did not answer.

## Not proven yet

Tested with a real FreeSWITCH and synthetic tones (`tests/monitoring`), not with people on desk phones over the live
trunks. The AI prompt was tested for its checks, not for how good its choices are on real calls.
