# Operating a ZenConnect appliance

For the person who runs the appliance day to day. Build plan task P6-14. Commands run as root on the
appliance; `zenctl` is in `/usr/local/sbin`, the stack in `/opt/zenconnect/stack` (see
[deploy/appliance/README.md](../../deploy/appliance/README.md)). Company settings are changed in the console;
the guides for that are [administrator](../guides/admin.md), [supervisor](../guides/supervisor.md) and
[agent](../guides/agent.md).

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
connections); `web-admin`, `collab`, `reporting`, `ops`, `livekit`, `webphone`, `call-export`.

Restarting `web-admin` signs nobody out. Restarting a telephony service drops the calls it carries;
do it outside opening hours. `voice-agent` hands live AI calls to a person when it is restarted.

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
| Calls connect with no audio | `rtpengine` and `media-gateway` in `zenctl status`; firewall for the RTP port range | open the RTP range; set `SIP_IP` to the address phones reach |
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

## Escalating to support

Send: `zenctl status` output, the alert names from **System > Alerts**, the time it started, and
`docker compose logs --since 1h <service>` for the service involved. Never send `.env`, `secrets/`,
backups or recordings.
