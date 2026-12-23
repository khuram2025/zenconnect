# cdr-recovery

Loads the call records PostgreSQL refused when FreeSWITCH wrote them.

FreeSWITCH writes one `cdrs` row per call (`mod_cdr_pg_csv`). When the INSERT fails (the database is down or restarting,
or the row is refused) the module appends the statement to `cdr-spool.sql` and never looks at it again. That folder is now
the volume `zc_cdr_spool`; this worker reads it every 30 seconds.

| row | what happens |
|---|---|
| has a company, not in `cdrs` | loaded: pricing and exports run as for any call |
| its `call_uuid` is in `cdrs` already | nothing is written, removed from the file |
| no company | removed, counted in the log by hangup cause. `cdrs` cannot hold it and no company could see it |
| refused again (bad value, company deleted) | moved to `rejected/`, tried once a day, deleted after `CDR_REJECT_KEEP_DAYS` (7) |
| the database is still not there | stays, in order; the next round starts at the same row |

**Never twice.** A call has one row, so `cdr_recover()` (migration 152) checks `call_uuid` under a lock, in the same
transaction as the insert. That also covers a first INSERT that arrived while only its answer was lost, a worker killed
between loading and clearing, and a file handed over twice.

**The file stays open in FreeSWITCH.** It is never renamed, cut or deleted under its own name, because a row could be
written in between. Loaded rows become a hole: zero bytes that use no disk space. `ls` therefore shows a growing size;
`du` shows what is used. FreeSWITCH is not asked to rotate the file either: on that signal the module closes its database
connection without the lock its inserts use, which can crash it under load (1.10.12 source). Other files named
`cdr-spool.sql.*` are deleted once they are empty.

**What the statements are not.** They hold what callers sent, so they are never run: each is parsed into column values.

The log and `/readyz` (127.0.0.1:8111) have counts, causes and error codes, never numbers. The worker holds no database
connection while there is nothing to load.

Limits
- A recovered call appears where lists sort by arrival (Recent calls) when it is loaded, with its true time.
- Usage limits and the fraud guard count it when it is loaded. A block they set then is based on past calls.
- Rows wait outside customer data erasure. After a long outage, let the rows load before erasing a customer.
- A `cdr-spool.csv` (another `spool-format`) is not read: it does not name its columns.
- The volume is not in backups: it is empty except during trouble.

## First release

Services: migration **152** first, then `freeswitch` (created again for the volume, same image: **calls drop**) and the
new `cdr-recovery`. Nothing else changes. Keep this order, or save and load by hand:

```sh
cd <the stack's compose folder>
docker compose stop freeswitch                      # quiet window: calls drop here
./rescue-call-records.sh save /root/call-records    # before any `up`: creating the container deletes the old files
bash migrate.sh
docker compose up -d --no-deps freeswitch cdr-recovery
./rescue-call-records.sh load /root/call-records
docker compose logs --since 5m cdr-recovery         # "loaded n, present n, no company n"
rm -r /root/call-records                            # phone numbers: when the counts add up
```

Going back: the old `freeswitch` definition without the volume and no `cdr-recovery`. Migration 152 can stay. Rows still
waiting are in the volume `zc_cdr_spool`.

## Tests

`ci.sh`: parsing and file handling with a stand-in database. `test_database.py` runs `cdr_recover()` and the worker as
`zen_cdr` on a loopback Postgres when `ZC_TEST_PG` is set. `tests/phase1_test.sh cdr_recovery` checks the containers.
