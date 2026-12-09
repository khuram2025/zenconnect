# Post-call CSAT surveys and 3CX-compatible CDR export: contract

Migrations `054_csat_surveys.sql` and `055_cdr_socket_export.sql` (on top of 044 IVR numbers). Owners: ivr-studio
(survey settings API), pbx-control (records answers while the survey flow runs, `csat.py`), pbx-provisioner (renders
the transfer alias), services/call-export (optional exports). Status: review branch only, synthetic tests only; never
run against a real 3CX, real calls or real data.

Tests: `tests/csat_cdr_db_test.sh` (SQL, 50 checks), `services/pbx-control/test_csat.py` (survey on synthetic calls),
`services/pbx-provisioner/tests/test_csat_alias.py` (dial plan), `services/ivr-studio/test/csat-*.test.ts` (API,
store), `services/call-export/test_*.py` (27-field line, loopback senders, end to end on loopback Postgres).

## 1. Everything is off by default

| what | default | how it is switched on |
|---|---|---|
| recording survey answers on the appliance | off (no `csat_surveys` row, or `enabled = false`) | `PUT /surveys/{flow_id}` with `enabled: true` |
| keeping unfinished (abandoned) surveys | on, once the survey is on | `store_abandoned: false` keeps only completed ones |
| CSAT webhook | off | `webhook_enabled` + `webhook_url` on the survey **and** call-export `CALL_EXPORT_CSAT_WEBHOOK=on` **and** the URL prefix in `CALL_EXPORT_WEBHOOK_ALLOW` |
| 3CX Active Socket CDR | off (no `cdr_export_settings` row, or `enabled = false`) | `cdr_export_settings` row with `enabled`, `host`, `port` **and** call-export `CALL_EXPORT_CDR_SOCKET=on` **and** `host:port` in `CALL_EXPORT_CDR_ALLOW` |

The export worker's database role `zen_call_export` has no password until an administrator sets one, and can only
call the claim/done functions below. call-export is not in `deploy/compose`.

## 2. Setting up the post-call survey (importer order)

Synthetic example: `services/pbx-control/fixtures/csat-8252-flow.json` (valid `zenconnect.ivr/v1`, three scripted
tests): answer, intro speech, `rating` (input, 1 key, `pattern: "[1-5]"`, `save_as: rating`), `solved` (menu,
`1` = yes, `2` = no), both with `timeout_ms: 5000` and `max_attempts: 3` (2 retries), goodbye speech, hangup. A timed-out
or invalid question goes on to the next one (`on_failure`), so partial answers are possible.

1. `POST /api/v1/tenants/{tid}/ivr/flows` with the definition, then `POST /flows/{id}/publish`.
2. `PUT /numbers/8252` `{flow_id, name}` (044; any free 4-digit number works).
3. `PUT /surveys/{flow_id}`:
   ```json
   {"enabled": true, "campaign_slug": "post-call-csat", "transfer_alias": "calleva",
    "questions": [{"node": "rating", "tag": "rating"}, {"node": "solved", "tag": "solved"}]}
   ```
   Omitted fields: `campaign_slug` `post-call-csat`, `transfer_alias` none, `questions` `[]` (= every `collect_dtmf`
   node, tag = `save_as`, else node id), `store_abandoned` true, `webhook_enabled` false, `webhook_url` none.
   Checks: questions must be `collect_dtmf` nodes of the flow (published, else latest version) and not `sensitive`;
   tags `^[a-z][a-z0-9_]{0,31}$`, each node and tag once, up to 10; `transfer_alias` `^[a-z][a-z0-9_.-]{1,31}$`, never
   a number, `zc_`/`zen_` reserved, one per company (409 `alias_in_use`); `webhook_url` http(s) without user name or
   password. Emits `zc.<tid>.ivr.survey.created|updated|deleted` `{flow_id, enabled, transfer_alias}`; the dial plan
   re-renders (also every 60 s).
4. Agents send the caller to the survey by blind transfer to **`calleva`** (or to `8252`). The alias renders above the
   IVR numbers and goes to the survey's first rendered IVR number without a start node (so `zc_ivr_number` is set),
   else straight to the flow, else "not available" when the flow is not published.

## 3. What is stored (`csat_responses`, one row per call and flow)

| column | meaning |
|---|---|
| `flow_id`, `flow_version` | the survey flow and the published version that ran (no FK: answers outlive the flow) |
| `campaign_slug` | from the survey settings at the time, e.g. `post-call-csat` |
| `call_id` | FreeSWITCH call uuid (= `cdrs.call_uuid` of that leg) |
| `ivr_number`, `transfer_alias` | how the caller got there (8252, `calleva`), if known |
| `caller_number` | the customer: the caller of an inbound call; on a leg the phone system placed (an agent called out) the called party |
| `transferring_extension` | the agent, first that fits: `zc_csat_xfer_ext` channel variable, the SIP `Referred-By` user of a blind transfer, the last extension the call was bridged to, the extension that placed the call; must be an extension of the company and not the caller; else empty |
| `status` | `in_progress` while running (written after every answer), then `completed` or `abandoned` |
| `end_reason` | `finished` (completed); `caller_hangup`; `no_input` / `invalid` (the flow ended with a question used up); `transferred` (the flow sent the call elsewhere); `error`; `lost` (left open by a restart, closed after 30 minutes by `csat_close_stale()`) |
| `answers` | `[{tag, value}]` in answer order, value = the keys pressed as a string (`"4"`, `"1"`), a repeated question keeps its last answer |
| `started_at`, `ended_at` | survey start and end |

**Completed** = every question got a valid answer (with `questions: []`: the flow reached its end with no question
used up). Anything else is **abandoned** with the answers given so far. Nodes marked `sensitive` are never recorded.
No digits, caller numbers or answers appear in events or logs.

Write path: pbx-control (role `zen_pbx_provisioner`) calls `csat_survey_for(tenant, flow)` (cached 30 s; last known
settings during a database outage) and `csat_record(tenant, flow, call, doc)` (idempotent; a final row is never
overwritten). A write that fails because the database is unreachable is kept (`CSAT_SPOOL_DIR`, one JSON file per run,
else memory, up to 1000 runs) and written again every 30 s. Set `CSAT_SPOOL_DIR` to a volume to survive a pbx-control
restart (needs a compose change by the build thread).

RLS: the console (`zen_app`) reads and may delete its company's answers, never writes them; pbx-control and the
export worker cannot read the table; `zen_report_reader` reads the non-personal columns.

## 4. Import / export document `zenconnect.csat/v1`

Same document from `GET /api/v1/tenants/{tid}/ivr/surveys/{flow_id}/responses` (`from`, `to` on `started_at`,
`status`, `limit` 1-1000, `cursor` = `next_cursor`), the view `csat_responses_export` (`doc` column, RLS) and the
webhook body. Only finished surveys:

```json
{"schema": "zenconnect.csat/v1",
 "id": "8f0e...", "tenant_id": "…", "campaign_slug": "post-call-csat",
 "flow_id": "…", "flow_version": 1, "ivr_number": "8252", "transfer_alias": "calleva",
 "call_id": "…", "caller_number": "+971500000001", "transferring_extension": "1001",
 "status": "completed", "end_reason": "finished",
 "started_at": "2026-12-09T10:00:00.000Z", "completed_at": "2026-12-09T10:00:21.000Z", "ended_at": "2026-12-09T10:00:21.000Z",
 "answers": [{"tag": "rating", "value": "4"}, {"tag": "solved", "value": "1"}]}
```

`completed_at` is null for an abandoned survey; `ended_at` is always set. Unknown values are `null`. Times are UTC.
Interpretation for the 8252 flow: `rating` 1-5 (5 = very satisfied), `solved` `1` = yes, `2` = no.

Webhook (when switched on): `POST` JSON, `Content-Type: application/json`, `X-ZenConnect-Event: csat.response`,
`Idempotency-Key: <id>`, optional `X-ZenConnect-Signature: sha256=<hex HMAC-SHA256 of the body>` with
`CALL_EXPORT_WEBHOOK_SECRET`. 2xx = delivered; otherwise retried (30 s doubling, at most 1 h, 10 attempts). No
redirects. Switching the survey's webhook off drops what is still queued (`gave_up_at`, "webhook switched off").

## 5. 3CX-compatible CDR over an Active Socket (055)

The appliance connects out to the collector (3CX "Active Socket" mode) and writes one line per call: 27
comma-separated fields in 3CX's order, CRLF (or LF). Per company `cdr_export_settings`: `enabled` (false), `host`,
`port`, `time_zone` (null = the company's call time zone, else UTC), `historyid_prefix` (`""` or `"Call "`, as seen
in some 3CX samples), `line_ending` (`crlf`), `include_internal` (true). A trigger on `cdrs` queues each new call of
an enabled company in `cdr_export_outbox` (never fails the CDR insert); calls made while off are not queued. The
worker (`zen_call_export`) claims due rows with `cdr_export_claim()` (60 s lease; facts read under that company's RLS)
and reports with `cdr_export_done()` (retry 30 s doubling, at most 15 min, 50 attempts); `cdr_export_tidy()` removes
sent rows after 30 days.

| # | field | ZenConnect value |
|---|---|---|
| 1 | historyid | `cdrs.id` (with the optional prefix) |
| 2 | callid | `cdrs.call_uuid` |
| 3 | duration | talk time `HH:MM:SS` (`billsec`); empty when not answered |
| 4-6 | time-start, time-answered, time-end | `YYYY/MM/DD HH:MM:SS` in the export time zone; answered empty when not answered |
| 7 | reason-terminated | answered: `TerminatedBySrc`; not answered: `TerminatedBySrc` when the caller gave up (cancel, no SIP code), else `Failed` |
| 8, 9 | from-no, to-no | `Ext.<n>` for extensions, else the number (outbound: the dialled E.164) |
| 10, 11 | from-dn, to-dn | extension / queue / IVR / group number; outside parties: the trunk name |
| 12 | dial-no | `dialed_e164`, else the destination number |
| 13 | reason-changed | `ReplacedDst` when someone other than the dialled destination took the call (e.g. a queue agent) |
| 14, 15 | final-number, final-dn | the ACD agent who answered (`Ext.<n>`, `<n>`), else the destination when answered |
| 16 | bill-code | `cdrs.billing_code` (049 feature codes branch) when present |
| 17-19 | bill-rate, bill-cost, bill-name | `call_charges` (032): per-minute rate (4 decimals), cost (2 decimals), rate description or table name |
| 20 | chain | `Chain: <from>;<to>;[<final>;]` |
| 21-23 | from-type, to-type, final-type | `Extension`, `Line` (outside), `Queue`, `IVR`, `RingGroup`, `VoiceMail`, `Conference`, `Parking`, `Unknown` |
| 24-26 | from/to/final-dispname | extension display name, queue display name, IVR number name, group name |
| 27 | missed-queue-calls | agents offered the queue call who did not take it (`rpt_offers` result `failed`, not `answered_elsewhere`), `Ext.a;Ext.b` |

Commas, line breaks and control characters inside a value become spaces, so a line always has 27 fields.

Known gaps (synthetic tests only; check against a real 3CX sample before a cutover): `reason-terminated` cannot tell
which side hung up an answered call (cdrs has no hangup side); the exact 3CX type names beyond `Extension`/`Line`, and
3CX's DN numbers for trunks (ZenConnect writes the trunk name), are best effort; `callid` is a uuid, not 3CX's
`<hex>_<n>`; one ZenConnect CDR row is one A-leg, so a transferred call is one line with the final party, not 3CX's
one line per segment; whether a collector expects one connection per line or a kept-open connection (we keep it open
and reconnect when the collector closes it).

## 6. Test evidence (2026-12-09, local Postgres 16 on 127.0.0.1, synthetic data)

- `tests/csat_cdr_db_test.sh`: 50/50 PASS on a fresh database with every migration up to 055; also 50/50 with the
  ACD (046) and feature-code (048, 049) review branches merged in, where `cdrs.billing_code` reaches the bill-code field.
- pbx-control: 53 tests OK (20 CSAT call tests + `RealDatabase` through `csat.Store` as `zen_pbx_provisioner`).
- pbx-provisioner: 30 tests OK (7 alias tests). ivr-studio: 141 tests OK (12 survey tests, PostgreSQL store included).
- call-export: 17 tests OK (golden lines, hostile values, loopback TCP collector and HTTP webhook, 2 end-to-end tests
  on Postgres as `zen_call_export`).

## 7. Not verified / follow-ups

- No live call has run any of this (Husnain: no calls, no VM, no 3CX). FreeSWITCH variable names for the transferring
  agent (`sip_h_Referred-By` after a REFER) and the customer number on an agent-placed leg (`sip_to_user`) are from
  FreeSWITCH behaviour, not observed here; the last-bridged-extension fallback covers inbound ACD calls.
- The context a REFER transfer runs in must be the company's context for `calleva` to match (true for calls inside
  the tenant context; check carrier calls on the VM).
- Console screens for surveys and CDR export settings are not built (API / SQL only).
- `CSAT_SPOOL_DIR` volume and a call-export service in compose: build thread, only when wanted.
- Migration ids: 054 and 055 (coordinator). Other open review branches: 044 IVR numbers (base), 046/047/052/053 ACD,
  048/049 feature codes (`cdrs.billing_code`, read if present), 050/051 carrier interface, 056/057 feature-codes
  follow-up. None of them alter what 054/055 read.
