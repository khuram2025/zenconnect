# ADR 0169: Screen recording of agents on recorded calls

- Status: Accepted for the build (improvement plan, phase 4)
- Date: 2026-12-22
- Owner: `services/recordings` (rules, storage), `services/web-admin` (capture and playback), `clients/desktop`;
  migration `169_screen_recording.sql`
- Builds on: ADR 0021 (call recording), ADR 0167 (encryption at rest), ADR 0004 (call commands)

## Context

Quality reviewers hear a call but do not see what the agent did. A screen shows far more than a call: card numbers
during a payment, private messages, other customers. So the question is less how to record than what must never
be stored.

## Decision

### 1. The browser records, the server decides

The console in the agent's browser or desktop app captures the screen (`getDisplayMedia`), with nothing to install.
The browser asks the recordings service every 1.5 seconds whether it may record (`GET /calls/{id}/screen`) and makes
parts of about 15 seconds. **A part leaves the browser only after an answer, asked for after the part ended, says that
nothing in it is off limits.** The service checks each part again before it stores it.

The screen is recorded only if all of this holds:

1. the company turned it on for this person's extension or queue (`rec_screen_policies`, off by default);
2. the person agreed to the current notice; the words they agreed to are kept, and changed words ask again;
3. the person shares a whole screen and has not stopped sharing;
4. the call is being recorded, and the person is on it at this moment according to the phone system.

### 2. Payments, pauses and transfers

- pbx-control announces `call.payment_pause {paused, at}`. The browser stops, cuts at one second before the pause and
  throws the rest away. The service refuses any part that touches a pause (with half a second to spare) and removes
  one that was stored before the news arrived. An agent's pause and a stop work the same way.
- The console stops the capture at once when the agent presses Pause, before the server has answered.
- The service asks pbx-control who is on the call (`call.cmd.parties`). After a transfer the first agent is no longer
  recorded. If the phone system does not answer, nothing is recorded.
- Reviewers see a gap with its reason, not a frozen picture.

### 3. Consent

The answer is `accepted`, `declined` or `withdrawn`, append-only with time and notice (`rec_screen_consents`). People can
take calls whatever they answer, and change their mind at the sign at the top of the console, which always shows
whether the screen is being recorded. Administrators see the answers. Whether consent is the right legal basis
differs by country; the settings page says to check before turning it on.

### 4. Storage, retention, access

- Parts are stored encrypted only. With encryption off, screen recording cannot be turned on. `RECORDING_ENCRYPTION=decrypt`
  leaves the parts encrypted; they are still readable with the key.
- They have their own retention (30 days by default) and never outlive the call recording. Deleting the call recording deletes
  them, and a legal hold on the call keeps them.
- Watching needs the same rights as listening. Agents can watch only their own screen. Each viewing is written to the
  audit log (`recording.screen_played`); if that fails, nothing is shown.

### 5. Playback

The call's player is the clock: play, pause, speed and jumps move the picture. Picture and sound are lined up by server
time (`started_at` in `call.recording_ready`), to within about a third of a second plus the clock error the browser measured.

## Consequences and limits

- Agents choose to share once after they open the console, and again after they reload it. Browsers do not
  allow an administrator to skip that.
- If the page is closed during a call, up to the last 15 seconds are lost.
- An application that shows card numbers outside a payment pause is recorded like anything else.
- Phones in the native mobile apps have no screen recording.
