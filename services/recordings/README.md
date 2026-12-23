# recordings

Call recording for ZenConnect: which calls are recorded (the tenant's policy), start / pause /
resume / stop on live calls, an index of every recording file with its SHA-256, legal hold, and
deletion when retention ends. Go 1.26, one static binary, port 8108. Contract:
[ADR 0021](../../docs/adr/0021-call-recording.md). Schema: `deploy/compose/migrations/021_recordings.sql`.
HTTP API: [`openapi.yaml`](openapi.yaml).

## How a call is recorded

```
pbx-control ── call.answered (by a person) / call.bridged (ACD agent) ──▶ recordings
recordings  ── policy says yes ── zc.<tid>.call.cmd.recording {start} ──▶ pbx-control
pbx-control ── uuid_record (stereo, A-leg left) ──▶ <sip_domain>/<YYYYMMDD>/<call_id>.wav
pbx-control ── call.recording_ready {path, channels, channel_roles} ──▶ recordings (size, sha256, ready)
                                                                    └─▶ conv-intel (labelled transcript)
recordings  ── zc.<tid>.recording.* ──▶ agent desktop, wallboard
```

The default policy records every inbound and outbound call once a person answers it, keeps
recordings 365 days, and lets agents start and pause (not stop) recordings of their own calls.
Supervisors and admins can start, pause, resume and stop any call. Extensions with
`record_calls` keep recording through the dialplan; those files are indexed too.

## Run it

```sh
cd services/recordings
go test ./...                    # unit + end-to-end (needs PostgreSQL server binaries; skips without)
go run ./cmd/devtoken -init dev-keys
cp .env.example .env             # set DATABASE_URL, AUTH_JWKS_FILE=dev-keys/jwks.json
set -a; . ./.env; set +a; go run ./cmd/recordings
```

The end-to-end test (`internal/itest`) starts its own PostgreSQL with every migration, an
in-process NATS with JetStream and a stand-in pbx-control, then checks: automatic start for
direct and ACD calls, internal calls skipped, agent pause / resume within the policy and refused
stop, on-demand start, checksums and verify, dialplan recordings indexed, foreign paths ignored,
agents seeing only their own calls, tenant isolation, legal hold blocking deletion, the audit
trail (append-only), retention, and policy `off`.

## Encryption and screen recording

`RECORDING_ENCRYPTION=on` with `RECORDING_KEYS` stores finished recordings encrypted, older ones too; `decrypt` is the
way back ([ADR 0167](../../docs/adr/0167-encryption-at-rest.md)). `recordings-svc export <path>` writes one
recording as plain audio without the database.

Screen recording needs encryption to be on ([ADR 0169](../../docs/adr/0169-screen-recording.md)). The browser side is in
`services/web-admin/web/src/lib/screen-recorder.ts`; `services/web-admin/e2e/screen-recording.e2e.ts` runs both together.

## Not done

Compressed storage, recording calls answered only by the AI voice agent, a recording announcement
(an IVR prompt does that).
