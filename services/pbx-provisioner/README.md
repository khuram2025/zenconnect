# pbx-provisioner

Keeps FreeSWITCH's per-tenant directory and dial plans in step with PostgreSQL.
Contract: `docs/adr/0004-pbx-events.md` §1 (events) and ADR 0003.

- Consumes `zc.<tenant>.pbx.extension.created|updated|deleted` (durable consumer
  `pbx-provisioner-ext` on stream `ZC_PBX`).
- Reads tenants and subscribers as role `zen_pbx_provisioner` (read-only, no HA1).
- Renders `/etc/freeswitch/zen` (`render.py`), runs `reloadxml` via the loopback
  event socket, and flushes registrations of deleted extensions.
- Generates voicemail PINs for new extensions into `secrets/sip-credentials.json`
  (600). Nothing secret goes over NATS.
- Health: `GET http://127.0.0.1:8098/healthz` and `/readyz`.

Runs in `deploy/compose` (`make up`). Configuration: see `.env.example`.
Test: `make test-phase1b`.
