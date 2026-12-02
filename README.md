# ZenConnect

AI-first IP-PBX and contact center, shipped as an on-site appliance.

This repository currently holds:

- **Phase 0 — engineering foundations**: a reproducible development stack and
  acceptance tests for the data plane that everything else builds on.
- **Phase 1 (dev scale) — telephony core**: Kamailio SIP edge in front of a
  FreeSWITCH PBX, with SIPp acceptance tests. See
  `docs/adr/0002-telephony-core-dev.md` for scope and what is deferred.

## Layout

| Path | Purpose |
|------|---------|
| `docs/adr/` | Architecture Decision Records |
| `deploy/compose/` | Docker Compose dev stack (PostgreSQL 17, Valkey 8, NATS 2 + JetStream) |
| `services/` | Application services (empty until Phase 1) |
| `tests/` | Acceptance / integration tests |
| `Makefile` | Entry points: `make up`, `make down`, `make test` |

## Quick start (dev VM)

```sh
make up      # fills in deploy/compose/.env (random secrets, SIP_IP), builds images, starts, waits for healthy
make test    # Phase 0 checks (a-g) + Phase 1 checks; PASS/FAIL per check
make test-phase0 CHECKS="b d"        # rerun selected Phase 0 checks
make test-phase1 P1_CHECKS="flood"   # rerun selected Phase 1 checks
make down    # stops the stack (volumes are kept)
```

Phase 1 tests need `sip-tester` (SIPp) on the host and passwordless sudo
(SIPp needs raw sockets to play RTP).

## Phase 1 telephony

| Service | Image | Listens | Memory limit |
|---------|-------|---------|--------------|
| Kamailio 6.0 (SIP edge) | built from `ubuntu:26.04` | `SIP_IP` udp/tcp 5060, tls 5061 | 160 MiB |
| FreeSWITCH 1.10 (PBX) | built from `alpine:3.22` | `SIP_IP`:5070 (not opened in ufw), RTP 16384-16584/udp | 384 MiB |

Dial plan (FreeSWITCH sample): extensions 1000-1019 (password
`FS_DEFAULT_PASSWORD` in `.env`), 9196 echo, 3000-3099 conference rooms,
unanswered/unregistered extensions go to voicemail, `*98` voicemail menu.
Register a softphone to `SIP_IP:5060` (or TLS on 5061) as `1000@SIP_IP`.

Secrets live only in `deploy/compose/.env` (git-ignored, mode 600).
`deploy/compose/.env.example` documents the variables.

## Phase 0 services

| Service | Image | Memory limit | Ports (host) |
|---------|-------|--------------|--------------|
| PostgreSQL | `postgres:17` | 512 MiB | `127.0.0.1:5432` |
| Valkey | `valkey/valkey:8` | 160 MiB | `127.0.0.1:6379` |
| NATS + JetStream | `nats:2-alpine` | 256 MiB | `127.0.0.1:4222`, `127.0.0.1:8222` |

Data-store ports are bound to loopback on purpose: Docker-published ports
bypass `ufw`, so binding to `0.0.0.0` would expose them to the LAN.

### Multi-tenancy

Every tenant-owned table carries `tenant_id` and is protected by PostgreSQL
row-level security (`ENABLE` + `FORCE`). The application connects as the
non-superuser role `zen_app` (no `BYPASSRLS`) and must run
`SET app.tenant_id = '<uuid>'` per session/transaction; with no tenant set,
queries return zero rows. See `deploy/compose/initdb/sql/001_schema.sql`.

See `docs/adr/0001-dev-environment.md` for why development uses Compose.
