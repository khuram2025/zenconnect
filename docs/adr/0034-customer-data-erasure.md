# ADR 0034: Erasing one customer's personal data

- Status: Accepted for the build (build plan task P6-06, first increment); the legal defaults in section 3 wait
  for the owner's confirmation
- Date: 2026-12-16
- Owner: `services/web-admin` (API), migration `104_privacy_erasure.sql`; the recordings service deletes files
- Builds on: ADR 0022 (conversation and customer model), ADR 0004 (recordings), ADR 0027 (audit log)

## Context

P6-06 asks that "a deletion request removes a customer from every store within the stated time, proven by a
test". A customer's data is spread over many services' tables: channels (customer record, identities, chats,
messages, attachments, AI sessions, surveys), the phone system (CDRs, billing), queues, reporting (calls,
conversations), conv-intel (transcripts and everything derived from them), the dialer (campaign records,
attempts, best-hour statistics, do-not-call list), the public API (callback requests), the directory,
integrations (connector results, webhook payloads) and recording files.

## Decision

### 1. One database function, scoped to one company

`privacy_erase_customer(phones, emails, customer_ids)` is a `SECURITY DEFINER` function owned by
`zen_definer` (NOBYPASSRLS). Its policies on every table it touches are `tenant_id = app_current_tenant()`, so
it cannot reach another company even if called wrongly, and it refuses to run without `app.tenant_id`.
Everything happens in the caller's transaction: web-admin rolls a dry run back.

Finding the customer: the customer records holding a given number or address, the ones named by id, and every
record merged into them; then every number and address on those records counts too. Numbers match on the last
nine digits after leading zeros, the rule reporting already uses for a customer key (069), so "+1 555 019 4321",
"(555) 019-4321" and "0015550194321" are one number, and extensions or short codes (under seven digits) never
match. Calls are found through CDRs, reporting calls, queue contacts, call surveys, campaign attempts and
reporting conversations; AI-agent sessions on those calls are included.

### 2. Delete what is about the customer, mask what the business must keep

| Store | Action |
|---|---|
| Customer records, identities, merges, chats, messages, attachments, chat AI sessions/drafts | deleted (cascade from the customer) |
| Conversation surveys, call transcripts and all conv-intel rows derived from them | deleted |
| Campaign records and attempts, best-hour statistics, API callback requests, directory contacts, agents' saved favourite numbers | deleted |
| CDRs, reporting calls, billing rows, queue contacts, post-call surveys | kept; the number keeps its country/area digits, the last six become `*`; caller names removed |
| Reporting conversations | kept; customer link and customer key removed (totals stay right) |
| Connector results and undo data of actions for those conversations, or naming the customer | cleared |
| Webhook deliveries naming the customer | payload cleared; not yet sent ones dropped |
| Recordings | deleted by the recordings service (it owns the files); a recording on legal hold is kept and reported |
| Do-not-call list, call block lists | kept (they exist so the customer is not contacted again); counted in `kept` |
| Audit log | kept (append-only, ADR 0027); it never holds the identifiers of an erasure |

Recordings are deleted before the rows are masked, because afterwards they could no longer be found by number.
If a recording cannot be deleted the request is `partial` and its id is listed for a retry from Recordings.

### 3. Defaults the owner must confirm (legal)

These are the build's defaults, chosen so the business keeps what it usually must keep. They are listed as an
owner decision; changing one is a small change to the function.

1. Call and billing records are masked, not deleted (tax and carrier disputes need the call, not the person).
2. The do-not-call list and block lists keep the number.
3. The audit log is never changed.
4. Backups keep erased data until they age out under the backup retention; a restore must be followed by the
   erasures made since the backup (the request log keeps only hashes, so the company keeps its own tickets
   with the identifiers outside the system, or the owner decides on a different rule).
5. Event streams (NATS) that carried the number age out by their own limits: 7 days (channels) to 90 days
   (agent states, dialer). They are not rewritten.
6. Free text written by staff (team chat, notes about other customers) is not searched.

### 4. API and records

`POST /tenants/{tid}/privacy/erase` (tenant admins) with `phones`, `emails`, `customer_ids`, `dry_run`
(default true) and an optional `reference` (the company's ticket). Each call writes a `privacy_requests` row
and an audit entry `privacy.erase` or `privacy.erase_preview` with counts and a `subject_hash`:
`sha256(company id + sorted normalised identifiers)`. The hash lets an auditor see that the same customer was
erased before, without the system keeping who it was. `GET /tenants/{tid}/privacy/requests` lists them.

### 5. Proof

`tests/tools/privacy_seed.sql` spreads a synthetic customer over every store above, in three written forms of
the number, in two companies. `tests/tools/privacy_scan.sql` searches every text, JSON and text-array column
of every table of one company for the number (any separators), the address and the name. web-admin's
`privacy.test.ts` and `tests/phase6c_test.sh` (on a running stack, with the real recordings service) erase the
customer and expect the scan to find only the do-not-call entry, and the other company unchanged.

### 6. Retention per store (migration 108)

Some stores already age data out with their own setting: transcripts and AI results (conv-intel
`retention_days`, default 90), report data (reporting, 400), recordings (recording policy, 365, legal hold wins)
and voicemail (057, 30 days, report-only until purge is turned on; the text of a message, 156, goes with it). Four stores kept everything forever; each
company now sets a period for them in `privacy_retention` (days 30-3660, NULL keeps) and a mode:

| Store | Past the period |
|---|---|
| `messages` | closed conversations (chat, WhatsApp, SMS, e-mail) with their messages deleted; reminders no longer scheduled deleted |
| `call_records` | numbers (7+ digits, not yet masked) in CDRs, billing rows, ended queue contacts and post-call surveys masked as in section 2; caller names removed |
| `campaign_records` | finished campaign numbers (done, blocked, cancelled) and their attempts deleted |
| `callback_requests` | completed or cancelled public API callback requests deleted |

Defaults: no period (keep) and mode `report`, which only counts. Nothing is removed until a company admin sets
a period and chooses `apply` ("Remove" on the Customer data page). The periods are the company's legal choice
(section 3 lists them with the other defaults the owner confirms). Do-not-call and block lists, the audit log
and the request log are never aged out.

`privacy_retention_run(store, days, apply)` runs as `zen_definer` inside `app.tenant_id` only (the section 1
policies). web-admin runs it daily at `PRIVACY_RETENTION_HOUR` (default 3, appliance time) for every company
that set a period, once per store per day (a store run by the schedule in the last 20 hours is skipped, so a
restart or a second web-admin does not run it twice), and by hand from `POST .../privacy/retention/run`
(preview by default). Every run is a `privacy_retention_runs` row (counts only, never identifiers) and an
audit entry. web-admin's `retention.test.ts` and `tests/phase6e_test.sh` age synthetic rows with
`tests/tools/retention_age.sql` and check report, apply, rows that must stay, and the other company.

## Consequences

- New tables that keep customer data must be added to the function and the seed; the scan catches a table
  that was forgotten only if the seed puts data there.
- The function scans a company's call tables by number (no index on a computed number; under RLS an expression
  index on a non-leakproof function would not be used anyway): about 5 s for 225,000 calls (Northwind demo on
  the 4-vCPU build server), so a preview plus an erasure take about 10 s. Fine for a request made by hand.
- Second increment: `docs/data-flow-statement.md` (every outside service, including cloud AI and WhatsApp) and
  `tests/phase6d_test.sh` (no secret in the logs). Third: retention settings per store (section 6).
- A new store that keeps customer data for good also needs a retention rule in `privacy_retention_run()`.
