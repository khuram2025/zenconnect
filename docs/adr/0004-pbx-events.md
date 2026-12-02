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
| `ivr` | `flow_id:node_id` | Replies `invalid` until the IVR runtime exists |

Ringing agent legs for the call are cancelled.

**`zc.<tid>.call.cmd.originate`** (click-to-dial)

Request fields: `from_extension`, `to_number`,
`origin {connector, record_id}`, `ring_timeout_seconds?`, `caller_id_number?`.

- Rings `from_extension` first. When it answers, it dials `to_number` in the
  tenant's dial plan.
- The reply comes once the first leg rings:
  `{ok:true, call_id}`.
- Errors:
  - `unknown_extension`: `from_extension` is not an extension of this tenant;
  - `no_route`: `to_number` is not one of the tenant's extensions (there are
    no trunks yet);
  - `unregistered` / `busy` / `rejected`: the first leg failed.
- The call's events have `direction: "outbound"` and echo `origin`.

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
- While paused, no audio frames and no DTMF reach any stream.
- Reply: `{ok, recording_masked, streams}`.

**`call.recording_ready`**

Data: `{call_id, path, duration_sec, channels}`.

- `path` is relative to the named volume `zc_recordings`. FreeSWITCH writes
  it; consumers mount it read-only at `/recordings`.
- FreeSWITCH files are owned by gid 101 with directory mode 750, so consumers
  must use `group_add: ["101"]`.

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
     to the transfer is `{ok: false, code: "ai_unavailable"}`.

**`call.cmd.bridge` gains `auto_answer: true`.** The agent INVITE then
carries `Call-Info: <sip:SIP_IP>;answer-after=0` and
`Alert-Info: <http://127.0.0.1>;info=alert-autoanswer`. Phones that ignore
these just ring until the normal timeout.

**`zc.<tid>.call.cmd.dial`** (dialer, customer first) is a stub until trunks
exist: an external number gets `no_route`, and an internal extension gets
`invalid` (use `originate`). The full spec will come from the dialer thread.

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
