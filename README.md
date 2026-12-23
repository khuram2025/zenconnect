# ZenConnect

See the [cloud deployment and mobile release guide](docs/cloud-release.md) for the AWS services, private configuration and Android 1.1 build.

AI-first IP-PBX and contact center, shipped as an on-site appliance.

This repository currently holds:

- **Phase 0 — engineering foundations**: a reproducible development stack and
  acceptance tests for the data plane that everything else builds on.
- **Phase 1 (dev scale) — telephony core**: multi-tenant Kamailio SIP edge
  (PostgreSQL auth, TLS, WSS, topology hiding, flood bans) and RTPEngine
  (RTP / SDES-SRTP / WebRTC DTLS-SRTP) in front of a FreeSWITCH PBX with
  per-tenant dial plans, transfers, park/pickup, groups, time conditions,
  recording, voicemail/MWI and CDRs in PostgreSQL; a WebRTC web phone; SIPp,
  libsrtp and headless-Chromium acceptance tests. See
  `docs/adr/0002-telephony-core-dev.md` for scope and what is deferred.

## Layout

| Path | Purpose |
|------|---------|
| `docs/adr/` | Architecture Decision Records |
| `deploy/compose/` | Docker Compose dev stack, migrations, tenant provisioning |
| `deploy/compose/telephony/` | Kamailio, FreeSWITCH, RTPEngine images and config |
| `deploy/compose/webphone/` | Dev WebRTC web phone (JsSIP) |
| `services/` | Application services (later phases) |
| `services/web-admin/` | Web app: admin console, agent desktop, supervisor wallboard, sign-in service |
| `services/integrations/` | Connector framework: CRM and third-party integrations (Salesforce, HubSpot, Teams, webhooks), ADR 0006 |
| `tests/` | Acceptance tests (`phase0_test.sh`, `phase1_test.sh`, SIPp scenarios, tools) |
| `Makefile` | Entry points: `make up`, `make down`, `make test`, `make provision` |

## Quick start (dev VM)

```sh
make up      # .env (random secrets, SIP_IP) -> data plane -> migrations -> tenants -> telephony, waits for healthy
make test    # Phase 0 checks (a-g) + Phase 1 checks; PASS/FAIL per check
make test-phase0 CHECKS="b d"             # rerun selected Phase 0 checks
make test-phase1 P1_CHECKS="srtp webrtc"  # rerun selected Phase 1 checks
make provision   # after editing deploy/compose/tenants.json (keeps existing passwords)
make down    # stops the stack (volumes are kept)
```

Phase 1 tests need `sip-tester` (SIPp) and `jq` on the host and passwordless
sudo (SIPp needs raw sockets to play RTP). The SRTP check creates
`tests/.venv` with `pylibsrtp`; the WebRTC check builds a headless-Chromium
image (`tests/webrtc`).

## Phase 1 telephony

| Service | Image | Listens | Memory limit |
|---------|-------|---------|--------------|
| Kamailio 6.0 (SIP edge) | built from `ubuntu:26.04` | `SIP_IP` udp/tcp 5060, tls 5061, wss 8443 | 256 MiB |
| RTPEngine 12.2 (media relay) | built from `alpine:3.22` | `SIP_IP` 16384-16584/udp (docs/ops/sizing.md); control on 127.0.0.1 | 512 MiB |
| FreeSWITCH 1.10 (PBX) | built from `alpine:3.22` | `SIP_IP`:5070 (not opened in ufw); RTP on 127.0.0.1 only | 1 GiB |
| Web phone (nginx + JsSIP) | built from `nginx:1.28-alpine` | `https://SIP_IP:8080` | 32 MiB |

### Tenants and credentials

Dev tenants are `acme.local` (1000-1005, 1023) and `globex.local` (1000-1003),
defined in `deploy/compose/tenants.json`. Every extension has its own random
SIP password and voicemail PIN in `deploy/compose/secrets/sip-credentials.json` on
the VM (mode 600, never committed). The database stores only HA1 hashes. To
read one password on the VM:

```sh
jq -r '."acme.local"."1001".password' deploy/compose/secrets/sip-credentials.json
```

### Register a softphone (Zoiper, Linphone, MicroSIP, a desk phone)

| Setting | Value |
|---------|-------|
| Username / auth user | extension, e.g. `1001` |
| Domain / realm | tenant domain, e.g. `acme.local` |
| Password | from `secrets/sip-credentials.json` |
| Proxy / outbound proxy | `SIP_IP:5060` (UDP or TCP), or `SIP_IP:5061` with TLS + SRTP (SDES) |

The domain is the tenant name, not the IP. Set the server/proxy to the VM's
address and the domain to `acme.local`. Then try 9196 (echo), another
extension, 3000 (conference) or `*98` (voicemail).

### Use the web phone

1. Import `deploy/compose/certs/ca.crt` as a trusted CA in the browser (or open `https://SIP_IP:8443` once and accept the certificate).
2. Open `https://SIP_IP:8080`.
3. Enter extension, domain (`acme.local`) and password, click Register, then call 9196.

### Dial plan (per tenant)

| Number | Feature |
|--------|---------|
| extension | call it (unanswered/unregistered → voicemail) |
| 9196 | echo test |
| `*98` / `*99<ext>` | voicemail menu / leave a message for `<ext>` |
| 3000-3099 | conference rooms (scoped to the tenant) |
| `*70`, then 7001-7099 | park (slot announced) / retrieve |
| `**<ext>` | directed pickup of a call ringing at `<ext>` |
| `*4` in a call | attended transfer: enter the 4-digit target, hang up to complete |
| SIP REFER | blind transfer from the phone's transfer button |
| 6000 / 6001 | acme ring group (1001+1002 together) / hunt group (1001 then 1002) |
| 6100 | acme time condition: 09-17 → echo, otherwise → voicemail 1005 |
| calls to acme 1003 | recorded; path in the CDR |

CDRs land in PostgreSQL table `cdrs` with `tenant_id` under row-level security.

### PBX services and events (ADR 0003 / 0004)

| Service | What it does | Health |
|---------|--------------|--------|
| `services/pbx-provisioner` | consumes `zc.<tenant>.pbx.extension.created\|updated\|deleted`, re-reads `sip_subscribers`, re-renders FreeSWITCH config and reloads it (about 2.5 s end to end) | `127.0.0.1:8098/readyz` |
| `services/pbx-control` | publishes `zc.<tenant>.call.started\|answered\|ended\|bridged\|bridge_failed` to stream `ZC_CALL`; serves `call.cmd.bridge\|cancel_bridge\|transfer\|originate` and `pbx.cmd.device_check_sync`; asks the ACD to enqueue calls to 8000-8099 | `127.0.0.1:8099/readyz` |

| `services/acd` (ADR 0005) | queues, skills, agent states; answers `queue.cmd.enqueue` and drives `call.cmd.bridge`. Runs in the dev stack with a 64 MB limit; REST on `127.0.0.1:8093` verifies JWTs against dev keys from `deploy/compose/acd-dev-keys.sh` (git-ignored, under `secrets/`) until web-admin's JWKS is in the stack | `127.0.0.1:8093/readyz` |

To add an extension from another service, insert it into `sip_subscribers`
as `zen_app` (transaction-local tenant, HA1 only), then publish
`extension.created`. The full event and command contract, including every
field, is in `docs/adr/0004-pbx-events.md`; the ACD side is ADR 0005.
`deploy/compose/tenants.json` is seed data only (`make provision`).

| Number | Feature |
|--------|---------|
| 8000-8099 | ACD queue: answer, music on hold, enqueue with the ACD (no ACD answer → "not available", hang up) |

### Install CA (TLS 5061, WSS 8443, web phone 8080)

`make up` runs `deploy/compose/certs.sh`, which creates this install's own CA
the first time. Each appliance gets its own. The CA lives in
`deploy/compose/certs/` (git-ignored, `ca.key` mode 600). The script signs the
edge certificate with SAN = `SIP_IP` plus every tenant SIP domain, and
re-issues it when tenants change or it nears expiry. Phones, provisioning
templates and browsers trust `certs/ca.crt`:

```sh
PROV_SIP_CA_CERT_FILE=deploy/compose/certs/ca.crt
openssl s_client -connect SIP_IP:5061 -CAfile deploy/compose/certs/ca.crt -verify_ip SIP_IP   # Verify return code: 0 (ok)
```

Secrets live only in `deploy/compose/.env` and `secrets/sip-credentials.json`
(git-ignored, mode 600). `deploy/compose/.env.example` documents the variables.

## Phase 0 services

| Service | Image | Memory limit | Ports (host) |
|---------|-------|--------------|--------------|
| PostgreSQL | `postgres:17` | 1 GiB (`POSTGRES_MEM_LIMIT`) | `127.0.0.1:5432` |
| Valkey | `valkey/valkey:8` | 256 MiB (`VALKEY_MEM_LIMIT`), data up to 128 MB (`VALKEY_MAXMEMORY`) | `127.0.0.1:6379` |
| NATS + JetStream | `nats:2-alpine` (user/password from `.env`) | 256 MiB | `127.0.0.1:4222`, `127.0.0.1:8222` |

Data-store ports are bound to loopback on purpose: Docker-published ports
bypass `ufw`, so binding to `0.0.0.0` would expose them to the LAN.

### Multi-tenancy

Every tenant-owned table carries `tenant_id` and is protected by PostgreSQL
row-level security (`ENABLE` + `FORCE`). The application connects as the
non-superuser role `zen_app` (no `BYPASSRLS`) and must run
`SET app.tenant_id = '<uuid>'` per session/transaction; with no tenant set,
queries return zero rows. See `deploy/compose/initdb/sql/001_schema.sql`.

See `docs/adr/0001-dev-environment.md` for why development uses Compose.
