# web-admin

The ZenConnect web app and the platform's sign-in service:

- **Admin console**: tenants (platform admins), extensions, users and roles, call history, audit log.
- **Agent desktop**: status, incoming call, answer / hold / transfer / end, live transcript (Arabic
  and English, right-to-left aware), AI suggestions, wrap-up with disposition and an AI-drafted note.
- **Supervisor wallboard**: six figures for today, queues with service level and AI share, every
  conversation in progress with its mood, today by the hour with a forecast, everyone on shift, AI
  alerts, and listen / whisper / barge. All queues, Voice, Messaging or AI agents; full screen for a
  wall display.
- **Workforce** (ADR 0036): supervisors plan a week of shifts against forecast calls, publish it, follow
  adherence and answer time off and shift trades; agents have My schedule. The forecast needs reporting.
- **Identity** for the other services (ADR 0003 §5): Argon2id passwords, server-side sessions in
  Valkey, and short-lived Ed25519 JWTs with a public JWKS.

![Live wallboard](docs/wallboard.png)

| Agent desktop | Overview |
|---|---|
| ![Agent desktop](docs/agent-desktop.png) | ![Overview](docs/overview.png) |

## Stack

| Part | Choice |
|------|--------|
| API | Node 22, Fastify 5, TypeScript, `pg` (as `zen_app` under RLS), Valkey sessions, NATS |
| Web | React 19, Vite, Tailwind CSS with design tokens (light and dark), Radix primitives, TanStack Query, cmdk |
| Live data | Server-sent events; the browser runs the same projection code as the server (`server/src/live/projection.ts`) |

One process serves the API under `/api/v1` and the built app (about 100 MB RSS).

## Data and contracts

- Meetings (ADR 0017, migration 037): `/api/v1/tenants/{tid}/meetings...` for signed-in people,
  `/api/v1/public/meet/{code}...` for guests, LiveKit webhooks at `/api/v1/meetings/livekit/webhook`.
  Needs `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` (and `LIVEKIT_URL`, default `http://livekit:7880`
  in production); without them the Meet page says meetings are not installed. Browsers connect to
  `wss://<console host>/lk` unless `LIVEKIT_PUBLIC_URL` is set. Invite links and `.ics` files use `PUBLIC_URL`
  (compose: `https://<SIP_IP>:9443`, or `ZC_PUBLIC_URL` in `.env`) instead of the request's Host.
- Reads and writes the telephony tables (`tenants`, `sip_subscribers`, `cdrs`) under row-level
  security; never creates parallel tenant or extension tables. CDRs are read-only.
- Owns migration `deploy/compose/migrations/003_web_users.sql`: `web_users` (people who sign in,
  FORCE RLS; platform admins have `tenant_id` NULL and are invisible to tenant sessions),
  `audit_log` (append-only for the app), and hardened `SECURITY DEFINER` functions for sign-in and
  cross-tenant platform work, owned by the NOLOGIN role `zen_definer` (not superuser, no BYPASSRLS).
  Every `platform_*` function checks the actor and writes an audit row.
- Every tenant query runs in a transaction with `set_config('app.tenant_id', $1, true)`.
- SIP passwords are generated, shown once, and stored only as HA1/HA1b.
- Publishes `zc.<tenant_id>.pbx.extension.created|updated|deleted` (no secrets) for the PBX
  provisioner, and `zc.<tenant_id>.pbx.cmd.<action>` for desktop call control (pbx-control, ADR 0004).
- Live screens consume `call.*` from pbx-control (ADR 0004), `queue.*` and `agent.state_changed`
  from the ACD (ADR 0005) and `insight.*` from conv-intel (ADR 0010). When a live screen first
  opens, the queues, agents and waiting callers are loaded from the ACD's `GET /wallboard`
  (`ACD_URL`, `http://acd:8093` in compose).
- With `TURN_URLS` (comma separated) and `TURN_SECRET` set, `GET /tenants/{tid}/agent/sip` also gives the
  browser phone `ice_servers`: a media relay login of its own, valid for one hour (`server/src/lib/turn.ts`).
- The wallboard's counts for today come from `GET /tenants/{tid}/wallboard/board?view=all|voice|messaging|ai`
  (`server/src/live/board.ts`): reporting's conversation facts and the channels tables read in the
  company's time zone (reports setting, else business hours, else the viewer's), the hourly forecast (same weekday, last 8 weeks), and the AI and
  messaging conversations in progress. A demo company whose sample history has ended replays the
  same weekday of that history and says so on the page.
- Workforce (migrations 163, 164): `/api/v1/tenants/{tid}/workforce/...` in `server/src/routes/workforce.ts`, its rules
  in `server/src/lib/workforce.ts`. Adherence is worked out on request from the published shifts and
  `acd_agent_state_log`; nothing about it is stored.
- **Softphone:** the agent desktop has a WebRTC phone (JsSIP) and dial pad. It registers the
  signed-in user's own extension over `wss://<console host>/sip/ws` (or `SIP_WSS_URL`), using
  the extension's HA1 from `GET /tenants/{tid}/agent/sip` (own extension only, `no-store`), so the
  plain SIP password never reaches the browser. "Call from desk phone" uses
  `POST /tenants/{tid}/agent/dial`, which asks pbx-control to ring the desk phone and then dial
  (`call.cmd.originate`).
- **Service proxy:** screens for other services (queues and routing on the ACD so far) call
  `/api/v1/svc/<service>/<path>`. web-admin forwards to `<service>/api/v1/<path>` with a
  5-minute token minted for the signed-in user (aud = the service, tenant roles, ext). Tenant
  paths need membership; tenant-less paths are GET-only and whitelisted. `GET /api/v1/services`
  says which services are reachable, and screens show "not installed here" for the rest.
- **IVRs:** `/t/{tid}/ivr` lists every flow (receptionist or step flow) with live version, numbers and
  last change; duplicate, rename, delete (refused while a number rings it), and point numbers at it once
  published. New IVRs start from the receptionist chat, a template or a description (both drafted by
  `POST /ivr/generate`), or blank. `/t/{tid}/ivr/{id}` is the native step editor
  (`web/src/components/ivr/`): a column diagram, settings per step (every zenconnect.ivr/v1 node), live
  `/ivr/validate`, try-a-call with the path highlighted, saved tests, versions with rollback, undo, and
  Ctrl+S. Steps the phone system can't run yet are labelled (`RUNTIME_NOTE` in `lib/ivr-flow.ts`).
- **Classic canvas:** the IVR studio ships its own visual editor. The console serves its files
  same-origin at `/api/v1/svc-ui/ivr-studio/` (only listed files, signed-in users, framable only
  by the console) with a small `zc-console.js` that points it at `/api/v1/svc/ivr-studio`, and
  frames it on the IVR builder page. The studio's `<base>/api/v1/...` calls go through the proxy.
- **Digital receptionist and business hours:** native pages on the IVR studio API (`web/src/lib/ivr.ts`).
  The receptionist page sends each chat turn to `POST /ivr/assistant` with the tenant's queues,
  extensions and numbers, shows the compiled flow's summary, validation and test calls, and saves and
  publishes through the flow endpoints; numbers are pointed at it with `PATCH /dids/{id}`
  (`target_type: "ivr"`) only after it is published. Receptionist flows carry the description prefix
  "Digital receptionist". Recordings are converted in the browser to 16 kHz mono 16-bit WAV before
  upload. The business hours page edits shared schedules, imports public holidays and flips the
  override switch (supervisors may flip it, only admins edit).
- **Call recordings:** `GET /tenants/{tid}/cdrs/{id}/recording` streams the WAV (byte ranges,
  `?download=1` for a file) from the read-only recordings mount (`RECORDINGS_DIR`). Supervisors
  and tenant admins hear any call, agents only calls their extension was on; the file must sit
  under the tenant's own SIP-domain folder after symlinks are resolved; each playback is audited.
  `GET /tenants/{tid}/calls/{call_id}/recording` is the same by pbx-control's call id (the CDR's
  `call_uuid`), for screens that start from a transcript or a QA evaluation.
- **Quality and recording screens** (ADR 0010, ADR 0021): Call history opens a call into its
  recording with a transcript that follows playback (click a line to hear it), summary,
  insights, QA scores, and the recording's retention, integrity check and legal hold
  (services/recordings). `/t/<tid>/quality`: agent scorecards, the QA review queue (review,
  override, dispute, resolve), transcript search and "why customers call". `/t/<tid>/recording`:
  recording policy and transcription settings with trackers. The agent desktop shows the
  recording state of the live call with the start / pause / resume / stop buttons the policy
  allows.

API: [`openapi.yaml`](openapi.yaml).

## Simulated traffic

For demos and development without a phone system, `LIVE_SIMULATOR=1` generates realistic calls for
each tenant (three queues, English and Arabic callers, transcripts, sentiment, AI suggestions and
alerts) on the **in-process bus only**, so nothing fake reaches NATS. Agents whose desktop is open
are driven by the person; everyone else answers on their own. The UI shows a "Simulated traffic"
badge while it is on.

## Run locally

```sh
cd services/web-admin
npm ci
cp .env.example .env        # point it at Postgres/Valkey/NATS; COOKIE_SECURE=false for http
npm run dev                 # API on :8090 (tsx watch) + Vite on :5173 with /api proxied
# or
npm run build && npm start  # one process on :8090
```

Set `ZC_BOOTSTRAP_ADMIN_EMAIL` and `ZC_BOOTSTRAP_ADMIN_PASSWORD` for the first start; the first
platform admin is created only if none exists.

### One company per appliance (default)

ZenConnect ships as an on-site appliance for one company, so `ZC_DEPLOYMENT` defaults to
`appliance`:

- First start: the installer's system admin (`ZC_BOOTSTRAP_ADMIN_*`) signs in and gets the setup
  screen (`POST /api/v1/site/setup`), which names the company and creates its first admin. The
  console then continues as that admin, a normal company account that can have an extension. The
  system account stays for recovery ("System admins").
- Console URLs have no company: `/phone`, `/ai`, `/users`. Old `/<short name>/...` and
  `/t/<id>/...` links redirect. No company switcher, no Tenants page, no separate site AI page:
  the company's AI settings are the only ones.
- `GET /api/v1/site` (no sign-in) gives `{deployment, company: {name, slug} | null, setup_needed}`,
  so the sign-in page greets people with the company name and extension sign-in needs no company
  code (also `POST /auth/token`, so the apps can leave it empty).
- A second company is refused (409 `one_company`). If the database already holds several (a lab
  install), `ZC_SITE_COMPANY=<short name>` picks one; otherwise the oldest is used. People of
  another company still sign in and see only their own.

`ZC_DEPLOYMENT=multi` keeps the multi-company console (company in every URL, Tenants page, site
AI keys) for a later hosted edition. Every table keeps `tenant_id` and row-level security either way.

## Native clients

The Chrome extension, Android app and desktop app sign in with `POST /api/v1/auth/token`
(`{email, password, client, device_name?}`, or `{extension, tenant?, password, client}`; `tenant` can be left out on an appliance) and get `{access_token, token_type: "Bearer",
expires_in, user, tenants}`. They then send `Authorization: Bearer <access_token>` on every call
(no cookie, no `X-Requested-With`). It is the same session as the console's cookie, with a sliding
idle lifetime of `CLIENT_TOKEN_TTL_DAYS` (default 30) so a phone stays registered for calls;
`POST /api/v1/auth/token/revoke` signs it out, and disabling the user ends it.

## Tests

Meetings end to end (real LiveKit, three Chromium windows with fake cameras): `npm run build`, then
`LIVEKIT_BIN=<livekit-server> npx tsx e2e/meet.e2e.ts` (or leave LIVEKIT_BIN unset to use Docker), with the
same `TEST_PG_ADMIN_URL` as the unit tests. One-to-one video calls: `npx tsx e2e/video-call.e2e.ts` (two browsers
registered through a tiny SIP-over-WebSocket relay, no phone system needed). `ci.sh` runs both.

```sh
npm run typecheck
TEST_PG_ADMIN_URL=postgres://postgres:pw@127.0.0.1:5432/postgres npm test
```

The database suites create a throw-away database, apply `001` + every migration, and check sign-in,
CSRF, cookie flags, tenant isolation through the API and directly in SQL, platform-function
authorisation, HA1-only storage, event payloads, audit, and the live projection. Without
`TEST_PG_ADMIN_URL` only the unit tests run.

## Keyboard

| Keys | Action |
|------|--------|
| ⌘K / Ctrl+K | Command palette |
| G then O / E / U / C / W / A / T | Overview, Extensions, Users, Calls, Wallboard, Agent desktop, Tenants |
| A, H, T, E | Answer, hold, transfer, end (agent desktop) |
| ⌘↵ | Finish wrap-up |
