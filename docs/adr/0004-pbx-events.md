# ADR 0004: PBX events and commands (provisioning in, call facts out, call control)

- Status: Accepted
- Date: 2026-12-02
- Owner: telephony (`services/pbx-provisioner`, `services/pbx-control`)
- Builds on: ADR 0003 (subjects, envelope, data access). The ACD side of the call commands is
  ADR 0005; this ADR is the PBX side of the same contract.

## Context

Other services need to:
- create extensions without editing FreeSWITCH files (web-admin);
- follow calls without talking to FreeSWITCH (CRM sync, wallboards, AI);
- drive calls: queue routing (ACD), click-to-dial (CRM), desk-phone config pushes.

Telephony owns `tenants`, `sip_subscribers` and `cdrs` (ADR 0003 §6) and is
the only thing that talks to FreeSWITCH.

## Decision

### 1. Streams never capture commands

| Stream | Subjects | Owner |
|--------|----------|-------|
| `ZC_PBX` | `zc.*.pbx.extension.*` | pbx-provisioner |
| `ZC_CALL` | `zc.*.call.*` (exactly four tokens) | pbx-control |

Command subjects (`zc.<tid>.<domain>.cmd.<action>`, five tokens) must never be
captured by a stream. If a stream captured one, JetStream would answer the
request with a PubAck before the real responder. Each owner creates its
stream idempotently and narrows its subjects if they were wider.

### 2. Extension provisioning (consumed by `services/pbx-provisioner`)

- **Subjects:** `zc.<tid>.pbx.extension.created`, `.updated` and `.deleted`.
- **Consumer:** durable pull consumer `pbx-provisioner-ext`, explicit ack,
  max 10 deliveries.
- **Type and schema:** `type` is `zc.pbx.extension.<event>` and `dataschema`
  is the same plus `/v1`.
- **`data`:** `extension` (3-6 digits, required) and `display_name`
  (optional).

How a producer adds an extension:

1. In one transaction as `zen_app`, run
   `SELECT set_config('app.tenant_id', $tid, true)` and then insert, update or
   delete the row in `sip_subscribers`. The row holds:
   - `username`;
   - `domain` (the tenant's `sip_domain`);
   - `ha1` = md5(user:domain:password) and `ha1b` = md5(user@domain:domain:password);
   - `display_name` and `record_calls`.
2. After commit, publish the event.

The event is only a trigger and carries no secrets. The provisioner then:

- reads the current tenants and subscribers as `zen_pbx_provisioner`
  (read-only RLS policy, no grant on HA1 columns);
- generates voicemail PINs for new extensions into
  `deploy/compose/secrets/sip-credentials.json` (mode 600);
- re-renders the FreeSWITCH directory and dial plans (debounced 2 s, at most
  5 s), then runs `reloadxml` and flushes registrations of deleted extensions;
- acks only after success and naks for redelivery on failure.

Malformed events, or events whose `tenantid` doesn't match the subject, are
terminated. A full resync also runs every 60 s and on SIGHUP.

A new extension works within about 2.5 s. The SIP edge reads
`sip_subscribers` directly, so authentication changes are immediate.

`tenants.json` is seed data only. It still supplies ring groups and time
conditions until a PBX feature API exists.

### 3. Call facts (published by `services/pbx-control`)

`zc.<tid>.call.<event>` events use the ADR 0003 envelope:

- `source` is `service/pbx-control`.
- `id` is a UUIDv7 and is also sent as `Nats-Msg-Id`.
- `correlationid` is `call_id`.
- `subject` is `call/<call_id>`.
- `dataschema` is `zc.call.<event>/v1`.

One `started` / `answered` / `ended` set is published per **tenant A-leg**.
That is an inbound call from the SIP edge routed in a tenant context, or a
call created by `call.cmd.originate`. This is exactly one `cdrs` row per set.
Internal legs (extension legs, ring-group branches, consult calls, ACD agent
legs) are not published as their own calls.

**Common `data` fields (all `call.started|answered|ended`)**

| Field | Type | Notes |
|-------|------|-------|
| `call_id` | UUID | FreeSWITCH A-leg uuid = `cdrs.call_uuid` = `correlationid` |
| `sip_call_id` | string | SIP Call-ID of the A-leg (as seen inside the edge) |
| `direction` | `inbound` \| `outbound` \| `internal` | `internal` = placed by a tenant extension; `outbound` = `call.cmd.originate`; `inbound` reserved for trunk calls |
| `caller_id_number`, `caller_id_name` | string | personal data, allowed in the `call` domain |
| `destination_number` | string | number being processed (after a transfer it is the new target, e.g. `zc_queue_unavailable`) |
| `extensions` | string[] | local extensions involved so far (caller, answering/bridged extensions, ACD agent) |
| `contact_id`, `queue_id` | string | only when set (ACD, via `zc_contact_id` / `zc_queue_id` channel variables) |
| `origin` | `{connector, record_id}` | only for calls from `call.cmd.originate` |

**Per event**

| Event | Extra fields |
|-------|--------------|
| `call.started` | `started_at` |
| `call.answered` | `answered_at`, `answered_by_extension` (the extension whose answer answered the A-leg; `null` when an application answered it: IVR, voicemail, echo, queue). A-leg only, sent once. |
| `call.ended` | `ended_at`, `duration_sec`, `billsec`, `hangup_cause` (Q.850 name), `recording` (bool) |
| `call.bridged` | `call_id`, `contact_id`, `queue_id`, `extension`, `agent_leg_id`, `ring_seconds` (ACD agent leg answered and bridged) |
| `call.held` / `call.resumed` | `call_id`, `extension` (the bridged agent or extension, when known). Published once per change when the tenant's call, or its agent leg, goes on or off hold: a desktop hold (`uuid_hold`) or a phone's hold re-INVITE (FreeSWITCH `CHANNEL_HOLD` / `CHANNEL_UNHOLD`). |
| `call.bridge_failed` | `call_id`, `contact_id`, `queue_id`, `extension`, `cause`: `no_answer` \| `busy` \| `rejected` \| `unregistered` \| `timeout` \| `call_gone`. Not sent for legs the ACD cancelled itself. |

All times are RFC 3339 UTC. Payloads never contain SIP passwords, HA1
hashes, voicemail PINs, SDP or media keys.

### 4. Commands served by `pbx-control` (NATS request/reply, queue group `pbx-control`)

**Request format:**

- Requests are CloudEvents envelopes with `type` = `zc.<domain>.cmd.<action>`.
  A bare JSON object is also accepted.
- Replies are plain JSON objects: `{"ok": true, ...}` or
  `{"ok": false, "code": ..., "message": ...}`.
- The subject tenant must equal the envelope `tenantid` and must own the call
  or extension. Otherwise the reply is `tenant_mismatch`.

**Common codes:** `invalid`, `call_gone`, `tenant_mismatch`, `internal`.

**`zc.<tid>.call.cmd.bridge`** (ACD offer)

Request fields: `call_id`, `contact_id`, `queue_id`, `attempt`,
`target {type:"extension", value}`, `ring_timeout_seconds`, `caller_id_name`.

- Rings the agent's extension (agent leg carries `zc_tenant_id`,
  `zc_contact_id`, `zc_queue_id`).
- When the agent answers, it bridges the agent to the waiting caller and
  publishes `call.bridged`. Otherwise it publishes `call.bridge_failed`.
- The reply `{ok:true}` means the agent leg is ringing.
- Idempotent on `(call_id, contact_id, attempt)`: a retry gets the first
  reply and does not ring again.
- A new bridge for the same call cancels any agent leg still ringing for it.

**`zc.<tid>.call.cmd.cancel_bridge`**

Request fields: `call_id`, `contact_id`, `attempt` (the last two optional).

- Hangs up the matching ringing agent leg. The caller stays on hold.
- Reply: `{ok:true, cancelled:n}`.

**`zc.<tid>.call.cmd.transfer`**

Request fields: `call_id`, `contact_id`, `attempt`, `target {type, value}`.

| `type` | `value` | Effect |
|--------|---------|--------|
| `extension` | extension | Transfer to the extension |
| `voicemail` | extension | Transfer to that extension's voicemail |
| `queue` | 80xx | Transfer to the queue |
| `hangup` | (none) | Hang up the call |
| `play` | prompt id | Play the prompt, then hang up (dialer abandon message) |
| `ivr` | `flow_id:node_id` | Replies `invalid` until the IVR runtime exists |

Ringing agent legs for the call are cancelled.

**`zc.<tid>.call.cmd.originate`** (click-to-dial)

Request fields: `from_extension`, `to_number`,
`origin {connector, record_id}`, `ring_timeout_seconds?`, `caller_id_number?`.

- Rings `from_extension` first. When it answers, it dials `to_number` in the
  tenant's dial plan.
- The reply comes once the first leg rings:
  `{ok:true, call_id}`.
- With several registered phones on `from_extension`, all of them ring and the
  reply has no `call_id`: the call is the channel of the phone that answers.
  Match its events by `origin.record_id`. `call.started` then comes when a phone
  answers. If none answers, one `call.started` / `call.ended` pair is published
  and no `cdrs` row is written.
- Errors:
  - `unknown_extension`: `from_extension` is not an extension of this tenant;
  - `no_route`: `to_number` is not one of the tenant's extensions (there are
    no trunks yet);
  - `unregistered` / `busy` / `rejected`: the first leg failed.
- The call's events have `direction: "outbound"` and echo `origin`.

**`zc.<tid>.call.cmd.dial`** (outbound campaigns, customer first; ADR 0012)

Request fields:

| Field | Type | Notes |
|-------|------|-------|
| `call_id` | UUID | Chosen by the dialer and used as the A-leg uuid (`origination_uuid`), so events that arrive before the reply can be matched |
| `to_number` | E.164 | The customer |
| `caller_id_number`, `caller_id_name?` | string | Must be a number the tenant owns (enforced once trunks and DIDs exist) |
| `ring_timeout_seconds` | int | No answer after this ends the call with `NO_ANSWER` |
| `amd` | `{enabled, machine_action, prompt?}` | `machine_action`: `hangup` or `play` (play `prompt`, then hang up) |
| `on_answer` | object | What to do with a live answer, below |
| `origin` | `{connector:"dialer", record_id}` | `record_id` is the dialer's attempt id; echoed in this call's events |

`on_answer` is `{type:"queue", value:<queue_id>, priority, max_wait_seconds,
on_timeout?, preferred_extension?, sticky_seconds?}`. On a live answer
(after AMD says `human` or `unknown`, or at once when AMD is off)
pbx-control sends `queue.cmd.enqueue` with these fields passed through, as
for an inbound queue call (section 5). The ACD owns connect-or-abandon:
`max_wait_seconds` is the dialer's abandon timer and `on_timeout` is what
happens when it fires. `on_timeout {type:"play", value:<prompt_id>}` plays
the prompt and hangs up (the abandon message); `hangup` plays nothing.

- Dials `to_number` in the tenant's dial plan. The reply comes once the call
  is placed: `{ok:true, call_id}`.
- Errors (besides the common codes):
  - `duplicate_call_id`: the `call_id` was used before. Retrying the same
    envelope `id` is idempotent and gets the first reply;
  - `invalid_caller_id`: `caller_id_number` is not the tenant's;
  - `capacity`: the tenant's outbound concurrency cap is reached;
  - `no_route`: `to_number` cannot be routed (no trunks yet).
- Events: `call.started`, `call.answered`, `call.ended` with
  `direction: "outbound"` and `origin`, plus `call.amd` (below) when AMD is
  on. Queue events for the call come from the ACD (ADR 0005).
- A call bridged to a campaign queue's agent carries an auto-answer header,
  set by the queue's `auto_answer` setting (ADR 0005), so a contact offered
  near the end of a short `max_wait_seconds` is not left ringing.

**`zc.<tid>.call.amd`** (event, published for `call.cmd.dial` calls with AMD
on): `call_id`, `result` (`human` \| `machine` \| `unknown`), `detect_ms`,
`origin`. Open-source detection in FreeSWITCH is weak, so `unknown` will be
common at first; the dialer treats `unknown` as a live answer.

**Implementation notes (pbx-control and media-gateway, 2026-12-03):**

- **Routes.** There are no carrier trunks. The only route is a lab loopback
  trunk for dev and CI: numbers starting with `LAB_TRUNK_PREFIX` (compose
  default `+99900`) go to the SIP UAS at `LAB_TRUNK_TARGET` (`SIP_IP:5094`,
  not opened in ufw), which `tests/phase1d_test.sh` runs with SIPp. Every
  other number gets `no_route`. Set `LAB_TRUNK_PREFIX` empty on a real
  install.
- **Capacity.** `DIAL_MAX_PER_TENANT` (default 4) live `dial` calls per
  tenant, counted from the reply until `call.ended`.
- **Idempotency.** Replies are kept per envelope `id`; a `call_id` is
  remembered for 24 hours (and refused while FreeSWITCH knows it).
- **Reply.** `{ok:true, call_id}` as soon as the originate is sent. Busy and
  no answer arrive as `call.ended` with `hangup_cause` `USER_BUSY` or
  `NO_ANSWER` (no `call.answered`).
- **On answer.** `on_answer.value` may be a queue number (`80xx`, as the
  dialer sends it) or a `queue_id`. pbx-control moves the call to that number
  or to `zc_queue_named` and sends `queue.cmd.enqueue` with `queue_number` or
  `queue_id`, `caller_number` = `to_number`, and `priority`,
  `max_wait_seconds`, `on_timeout`, `preferred_extension` and
  `sticky_seconds` passed through. `answered_by_extension` is `null` (the
  customer answered).
- **`on_timeout {type:"play"}`.** The ACD accepts `play` as a target type and
  sends it back as `call.cmd.transfer {type:"play"}` (section 7), which plays
  the tenant prompt and hangs up.
- **AMD.** pbx-control registers a stream with `mode: "amd"` at the media
  gateway and an eavesdrop leg sends it the customer's audio after the
  answer. The gateway runs an energy and silence detector on 20 ms frames,
  in the style of Asterisk's `app_amd`, with no speech recognition:
  - no voice in 2.5 s gives `unknown`;
  - a greeting shorter than 1.5 s followed by 0.8 s of silence gives `human`;
  - a greeting longer than 1.5 s, or more than 4 words, gives `machine`;
  - otherwise the result is `unknown` after 5 s.

  `detect_ms` counts from the answer. On `machine`, `machine_action: hangup`
  hangs up and `play` plays `prompt` and then hangs up. On `human` and
  `unknown` the call goes to the queue.

**Agent desktop commands** (added 2026-12-03, replies added 2026-12-22). web-admin requests
`zc.<tid>.pbx.cmd.set_state | answer | hold | resume | hangup | transfer | payment_start | payment_end`. Each carries
`{agent_extension, state?, call_id? (or call_uuid), target?}` and is answered `{ok: true}` or
`{ok: false, code, message}`, so the screen reports what happened. pbx-control handles them as follows:
- `set_state` becomes `zc.<tid>.queue.cmd.agent_state` at the ACD. `available` and `away` pass through
  as they are, and `offline` becomes `logged_out`.
- `hangup`, `hold`, `resume` and `transfer` (to an extension) act on the call. The call must belong
  to this tenant, and `agent_extension` must be on it now: the extension that placed it or the one it is
  bridged to. Anyone else gets `not_your_call`, also an agent who already transferred it away.
- `payment_start` and `payment_end` do what `call.cmd.pci_pause` and `pci_resume` do (section 4), for an agent who is on the
  call, and answer with the same codes. Nothing records who began a payment pause: only the agent's own "payment finished"
  sends `payment_end`; a resume of the recording never ends it.
- `answer` is refused (`unsupported`), because the phone answers.

**`zc.<tid>.call.cmd.monitor`** (supervisor listen, whisper, barge; ADR 0060, added 2026-12-22). Only web-admin sends
it, after it has checked the company's rule and written the record:
`{monitor_id, call_id, agent_extension, supervisor_extension, mode, notify_agent}`. `mode` is `listen`, `whisper` or `barge`. The
same `monitor_id` again changes the mode. Answer: `{ok: true, monitor_id, state, mode}`, or `{ok: false, code, message}` with `code`
`invalid`, `agent_left`, `own_call`, `payment`, `unknown_extension`, `unregistered`, `busy`, `no_answer`, `rejected`, `not_answered`,
`call_gone` or `failed`, or one of the codes for a call of another company or a finished call (section 4).
- `zc.<tid>.call.cmd.monitor_stop` `{monitor_id}` takes the supervisor off the call; it is fine to repeat it.
  `{ok: false, code: "failed"}`: the hangup is not confirmed yet; pbx-control goes on trying.
- `zc.<tid>.call.cmd.monitor_list` `{}` answers `{ok: true, monitors: [{monitor_id, call_id, state, mode}]}`.
- `zc.<tid>.monitor.leg` (event, core NATS only) `{monitor_id, call_id, state, mode, reason}`: `state` is `active`, `paused` (a payment) or
  `ended`. It is not a `call.*` event, because agents' screens follow those and the company decides whether agents are told.
- The supervisor's leg has no `cdrs` row and no `call.*` events of its own.

**`zc.<tid>.phone.offer`** (published by pbx-control for the phone app's call alerts; no reply)

`{attempt, extension, ringing, seconds, source}`: a call is ringing (`ringing: true`) or has stopped
ringing (`false`) for this extension. `source` is `direct`, `queue`, `group`, `campaign` or `callback`. There is
no caller number in it. web-admin turns it into a push message to the paired web phones of that extension, whose
app then registers and asks for the call by its `attempt`. pbx-control accepts one app per attempt, only for an
extension the call was offered to and only while it rings; see `services/pbx-control/phonealerts.py` and
`services/web-admin/docs/phone-web-app.md`.

**`zc.<tid>.pbx.cmd.device_check_sync`** (desk-phone config push)

Request fields: `extension`, `sip_domain`, `event`. `event` is one of
`check-sync`, `check-sync;reboot=false` (default), `check-sync;reboot=true`
or `resync`.

- `sip_domain` must be this tenant's domain.
- Sends `NOTIFY` (`Event: <event>`) to the extension's registered
  contact(s). It goes through the SIP edge via the stored Path.
- If the extension is in a call, the NOTIFY is deferred and sent when the
  call ends (checked every 3 s, for up to 10 minutes).
- Reply: `{ok:true, deferred:bool}`.

### 5. Queue entry (ADR 0005 §2)

Tenant numbers `8000`-`8099` work like this:

1. The dial plan answers, sets `zc_queue`, plays endless music on hold and
   fires `CUSTOM zc::queue`.
2. pbx-control requests `zc.<tid>.queue.cmd.enqueue` (CloudEvents envelope,
   `data {call_id, queue_number, caller_number, caller_name}`) with a 2 s
   timeout.
3. It handles the reply:
   - `ok:true` sets `zc_contact_id` and `zc_queue_id` on the call, which then
     waits for `call.cmd.bridge` / `transfer`;
   - `ok:false` with `fallback {type, value}` executes it like a transfer;
   - no reply, or `ok:false` without a fallback, goes to
     `zc_queue_unavailable` ("not available" prompt, then hang up).

### 6. Operations

Both services use host networking and talk only to loopback: PostgreSQL,
NATS and the FreeSWITCH event socket. NATS credentials come from `.env`.

| Service | Health endpoint | Memory |
|---------|-----------------|--------|
| pbx-provisioner | `GET 127.0.0.1:8098/healthz` and `/readyz` | 96 MiB |
| pbx-control | `GET 127.0.0.1:8099/healthz` and `/readyz` | 64 MiB |

These loopback-only ports are registered in ADR 0003 §7.

### 7. Media streams, AI routing, PCI and recordings (added 2026-12-03)

The transport contract for the AI voice agent and copilot is the voice-agent
thread's ADR (0008 draft). This section is the PBX side of it, implemented by
`services/media-gateway` and pbx-control. No third-party FreeSWITCH modules are
used. Measurements are in `docs/spikes/2026-12-media-gateway.md`.

**`zc.<tid>.call.cmd.media_stream_start`**

Request fields: `call_id`, `mode` (`listen` | `bidirectional`), `legs`
(`caller` | `agent` | `both`), `sample_rate` (8000 | 16000), `url` (ws/wss),
`token`.

Reply: `{ok, stream_id, channels: 1, legs}` (`legs` is `mixed` for listen on both legs).

`legs: agent` hears the agent who is connected at that moment. Without one the reply is
`invalid`, and the stream ends when that agent is connected to anybody else, also for a
consultation. FreeSWITCH ends it by itself while pbx-control is down, and pbx-control checks
the streams that the gateway still has when it starts or its event socket comes back.

- **bidirectional** (only `legs: caller`): the caller is bridged to a gateway
  leg (dial plan `zc_media_gw`, L16 at `sample_rate`, RTP on loopback) and
  talks to the runtime.
- **listen:** a gateway leg eavesdrops on the call at the call's native rate,
  and the gateway resamples. Stock FreeSWITCH eavesdrop mixes both directions,
  so `legs: both` gives **mono mixed audio (`legs: "mixed"`, `channels: 1`)**,
  the mono fallback allowed by ADR 0010, not 2-channel audio. `legs: agent`
  eavesdrops on the bridged agent leg, which is also mixed. True per-leg
  stereo needs a media-bug module, which we chose not to use.
- The token goes on the WebSocket URL as `?token=` (ADR 0011) and also in the
  `Authorization: Bearer` header. It is held only in gateway memory and is
  never put in a channel variable or on NATS.

**`zc.<tid>.call.cmd.media_stream_stop`**

Request fields: `stream_id`. The gateway sends `{type: "stop"}`, closes the
WebSocket and hangs up its leg.

**Wire format (gateway to runtime):**

- First message: `{type: "start", stream_id, call_id, tenant_id, mode, legs, sample_rate, channels: 1, encoding: "L16LE", frame_ms: 20}`.
- Then binary 20 ms L16 little-endian frames.
- Then JSON messages `dtmf {digit}`, `pause {reason}`, `resume`,
  `stop {reason}` and `mark {name}` (the echo).

**Runtime to gateway (bidirectional only):**

- Binary L16 LE mono at `sample_rate`, in any chunk size, appended to the
  play-out buffer. The buffer holds at most 100 ms (`PLAYOUT_MAX_MS`); the
  runtime must send at real time, and overflow is dropped and counted.
- `{type: "clear"}` empties the buffer at once.
- `{type: "mark", name}` is echoed when playback reaches that point, meaning
  when the gateway hands the preceding frame to FreeSWITCH.
- `{type: "end", reason, outcome}` before closing ends the session in order
  (ADR 0011). The gateway records it and shows it in `/streams/<id>/stats`.

**`zc.<tid>.call.cmd.pci_pause` and `pci_resume`**

Request fields: `call_id`.

- If the call is being recorded, the recording is masked with
  `uuid_record mask`, or unmasked on resume.
- Every stream on the call gets `{type: "pause", reason: "pci"}`, or
  `{type: "resume"}`.
- While paused, no audio frames and no DTMF reach any stream. A stream that starts during a pause is paused
  before it hears anything; when that is not confirmed it does not start (`pci_paused`).
- A listening supervisor hears silence, or is taken off the call when that is not confirmed (ADR 0060).
- All of this holds for the call and for every leg it is connected to: its recordings, streams and supervisors, also when
  FreeSWITCH connects it to another leg during the pause. `zc_pci_owner` on a channel says that the payment is taken there,
  `zc_pci_legs` which other legs it hides, `zc_pci_by` which payments hold a leg, `zc_pci_joined` that a leg was connected only after the payment began, `zc_pci_tenant` whose call it is (the customer's leg of a
  call that an agent placed has no `zc_tenant_id`).
- Two connected legs can each have a payment. The first `pci_resume` then answers `still_paused` with `failed:
  ["other_payment"]` and shows nothing; the other one ends the pause for both. A leg that takes a payment in another call
  by now stays hidden there.
- Reply: `{ok, recording_masked, streams}`. `ok` means that everything above confirmed it. Otherwise
  `{ok: false, code, message, failed, ...}`, where `failed` names the parts that did not (`marker`,
  `supervisor`, `recording`, `leg`: the marker or a recording on another leg, `stream`). Whoever asks for a payment shows the failure and does not ask for card details
  until a repeated `pci_pause` answers `ok`. The call itself goes on.
  - `not_hidden`: the pause may not hold everywhere. Everything that could be hidden is.
  - `monitored`: only the hangup of a supervisor's phone is not confirmed yet, so somebody may still hear the call.
  - `still_paused`: a resume was not confirmed, so everything is hidden again. Repeat the resume.
  A resume clears the marker first and asks for nothing else until that is confirmed. Supervisors and screen
  recording go on last. Changes on one call wait for each other, also with a stream or recording that starts.
- Whoever gives up a payment after a pause that failed sends `pci_resume`: the screen stays off until one is confirmed.
- A recording that starts during a pause is masked at once, without waiting for another change. When that is refused or not
  answered it is stopped, and when that fails too both are repeated until one works, the payment ends or the call does.

**`call.recording_ready`**

Data: `{call_id, path, duration_sec, channels, started_at}`. `started_at` is when the sound begins.

- `path` is relative to the named volume `zc_recordings`. FreeSWITCH writes
  it; consumers mount it read-only at `/recordings`.
- FreeSWITCH files are owned by gid 101 with directory mode 750, so consumers
  must use `group_add: ["101"]`.

**`call.payment_pause`** (event)

Data: `{call_id, paused, confirmed, at}`, for every `pci_pause` and every confirmed `pci_resume`, whether or not the call is recorded. Screen recording
(ADR 0169) stops on it. It is sent after everything else the command does, because sending waits for NATS; `at` of a
pause is when the command arrived. A pause that failed on the way is announced too, with `confirmed: false`. A resume that was
not confirmed is not announced as an end; when the call may be heard after it (`not_hidden`), it is announced as
`paused: true, confirmed: false`. A recording that begins during a confirmed pause and can be neither masked nor stopped is
announced in the same way, and with `confirmed: true` once it is, unless pbx-control has restarted since the pause (then only a new pause says so). The agent desktop shows from this event whether card details may be asked for.

When the customer is transferred during the pause, pbx-control makes the pause again for the new leg and sends the event with
`extension`, the agent who has them now; `confirmed` says whether all of it was confirmed. On a call that an agent placed, the
customer goes on under the id of their own leg, and `ended: true` comes with the end of that leg, which has no `call.ended`.

**`zc.<tid>.call.cmd.parties`**

Request fields: `call_id`. Reply: `{ok, extensions, pci}`: the company's extensions that are on the call at this
moment, and whether a payment pause holds. Read-only; `call_gone` when the call is over.

**`call.transfer` target types (new):**

- `play {value: prompt_id}`: plays `prompts/<domain>/<prompt_id>.wav`, then
  hangs up. `prompt_id` must match `[a-z0-9][a-z0-9_-]{0,63}`.
- `queue {value: 80xx, enqueue: {required_skills, language, intent, priority}}`:
  the options are validated and merged into `queue.cmd.enqueue`.
- `queue {enqueue: {queue_name, ...}}` with no `value`, or a queue name in `value`
  (the AI handoff form, ADR 0010/0011): the caller goes to dial plan
  `zc_queue_named`, and the enqueue request carries `queue_name` instead of `queue_number`.
- `ai_agent {value: agent_id, language?, flow_id?, inputs?, facts?, node?, sample_rate?, voicemail?, fallback?}`:
  1. pbx-control sends `zc.<tid>.voice.cmd.session_open` (CloudEvents envelope,
     2 s timeout) with `{call_id, agent_id, language?, caller_number?, called_number?,
     contact_id?, flow_id?, sample_rate (8000 | 16000, default 16000), inputs?, facts?, node?}` (ADR 0011 §2).
  2. On `{ok: true, session_id, url, token, sample_rate, fallback?, last_resort?}`, it opens
     a bidirectional stream (token on the URL) and publishes `call.ai_started
     {call_id, agent_id, session_id, stream_id}`.
  3. While the session runs, the caller waits in `zc_media_gw` with
     `hangup_after_bridge=false` and parks when the bridge ends, so
     pbx-control decides what happens next. When the gateway leg ends:
     - the runtime moved the call with `call.cmd.transfer` (queue, extension or
       hangup) during the session: nothing more is done (`reason: handoff`);
     - the runtime sent `{type: "end"}`: the caller is hung up
       (`reason` from the end frame);
     - the socket closed without an end frame: fallback, in order, from the
       session_open reply (`fallback`, then `last_resort`), the route's `fallback`, then voicemail
       (`target.voicemail`, else the dialled extension if it is one), else
       "not available" and hang up (`reason: no_end_frame`);
     - the caller hung up: `reason: caller_hangup`.
     It then publishes `call.ai_ended {call_id, agent_id, session_id,
     stream_id, reason, outcome, next, hangup_cause}`.
  4. With no reply, or `ok: false`, it runs `fallback` (from the reply, else
     from the target), or else plays "not available" and hangs up. The reply
     to the transfer is `{ok: false, code: "ai_unavailable", fallback?, fallback_target?}`.
     It first publishes `call.ai_unavailable {call_id, agent_id, reason, message, fallback}`
     (`reason` is the runtime's code, such as `ai_off` or `ai_unavailable` from the AI off
     switch of ADR 0024, or `no_reply` when no voice runtime answered; `fallback` is
     `"<type>:<value>"` or null).

**`call.cmd.bridge` gains `auto_answer: true`.** The agent INVITE then
carries `Call-Info: <sip:SIP_IP>;answer-after=0` and
`Alert-Info: <http://127.0.0.1>;info=alert-autoanswer`. Phones that ignore
these just ring until the normal timeout.

**`zc.<tid>.call.cmd.dial`** is implemented as specified in section 4
(added 2026-12-03, with the notes there on the lab trunk and AMD).

### 8. SIP trunks and DIDs: how the PBX does it (ADR 0014, added 2026-12-03)

- **Everything crosses the edge.** Each enabled trunk is a FreeSWITCH gateway on the internal profile
  with `outbound-proxy` = the edge (`SIP_IP:5060`). REGISTER, outbound INVITEs and their media go
  through Kamailio and RTPEngine like phone calls; FreeSWITCH media stays on loopback.
- **Carrier trust.** pbx-provisioner writes `kamailio_trunk_address` (migration 015): each ip-mode
  trunk's `inbound_cidrs` (any port), and every trunk's resolved host at its SIP port. It then calls
  Kamailio's `permissions.addressReload` over JSON-RPC on `127.0.0.1:8088/RPC`. A request from a trusted
  address is never challenged. It is not flood-limited by pike, may only be an INVITE (OPTIONS gets 200),
  and goes to FreeSWITCH with `X-Zen-Trunk: <trunk_id>` (endpoints can never set `X-Zen-*`). A disabled
  trunk's addresses get 403. Any other source is treated as a phone and challenged (407).
- **Inbound.** In the `public` context, a call carrying `X-Zen-Trunk` goes only to the context
  `zen_trunk_in`, never to a tenant context. There, an enabled DID transfers to its target in its tenant
  context: an extension, a queue number, or voicemail (`*99<box>`). Accepted forms of the called number:
  `+E164`, `E164` or `00E164`, taken from the request URI, or from the To user when the call is addressed
  to a registered trunk's contact. A DID bound to a trunk only accepts that trunk; an unbound DID accepts
  any of its tenant's trunks. Unknown numbers get 404, a disabled DID gets 403, and an `ivr` target gets
  503 until the IVR runtime handles DIDs. Call events say `direction: "inbound"`.
- **Outbound.** In the tenant dial plan, after the internal numbers: trunks with `outbound_prefix` first
  (prefix stripped), then the default outbound trunk, for `\+?[1-9][0-9]{6,14}`. Caller ID:
  - `trunk_number` sets `caller_id_number`;
  - `extension` and `passthrough` keep the call's own number.
  `max_channels` is a `limit hash zc_trunk <id>`, on calls in both directions; over the limit the call
  gets 503. `call.cmd.dial` uses the same choice: the lab prefix first, then a prefix trunk (only for
  numbers without `+`), then the default. `passthrough` keeps the campaign caller ID. Over
  `max_channels` the reply is `capacity`. With no trunk the reply is `no_route`.
  `call.cmd.originate` accepts external numbers when the tenant has a trunk.
- **Status.** pbx-control maps `sofia::gateway_state` to `zc.<tid>.pbx.trunk.status
  {trunk_id, state, last_error}`, once per change. pbx-provisioner writes `sip_trunk_status` from those
  events.
  - States: `REGED` = up; `TRYING`/`REGISTER` = registering; `FAILED`/`FAIL_WAIT`/`EXPIRED` = failed;
    `UNREGED` = down; an ip-mode trunk = unknown.
  - Errors read like "403 Forbidden from carrier" or "no response from carrier (timeout)".
  - Ip-mode gateways have no OPTIONS ping: with a ping, FreeSWITCH refuses calls (GATEWAY_DOWN) while a
    carrier ignores OPTIONS.
- **Events.** pbx-provisioner consumes `zc.*.pbx.trunk.*` and `zc.*.pbx.did.*` with the durable
  consumers `pbx-provisioner-trunk-did-0/1`. Each configuration event triggers a resync. Changed and
  removed gateways get `killgw` then `rescan`.
- **Tests.** `tests/phase1e_test.sh` runs a SIPp carrier: a registrar that checks the digest, plus a UAS
  and a UAC. It covers registration, a wrong password, DIDs to an extension, a queue and voicemail, the
  refusals, outbound through the default and prefix trunks with each caller ID mode, `max_channels`, and
  ip-mode CIDR trust.

## Consequences

- web-admin manages extensions with a database write and one event, and needs
  no FreeSWITCH knowledge.
- The ACD routes calls with four commands and three events. CRM click-to-dial
  is one command.
- Desk-phone pushes reuse the edge's Path routing.
- Events are at-least-once from a single bridge. A pbx-control restart in the
  middle of a call can miss that call's earlier events, and its in-flight
  bridge state (idempotency keys) is lost. HA and replay from `cdrs` come with
  the appliance build.
- `tests/phase1b_test.sh` covers every flow above, using a stub ACD.
