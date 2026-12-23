# ops

Appliance operations for ZenConnect (build plan P6-03, P6-04, P6-09, P6-13): one small Go service
(port 8110) behind the console's **System** page.

| Area | What it does | Where |
|------|--------------|-------|
| Status and metrics | Checks every service every 15 s (HTTP `/healthz` + `/readyz`, Valkey PING and memory; the host-network services through `ops-host`, see below), PostgreSQL, NATS/JetStream, disks, certificates, trunks, queues, AI providers, connections, the audit chain, backups and the licence. `/metrics` exposes all of it in Prometheus format, one series per service. | `internal/probe`, `internal/metrics` |
| Alerts | 31 documented rules (`docs/ops/alerts.md`, generated from the code and checked by a test) with hold times; firing and resolved alerts in `ops_alerts`, acknowledgement in the console. | `internal/alerts` |
| Notifications | E-mail, Microsoft Teams, SNMP trap and syslog channels per company or for the appliance. **E-mail is sent** through the company's mail account (migrations 145 and 149: `zc_mail_outbox` kind `ops_alert`, delivered by web-admin). Teams, SNMP and syslog are **mocked**: rendered exactly as they would be sent and stored with status `mocked`. | `internal/alerts/notify.go` |
| Central logs | Docker sends every container's output by syslog (opt-in override `deploy/compose/docker-compose.logging.yml`); ops removes secrets, keeps one file per day for `OPS_LOG_RETENTION_DAYS` (7) and serves searches. | `internal/logs` |
| Support bundle | A tar.gz with status, alerts, metrics, warning/error log lines and settings counts. Secrets, e-mail addresses, phone numbers, SIP addresses, conversation text and names are removed; tested with planted values. | `internal/bundle`, `internal/redact` |
| Backups | Reads the status files `zenctl backup --scheduled` and `zenctl restore-test` write, and alerts on a failed or missing backup or restore drill. | `internal/probe/backups.go` |
| Licence | Offline Ed25519-signed licence file: agents, AI agents, messaging channels, expiry, optional appliance binding. Warnings from 90% of a limit and 30 days before expiry; an expired or exceeded licence only warns for 30 days, then blocks adding more of what is over. **A licence never ends or refuses a call, chat or AI session.** | `internal/licence` |
| Configuration history | Migration 094 records every change to 56 settings tables (who, when, before and after, secrets redacted) by trigger; 114 adds 5 later ones (AI budgets, reminders, data retention, two-step and password/session rules). A new settings table registers itself with `SELECT cfg_track_table(...)` in its own migration. Revert one change; export a company's settings and import them on another appliance (dry run by default). | `internal/cfgsync` |

## Checks on the host network

FreeSWITCH, Kamailio, RTPEngine, the media gateway, pbx-control and pbx-provisioner listen on the host's
loopback or on ports the firewall keeps closed, so the ops container cannot reach them. The compose service
`ops-host` runs the same program as `ops host-checks` on the host network. Every 10 seconds it sends SIP
OPTIONS to FreeSWITCH and Kamailio, a `ping` to RTPEngine's control port, reads the health pages of the
others, asks the media relay (TURN) for a STUN answer when one is used, and publishes the results as
`ops.host.checks` (core NATS). It has no database access and opens no port. With `OPS_HOST_CHECKS=1` ops
shows these services and alerts on them; a report older than 45 seconds counts as unknown and raises
`monitoring_source_error`, never "down".

Trunks: `trunk_down` uses the gateway state and, for trunks that do not register, the trunk monitor's latest
OPTIONS check (`trunk_samples`). Some carriers ignore OPTIONS and still carry calls, so a trunk with a call in the
last 24 hours is not down, and one that has not answered a check in 7 days is unknown (`internal/probe/trunk.go`). `trunk_lines_full` uses the calls per trunk pbx-control publishes every
10 seconds. Alerts whose source cannot be read stay open instead of resolving.

## Running

In compose (`deploy/compose/docker-compose.yml`, service `ops`). Environment:

| Variable | Default | Meaning |
|----------|---------|---------|
| `OPS_DATABASE_URL` | required | as `zen_app` |
| `AUTH_JWKS_FILE` / `AUTH_JWKS_URL` | | web-admin's signing keys; tokens need `aud` `ops` |
| `NATS_URL`, `NATS_APP_USER`, `NATS_APP_PASSWORD` | | queue stats in, alert events out |
| `OPS_NATS_MONITOR_URL` | | `http://nats:8222` |
| `VALKEY_PASSWORD` | | Valkey PING and INFO |
| `OPS_HOST_CHECKS` | off | `1`: expect the reports of `ops-host` |
| `OPS_SIP_IP` | | address of the SIP services: checked by `ops-host`, or (Kamailio only) by ops itself without `OPS_HOST_CHECKS` |
| `OPS_TURN_ADDR` | | `host:port` of the media relay, when there is one (set it for both services) |
| `OPS_CERTS_DIR` | | certificates to watch |
| `OPS_DISKS` | `data=/` | `name=path,...` |
| `OPS_LOG_DIR`, `OPS_LOG_RETENTION_DAYS`, `OPS_SYSLOG_ADDR` | `/var/lib/zc-ops/logs`, 7, off | central logs |
| `OPS_BACKUP_STATUS_DIR` | off | zenctl's status directory, read-only |
| `OPS_LICENCE_TRUST_DIR` | | `*.pub` licence keys this appliance trusts |
| `OPS_MACHINE_ID_FILE` / `OPS_APPLIANCE_ID` | `/host/machine-id` | appliance id for licence binding (a hash, never the raw id) |
| `ZC_DEPLOYMENT`, `ZC_SITE_COMPANY_ID` | `appliance`, oldest company | who sees appliance-wide parts, and whose mail account sends the appliance's alerts (`ZC_SITE_COMPANY`, the short name web-admin uses, also sets the mail account) |
| `OPS_METRICS_TOKEN` | | bearer for `/metrics` (else open on 127.0.0.1) |
| `OPS_INTERVAL`, `OPS_DISK_LOW_PCT`, `OPS_QUEUE_WAITING` | 15s, 15, 10 | tuning |

Licence keys and files (on an offline machine for real keys):

```
ops licence keygen --id vendor-2027 --out ./keys          # vendor-2027.key (secret) + vendor-2027.pub
ops licence sign --key keys/vendor-2027.key --in licence.json --out acme.lic
ops licence inspect acme.lic --trust ./keys
```

No production key is built in yet: the trust directory decides. The phase test makes a throwaway key.

## Tests

`go test -race ./...` uses a throwaway PostgreSQL with every migration (server binaries on the machine,
or `OPS_TEST_PG_ADMIN_URL`). On the appliance: `make test-phase6a` (tests/phase6a_test.sh).

## Known gaps

- Only ai-gateway and voice-agent have their own `/metrics`; the others are measured from outside
  (health, readiness, latency) by ops.
- Teams, SNMP and syslog delivery is mocked. Sending them is a later, owner-approved step.
- E-mail needs PostgreSQL and web-admin: an alert that one of them is down does not leave the appliance
  until it is back. Scrape `/metrics` from another machine for those.
- The licence check (`/system/licence/check`) is advisory: other services do not call it yet.
- Central logs remove secrets as lines arrive; e-mail addresses and phone numbers stay in the
  appliance's own logs (read only by its administrators) and are removed from the support bundle.
- The console's System page opens at `/audit/system` (under the Audit log menu item) until the menu
  (`AppShell.tsx`, owned elsewhere) gets a System item pointing at `/system`; supervisors reach it then.
- Config export covers settings tables, not people (users, extensions, agents, memberships); an
  import is matched by id, so it is for copying between appliances, not between companies on one.
