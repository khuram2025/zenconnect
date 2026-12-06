# ADR 0021: Call recording policy, on-demand control, recording index, legal hold and retention

- Status: Accepted
- Date: 2026-12-05
- Owner: `services/recordings` (port 8108, JWT audience `recordings`)
- Builds on: ADR 0003 (subjects, envelope, REST, auth, data), ADR 0004 (call facts and commands),
  ADR 0005 (ACD bridge), ADR 0010 (transcripts from recordings), ADR 0014 (trunks and DIDs)
- Numbered after its migration (`021_recordings.sql`) so it cannot collide with ADRs other threads add.

## Context

Until now a call was recorded only when it was an extension-to-extension call to an extension
with `record_calls` (FreeSWITCH `record_session` in the generated dialplan). Calls delivered by
the ACD, calls arriving on DIDs and calls out through trunks were never recorded, nothing deleted
old files, and there was no way to pause a recording, keep one for a dispute, or prove a file was
not changed. Recordings are also the input for speaker-labelled transcripts (ADR 0010 `post_call`),
because live listen audio is mono.

## Decision

### 1. Who does what

- `services/recordings` owns the policy and the index. It listens to call events and tells
  pbx-control to record; it never touches FreeSWITCH itself.
- pbx-control carries out `call.cmd.recording` and stays policy-free.
- The per-extension `record_calls` switch (web-admin, dialplan) keeps working; those files are
  indexed with reason `extension_setting` and follow the same retention.
- web-admin keeps serving playback (it already checks access per call and audits every play).

### 2. Policy (`rec_policies`, one JSON document per tenant)

| Field | Meaning (default) |
|-------|-------------------|
| `mode` | `always` (every call in an enabled direction), `selected` (only calls touching a listed queue or extension), `on_demand` (only when a person starts it), `off` (never; nobody can start one). Default `always`. |
| `directions` | `inbound`, `outbound`, `internal` booleans. Default inbound and outbound on, internal off. |
| `queue_ids`, `extensions` | for `selected` |
| `exclude_extensions` | for `always`: never recorded automatically |
| `agent_controls` | `start`, `pause`, `stop` an agent may use on their own calls. Default start and pause. Supervisors and admins may always do all four (unless `off`). |
| `retention_days` | delete this long after the call unless on legal hold; 0 keeps them. Default 365. |

A call is checked when a person joins it: `call.answered` with `answered_by_extension`, or
`call.bridged` (ACD). Calls answered only by an application (queue music, IVR, voicemail, AI
agent) are not recorded until a person joins.

### 3. Command `zc.<tid>.call.cmd.recording` (pbx-control)

Request `{call_id, action: start|pause|resume|stop, reason?: policy|on_demand}`.

- `start` sets `RECORD_STEREO=true` and `zen_recording` (so the CDR's `recording_path` is filled)
  and runs `uuid_record start` on the A-leg, to
  `<recordings>/<sip_domain>/<YYYYMMDD UTC>/<call_id>.wav`. Left channel = the A-leg's party,
  right = the other side. Idempotent: an existing recording (also one the dialplan started)
  answers `already: true`. A stopped recording is not restarted (`stopped`).
- `pause` / `resume` are `uuid_record mask` / `unmask` (silence in the file, length kept).
  A payment pause (`call.cmd.pci_pause`) masks the recording on its own and is tracked apart from
  the agent's pause (`zc_pci_paused` and `zc_rec_state`). While it holds, `pause` is noted and
  answers `{state: "paused", pci: true}`, and `resume` is refused with `pci_paused`
  (`{state: "paused", pci: true}`; the recordings API answers 409 `payment_pause`).
  `pci_resume` unmasks only when `zc_rec_state` is `recording`, so an agent's pause or stop
  outlasts the payment step.
- `stop` on a call that is not recording answers `not_recording`.
- Reply `{ok, path (relative to the volume), state (recording|paused|stopped), already, channel_roles}`.

`call.recording_ready` gains `direction`, `channel_roles` (`["customer","agent"]` when the A-leg is
the caller or a dialed customer; `["agent","customer"]` when an extension called out;
`["internal","internal"]` between extensions) and `reason` (`policy`, `on_demand`,
`extension_setting`). conv-intel uses `channel_roles` to label transcript lines.

### 4. Index, integrity and audit (`rec_recordings`, `rec_events`)

One row per file with status `recording`, `paused`, `ready`, `missing` (the file was not on the
volume) or `deleted`. When `recording_ready` arrives the service reads the file and stores its
size and SHA-256; `POST .../recordings/{id}/verify` recomputes it (`intact`, `changed`, `missing`).
Paths are accepted only under the tenant's own `<sip_domain>/` directory and are never returned by
the API. `rec_events` is append-only for the app role: started, paused, resumed, stopped, ready,
missing, hold set/cleared, deleted, start_failed, with the person or `policy` / `retention`.

### 5. Legal hold, deletion, retention

Tenant admins place a legal hold (reason required) or lift it. A held recording is never deleted,
by retention or by hand (409 `legal_hold`). Admins may delete a recording; retention deletes
`ready`/`missing` recordings older than `retention_days` hourly. Only files that have a row are
ever deleted. The service mounts the recordings volume read-write and, because FreeSWITCH owns the
directories (750, group 101 read-only), runs as root with every capability dropped except
`DAC_OVERRIDE` (a non-root user in group 101 could not delete files). The filesystem therefore
does not stop it from touching files it has not indexed: "only indexed files are deleted" and
"only under the tenant's own directory" are enforced by the service's code (path checks against
the row and the tenant's SIP domain, symlinks resolved), and its container is read-only with
`no-new-privileges`. A dedicated owner for the volume (FreeSWITCH writing with a group that grants
write to the recordings service) would let it run unprivileged; that is a phone-system change for later.

### 6. Events (domain `recording`, stream `ZC_RECORDING` capturing `zc.*.recording.*`)

`started`, `paused`, `resumed`, `stopped`, `ready`, `deleted`, `hold_set`, `hold_cleared`, each with
`recording_id`, `call_id`, `status`, `reason`, `actor`, `agent_extension`, `extensions`, `queue_id`,
`direction` (`ready` adds `duration_sec`, `channels`, `channel_roles`). The agent desktop shows the
recording state from these.

### 7. API (`/api/v1`, see `services/recordings/openapi.yaml`)

| Endpoint | Who |
|----------|-----|
| `GET /tenants/{tid}/recording-policy` | everyone (agents get mode and their controls only) |
| `PUT /tenants/{tid}/recording-policy` | tenant_admin |
| `GET /tenants/{tid}/recordings` (filters, cursor) | agents see calls with their own extension (JWT `ext`); supervisors and admins all |
| `GET /tenants/{tid}/recordings/{id}`, `.../events`, `POST .../verify` | as above; events and verify supervisors+ |
| `PUT`/`DELETE /tenants/{tid}/recordings/{id}/legal-hold`, `DELETE /tenants/{tid}/recordings/{id}` | tenant_admin |
| `GET`/`POST /tenants/{tid}/calls/{call_id}/recording` `{action}` | agents on their own live call within `agent_controls`; supervisors and admins any call |

## Consequences

- Every external call is recorded by default on a new install; tenants that must not record
  set the mode to `on_demand` or `off`. A recording announcement is an IVR prompt (ivr-studio),
  not part of this service.
- Stereo files give conv-intel customer/agent labels for every recorded call.
- Not done: encryption of files at rest (use disk encryption on the appliance), compressed
  storage (WAV only), screen recording, recording of calls answered only by the AI agent.
