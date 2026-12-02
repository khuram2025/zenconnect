# ZenConnect

AI-first IP-PBX and contact center, shipped as an on-site appliance.

This repository currently holds **Phase 0 — engineering foundations**: a
reproducible development stack and acceptance tests for the data plane that
everything else builds on.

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
make up      # creates deploy/compose/.env with random secrets on first run, starts the stack, waits for healthy
make test    # runs all Phase 0 checks (a-g) and prints PASS/FAIL per check
make test CHECKS="b d"   # rerun only selected checks
make down    # stops the stack (volumes are kept)
```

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
