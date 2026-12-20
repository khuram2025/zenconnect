# ADR 0027: Tamper-evident audit log and the nightly audit check

- Status: Accepted (build plan task P3-05)
- Date: 2026-12-16
- Owner: `services/web-admin` (API, sealing job, migration `074_audit_chain.sql`); writers: every
  service that appends to `audit_log` (web-admin, integrations, pbx functions)
- Builds on: migration 003 (`audit_log`), ADR 0023 (actions, section 7 run log, migration 072)

## Context

The build plan's audit task (P3-05) asks for every action by AI or people to be recorded (who, for
which customer, which system and record, the policy decision, the approval and the result),
searchable, exportable and tamper-evident, with a nightly check that finds an audit row for every
authorised tool run and detects a changed row.

`audit_log` (003) is already append-only for the application role (`zen_app` has SELECT and INSERT
only), and integrations writes one row per AI action with the run id, connector, record, policy
effect and approvals (ADR 0023). What was missing: proof that nobody with database rights changed or
removed rows, the coverage check, and search and export.

## Decision

### 1. One hash chain per company, sealed by a job, not a trigger

Each row gets a position `seal_seq`, `prev_hash` and `row_hash = sha256(prev_hash || canon(row))`.
`canon` is the JSON array `[id, tenant_id, actor_user_id, action, target, detail, at in µs since
1970]` (`audit_row_canon`), so fields cannot run into each other and the session time zone does not
matter. Every company has its own chain; platform rows (`tenant_id` NULL) form one more. Deleting a
company removes its chain with it.

`audit_seal()` (SECURITY DEFINER, owner `zen_definer`, one sealer at a time by advisory lock) seals
unsealed rows in id order. web-admin calls it every minute. Sealing after commit means writers never
wait for a chain lock, and a row whose transaction commits late is simply sealed on the next pass.
`audit_chain_heads` keeps each chain's last position and hash.

Only the sealing function can write the three chain columns (`GRANT UPDATE (seal_seq, prev_hash,
row_hash)` to `zen_definer`); the application still cannot update or delete audit rows.

### 2. What the check finds

`audit_verify_chain(tenant)` walks a chain from position 1 and reports the first break:

| What happened | Found as |
|---|---|
| A row's content changed | "this entry was changed after it was written" at that row |
| A row removed from the middle | "entry N is missing before this one" |
| The newest rows removed | "the newest N entries are missing" (the head says more were sealed) |
| A hash or link rewritten | "the link to the previous entry was changed" or a changed head |

`audit_action_coverage` lists finished AI action runs (`integration_action_runs`, statuses succeeded,
failed or undone, the 8-day retention window less the last 5 minutes) that have no `ai.action.*`
row naming their `run_id`.

`audit_run_check(tenant, kind)` seals, verifies, checks coverage, stores the result in
`audit_checks` (tenant table, readable by that company) and writes `audit.check.passed` or
`audit.check.failed` into the audit log itself.

### 3. When it runs

- Nightly: `audit_nightly_check()` for every company with audit rows or action runs, then the
  platform chain, at `AUDIT_CHECK_HOUR` (appliance local time, default 2). web-admin publishes
  `zc.<tid>.audit.check.passed|failed` (data: the check row, including the head hash) and logs every
  result with the head hash.
- On request: company administrators press "Check now" on the Audit log page
  (`POST /tenants/{tid}/audit/integrity/check`, 10 a minute per company), which runs the same check
  for their company only (`audit_check_now()` uses `app.tenant_id`).

### 4. Search and export

`GET /tenants/{tid}/audit` takes `q`, `category`, `actor`, `from`, `to`; `format=csv` exports up to
50,000 matching rows with each row's chain position and hash, and is itself audited
(`audit.export`). An exported file can be compared with the database later: the hashes must match.

### 5. Receipts: the outside copy (P6 hardening)

`GET /tenants/{tid}/audit/integrity/receipt` (company admins and auditors) returns the chain head as a
small JSON file, `{format: "zenconnect-audit-receipt/1", company_id, company_name, seq, hash, sealed_at,
issued_at}`, to keep outside the appliance (an auditor's mail, a ticket, a SIEM). `POST .../receipt-check`
with that file finds the entry at `seq` and compares its row hash, and runs the chain check:
`matches`, `changed` (the entry or one before it changed and the chain was recomputed), `missing`,
`not_reached` (the chain is shorter than the receipt) or `chain_broken`. Because each hash covers every
earlier row, a matching receipt proves nothing up to that position changed, even after a superuser
recomputed every hash and the head. Issuing and checking are audited (`audit.receipt_issued`,
`audit.receipt_checked`). Console: Audit log, chain card, "Receipt" and "Check a receipt". Tested by
`server/test/audit-chain.test.ts` (rewrite from scratch passes the chain check but not the receipt) and
`tests/phase6n_test.sh` on a running stack.

## Limits

- A database superuser can rewrite a whole chain and its head consistently. Receipts (section 5), and the
  published and logged head hashes, are the outside copy that exposes this. Someone has to keep them
  outside: a receipt a month in the auditor's mail is enough; automatic shipping to a SIEM is the
  operator's setup.
- Rows written in the last minute are not sealed yet; the check counts them as `unsealed`.
- Arguments and results of AI actions are never in the audit log (ADR 0023): they can hold customer
  data. "Before and after" values are recorded where the run log keeps them for undo (072), and the
  audit row names the run.
- The full walk is linear in the size of the log. A company with tens of millions of rows will need
  checkpoints (verify from the last verified position); not needed at appliance sizes today.
