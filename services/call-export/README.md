# call-export

Optional exports of call data that **leave the appliance**. Everything is off by default; contract in
[docs/csat-and-cdr-export.md](../../docs/csat-and-cdr-export.md).

| export | per company (database) | process switch | allow-list |
|---|---|---|---|
| 3CX-compatible CDR, Active Socket (27 fields, one line per call) | `cdr_export_settings.enabled` (055) | `CALL_EXPORT_CDR_SOCKET=on` | `CALL_EXPORT_CDR_ALLOW=host:port,...` |
| Post-call CSAT webhook (`zenconnect.csat/v1` JSON) | `csat_surveys.webhook_enabled` (054) | `CALL_EXPORT_CSAT_WEBHOOK=on` | `CALL_EXPORT_WEBHOOK_ALLOW=<url prefix>,...` |

All three keys are needed before anything is sent. With both process switches off the worker connects to nothing.
The database role `zen_call_export` is created by 054 **without a password**; set one only when switching exports on
(`ALTER ROLE zen_call_export PASSWORD ...`, value kept in the gitignored `.env`). It can only call the claim/done
functions of 054/055, never read `cdrs` or `csat_responses` directly.

Files: `threecx_cdr.py` (line formatter), `call_export.py` (worker: Active Socket client, webhook sender, health on
127.0.0.1:`HEALTH_PORT`). Optional `CALL_EXPORT_WEBHOOK_SECRET` signs each POST (`X-ZenConnect-Signature:
sha256=<hex HMAC of the body>`); `Idempotency-Key` is the survey response id.

Tests (`ci.sh`): golden lines from `fixtures/cdr_facts.json`, hostile values, and both senders against servers on
127.0.0.1. `test_db_loopback.py` runs the whole path on a loopback Postgres when `ZC_TEST_PG` is set (CI phase0 job).

Not in `deploy/compose` yet (the build thread adds it when an export is wanted).
