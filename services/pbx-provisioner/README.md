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

## Spoken language (migration 158)

FreeSWITCH's voicemail and the two messages before a call ends speak Arabic or English. Who hears what
(`features.spoken_language`):

| Listener | Order |
|---|---|
| a caller | the language chosen in an IVR, the department's, the company's (Dial codes and voicemail > Spoken language) |
| a mailbox owner | the person's own language and time zone (Users), the company's |

A company where nobody uses Arabic keeps its dial plan unchanged. The phrases are in `lang/`, written to
`/zen-generated/lang` and included by the FreeSWITCH image (`zen_languages=1` in its vars.xml). With an older image the
voicemail stays English. Release the provisioner first, then the FreeSWITCH image.
