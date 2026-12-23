# Operating a ZenConnect appliance

For the person who runs the appliance day to day. Build plan task P6-14. Commands run as root on the
appliance; `zenctl` is in `/usr/local/sbin`, the stack in `/opt/zenconnect/stack` (see
[deploy/appliance/README.md](../../deploy/appliance/README.md)). Company settings are changed in the console;
the guides for that are [administrator](../guides/admin.md), [supervisor](../guides/supervisor.md),
[agent](../guides/agent.md) and [shift planning](../guides/shifts.md).

## Daily check (2 minutes)

1. Open the console as a company admin: **Audit log > System** shows each service, the database, the event bus,
   disk, certificates, the last backup and the licence. Everything should be green.
2. **System > Alerts** lists open alerts ([what each rule means](../ops/alerts.md)). Acknowledge the ones you
   are working on.
3. `zenctl status` on the appliance shows the installed version and whether the last update or backup failed.

## Start, stop, restart

| Need | Command |
|------|---------|
| Is everything up? | `zenctl status` |
| Stop everything (calls drop) | `zenctl stop` |
| Start everything | `zenctl start` |
| Restart one service | `cd /opt/zenconnect/stack && docker compose restart <service>` |
| See a service's recent log | `cd /opt/zenconnect/stack && docker compose logs --since 30m <service>` |

Services: `postgres`, `valkey`, `nats` (data); `kamailio`, `freeswitch`, `rtpengine`, `pbx-provisioner`,
`pbx-control`, `media-gateway` (telephony); `acd`, `dialer`, `ivr-studio`, `device-provisioning` (routing);
`ai-gateway`, `voice-agent`, `conv-intel`, `recordings`, `channels`, `integrations` (AI, messaging,
connections); `web-admin`, `collab`, `reporting`, `ops`, `ops-host`, `livekit`, `webphone`, `cdr-recovery`, `call-export`, `turn` (optional).

Restarting `web-admin` signs nobody out. Restarting a telephony service drops the calls it carries;
do it outside opening hours. `voice-agent` hands live AI calls to a person when it is restarted.

## Call records missing after a database problem

When PostgreSQL refuses a call record, FreeSWITCH writes it to a file and `cdr-recovery` loads it within about a
minute after the database takes records again. `docker compose logs --since 1h cdr-recovery` has the counts, and
`curl -s 127.0.0.1:8111/readyz` says how much waits. "refused again" needs a look: those rows are tried once a day and
deleted after `CDR_REJECT_KEEP_DAYS` (7). Before the first update to a release that has `cdr-recovery`, save the old
files: [services/cdr-recovery](../../services/cdr-recovery/README.md#first-release).

## Updates

```sh
zenctl verify zenconnect-<version>.zcb    # signature and every file; nothing changes if this fails
zenctl update zenconnect-<version>.zcb    # backup, switch, migrations, health checks; exit 3 = rolled back
```

An update that fails puts the previous release and its database back by itself. Plan updates outside
opening hours: calls in progress end when the stack restarts.

On a build or test server that is updated from source rather than with `zenctl`: when a pull changes
`deploy/compose/docker-compose.yml`, the next `docker compose up -d <service>` also recreates any service whose
definition changed, the database included (a short restart). Run one full `docker compose up -d` in a quiet
window after such a pull, then deploy single services as usual.

After an update on a test appliance, run the acceptance journeys: `make test-journeys` (or
`JOURNEYS="1 9" make test-journeys` for some). It runs the checks behind the 12 journeys of the demo
acceptance script one test script at a time (about 15 minutes on the build server; tests that drive SIP need a `sudo -v` ticket)
and writes `report.md` with each journey's result and what still needs an outside account. Never run it on a
live company's appliance: the checks make test calls and add test companies (removed afterwards).

## Sites with their own Compose file

An appliance installed with `zenctl` gets the stack file of its release. A server that runs its own copy of
`docker-compose.yml` does not: carry these over by hand, in a quiet window, because PostgreSQL and Valkey
restart. `node ci/check-limits.mjs <your compose file>` checks the first two (run it from a source checkout).

1. **Database connections.** Together the services may open about 150 connections, so 50 is too few under load.
   Set `max_connections=180` and give PostgreSQL 1 GB (`mem_limit: 1g`; each connection takes up to 5 MB on
   top of `shared_buffers`). Pass `PG_POOL_MAX` (10) to web-admin, `IVR_DB_POOL_SIZE` (5) to ivr-studio and
   `REPORTING_DB_MAX_CONNS` (10) to reporting. Check: `SHOW max_connections`.
2. **Session store.** Valkey holds only the console's sign-ins. Run it with
   `--maxmemory 128mb --maxmemory-policy noeviction` and `mem_limit: 256m`. With an evicting policy
   (`allkeys-lru`) a full store signs people out without a word; now new sign-ins fail instead, and the alert
   `session_store_full` comes at 80%. Keep the append-only file, so the restart signs nobody out.
3. **Checks of the phone system.** Add the service `ops-host` (same image as `ops`, command `host-checks`, health
   check `/ops host-checks alive`, host network, the NATS login and `OPS_SIP_IP`) and set `OPS_HOST_CHECKS: "1"` on `ops`. Without the setting ops
   works as before and does not watch FreeSWITCH, RTPEngine and the media gateway. With the setting but without
   the service it reports `monitoring_source_error`.
4. **Alerts by e-mail.** Apply migration 149 before the new `ops` starts, and update `web-admin` with it. Set up
   the company's mail account (SMTP & email), then add an email channel under System > Alerts
   > Channels. Look at the channels that are already there first: email channels made while sending was off
   start to send. With several companies on one server set `ZC_SITE_COMPANY` on `ops`, too.
5. **Campaign calls.** The dialer keeps 20% of every trunk's lines (at least one) free for normal calls and
   needs `pbx-control`'s usage reports for that. `DIALER_TRUNK_RESERVE_PCT` on `dialer` changes the share. Enter
   the carrier's real channel limit on each trunk; a trunk without a limit is not held back.
6. **Call records.** Give `freeswitch` the volume `zc_cdr_spool:/var/log/freeswitch/cdr-pg-csv` and add the service
   `cdr-recovery` as in the release's file. Save the files of the old container first, or they are deleted:
   [services/cdr-recovery](../../services/cdr-recovery/README.md#first-release).
7. **Media relay** (only where it is needed): next section.

## Number of calls

The default settings leave room for 40 calls at once. More need more audio ports, in the settings and in the
firewall: docs/ops/sizing.md. How close the server is to its limits: **System > Capacity**.

## Browser phones on strict networks (media relay)

Browser phones send audio straight to RTPEngine's UDP ports. Where a network blocks those, calls connect
without audio. The optional `turn` service (coturn) relays that audio over one port, UDP or TCP 3478, or TLS.
It is off by default.

1. `make env` (or `deploy/compose/gen-env.sh`) adds a random `TURN_SECRET` to `.env`. Never copy it anywhere else.
2. In `.env` set `COMPOSE_PROFILES=turn` and `TURN_URLS` with the name browsers reach, separated by commas:
   `turn:phone.example.com:3478?transport=udp,turn:phone.example.com:3478?transport=tcp`.
3. For networks that let only TLS out, set `TURN_TLS_CERT_FILE` and `TURN_TLS_KEY_FILE` (absolute paths, readable
   by `HOST_UID`), `TURN_TLS_PORT` (5349; 443 when it is free) and add
   `turns:phone.example.com:5349?transport=tcp` to `TURN_URLS`. Restart `turn` when the certificate is renewed.
4. Open 3478/udp, 3478/tcp and the TLS port to the browsers. Docker publishes them past `ufw`, so limit them in
   the network's firewall. Nothing else: the relay reaches RTPEngine inside the server.
5. `docker compose up -d turn ops ops-host web-admin`. **System** then shows "Browser audio relay (TURN)".

Logins are made by the console for signed-in users and end after a short time. The relay sends only to
`SIP_IP` and `ZC_RTP_ADVERTISE_IP`. When `ZC_RTP_ADVERTISE_IP` is set, the server must also reach itself at that
address on the RTP ports; allow this in the cloud firewall. Changing `TURN_SECRET` ends every login: restart
`turn` and `web-admin` together. Do not run the relay on the host network: FreeSWITCH trusts calls that come from
the server's own address. On an offline appliance load the coturn image first; the bundle does not contain it.

## Backups

Set up once and check monthly: [backup-restore.md](backup-restore.md). The daily backup runs at 02:30 and
the restore drill on the first Sunday of the month; both report to **System**.

## Audit receipts (monthly)

Once a month a company admin or auditor opens **Audit log**, presses **Receipt** on the chain card and keeps the
file outside the appliance (the auditor's e-mail, a ticket). To check one later: **Check a receipt**, open the file.
"The receipt matches" means no entry up to its position changed. Any other answer is a security incident: keep the
appliance running, export the audit log as CSV, and escalate. The receipt holds a position and a fingerprint only,
no names or content.

## Logs and what they never contain

Services log to Docker's json-file driver, rotated by size. No log holds a password, key, token or
`.env` value (tests/phase6d checks this). Customer words appear only where a service must log them for a
failed request; call transcripts live in the database, not in logs.

## Common incidents

| What people notice | First look | Usual fix |
|--------------------|------------|-----------|
| No calls in or out | **System**: trunk alert; Routing > Voice & chat > "Health and log" | carrier credentials or IP changed; the carrier's status page |
| Calls connect with no audio | `rtpengine` and `media-gateway` in `zenctl status`; firewall for the RTP port range | open the RTP range; set `SIP_IP` to the address phones reach; only browser phones on one strict network: the media relay above |
| Alert e-mails do not arrive | **System > Alerts**: the state and reason of the message | "delivery is off": set up SMTP & email and use its test; "queued" for long: `web-admin` log |
| Agents get no queue calls | Live wallboard: are agents "Available" and in the queue? | add them to the queue; check the queue's business hours |
| AI features say they need a model | Services > AI models and keys | add a key and press "Test"; the offline mock never answers for real |
| AI agent hands every call over | **System > Alerts**: AI provider or budget alert | provider outage (falls back to people by design) or a used-up budget in AI usage |
| Console slow | **System**: database and disk | free disk (never delete recordings or backups by hand); `docker compose logs web-admin` |
| Disk filling up | **System > Alerts** disk rule | shorten recording retention in Recording and AI; move backups to their own disk |
| "Single sign-on did not work" on the sign-in page | Audit log: `auth.sso_refused` entries say why (token_rejected with the reason, no role, domain); Sign-in and access > "Test" | clock on the appliance (tokens expire), the redirect address registered at the provider, the client secret (expired secrets are common in Entra ID); SAML: the provider's signing certificate (Entra ID rolls it over; paste the new one), ZenConnect's identifier and reply address at the provider, and the groups attribute; people can still use their password |
| "Account locked" when signing in | Audit log: `auth.account_locked`; Sign-in and access > "Locked right now" | press "Unlock" there or in the person's Users menu, or wait out the lock time; many locks at once mean someone is guessing passwords: check the source addresses in the web-admin log and consider single sign-on |
| Someone's phone or laptop was lost or stolen | Users | "Sign out everywhere" in their menu ends every browser session and app token at once; then reset their password and two-step sign-in |
| A supervisor says the wallboard or call history is empty, or Analytics says "not allowed" | Sign-in and access > "Who supervisors see" | with "Only the queues they supervise", they see only queues listing their extension (Routing > Queues, Supervisors and notifications); add them there, or set the rule back to the whole company. Analytics, reports, call intelligence and coaching show only their queues and agents (conversation and AI agent figures, scheduled reports, the whole-company forecast and company-wide insights are refused); Ask is not available to limited supervisors in this version. They see a change after reloading the page |
| A quality reviewer, integration admin or auditor sees "not allowed" on a page | Users (their roles); the access report | the roles reach only their pages (ADR 0035 s9); the menu must list the role (owner patch appshell-new-roles-116); an auditor changes nothing by design |
| The directory (Entra ID, Okta) reports provisioning errors, or people are not added or disabled | Sign-in and access > "Directory sync" (keys that can sync, people and groups it manages, last change); audit log `directory.*` | the API key needs the scope directory:write and must not be revoked or expired; 409 uniqueness means the e-mail belongs to another company or the directory already manages it; 409 on disable means it is the company's last administrator |
| Someone lost the phone with their sign-in codes | Audit log > Sign-in and access | an administrator presses "Reset" next to them (or Users > "Reset two-step sign-in"); they set it up again at their next sign-in if it is required |

## Keys and secrets

- Secrets live only in `/opt/zenconnect/stack/.env` and `stack/secrets/` (mode 600) and in backups
  (encrypted). Never copy them into tickets, chats or e-mail.
- Service signing keys: `deploy/compose/service-keys.sh` makes new ones; restart the services named in
  its output afterwards.
- AI provider keys are entered in the console and stored encrypted by the AI gateway; they are never shown
  back.
- Two-step sign-in (ADR 0035): `MFA_REQUIRE_PLATFORM_ADMIN=1` makes it required for system administrators, and
  the optional `MFA_ENCRYPTION_KEY` (32 random bytes, base64) also encrypts the stored authenticator secrets.
  Both go in `stack/secrets/web-admin.env`; restart web-admin afterwards. Keep the key in the backups: without it
  nobody who has two-step sign-in can sign in, and a system administrator must reset them with
  `SELECT auth_mfa_remove('<user id>', '<own id>')` in psql.

- Recordings and trunk passwords can be stored encrypted (ADR 0167). The keys are in `secrets/recordings.env` and
  `secrets/trunk-secrets.env`. Keep a copy away from this host and from the backups: without it the recordings cannot
  be played, and every trunk password has to be typed in again. Switching on, a new key and the way back:
  `docs/ops/phase-4-release-notes.md`.

## Escalating to support

Send: `zenctl status` output, the alert names from **System > Alerts**, the time it started, and
`docker compose logs --since 1h <service>` for the service involved. Never send `.env`, `secrets/`,
backups or recordings.
