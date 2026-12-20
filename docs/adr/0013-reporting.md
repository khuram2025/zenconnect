# ADR 0013: Historical reporting and analytics

- Status: Accepted
- Date: 2026-12-02
- Owner: `services/reporting`

## Context

Supervisors and tenant admins need contact center reports (queue and agent
performance, service level, abandonment, call and contact detail, AI
containment and handoff, quality), dashboards, exports, scheduled e-mails, and
answers to plain-language questions. Live wallboard figures stay with the ACD
(`queue.stats_updated`); this service is the historical side.

Constraints: on-site appliance first, so no heavy new data store; every tenant
table keeps `tenant_id` with FORCE RLS (ADR 0003); a model must never be able
to run SQL, let alone SQL that crosses tenants.

## Decision

### 1. PostgreSQL only, facts built from events

Report facts live in `rpt_*` tables (migration `013_reporting.sql`) in the
existing PostgreSQL, filled by durable JetStream consumers:

| Stream (owner) | Consumer | Events | Table |
|----------------|----------|--------|-------|
| `ZC_QUEUE` (acd) | `reporting-queue` | `queue.contact.*` | `rpt_queue_legs` (one row per queue visit), `rpt_offers` |
| `ZC_AGENT` (acd) | `reporting-agent` | `agent.state_changed` | `rpt_agent_states` (intervals) |
| `ZC_CALL` (pbx-control) | `reporting-call` | `call.started`, `call.answered`, `call.ended` | `rpt_calls` |
| `ZC_VOICE` (voice agent, ADR 0011) | `reporting-voice` | `voice.ended` | `rpt_ai_sessions` |
| `ZC_INSIGHT` (conv-intel, ADR 0010) | `reporting-insight` | `insight.evaluation_completed` | `rpt_qa_evaluations` (latest by `evaluated_at`) |

- Per-queue legs come from events, not `acd_contacts`, because the ACD keeps
  one `acd_contacts` row across internal overflow; reports need one row per
  queue visited.
- The service never creates streams. A missing stream is reported as
  `waiting_for_stream` and retried, so newer producers can arrive later.
- Consumers deliver all retained messages on first start (backfill within each
  stream's retention, 30-90 days), one message in flight per consumer (order),
  and every write is idempotent (unique keys, `ON CONFLICT`). Malformed events
  are terminated; database errors are retried.
- `voice.ended` without `session_id` uses the event id as the session; without
  `call_id` it uses the envelope's `correlationid`. `tools_called` may be a list
  of tool names or a count.
- Call detail reads `cdrs` directly (written by the phone system), joined to
  `rpt_calls` for direction, queue and agent.
- Retention: facts older than `rpt_settings.retention_days` (default 400) are
  purged daily; generated files after 30 days.

### 2. A semantic layer instead of SQL

Every report, dashboard widget, saved report, schedule and plain-language
answer is a **query spec**: metric names, dimension names, filters, a period,
optional compare, sort and limit. The catalog (`internal/semantic`) defines 55
metrics over six sources and 30 dimensions; their SQL is constants in code.
The compiler turns a validated spec into parameterised SQL (values are always
bind parameters). Nothing outside the catalog can be expressed.

Definitions match the ACD: service level = answered within SLA /
(answered + abandoned - short abandoned) x 100; AHT = talk + after-call work;
occupancy = (on call + wrap-up) / (available + reserved + on call + wrap-up).

### 3. Defense in depth for report queries

Each report runs in a `READ ONLY`, `REPEATABLE READ` transaction with
`app.tenant_id` from the URL path (checked against the token), a statement
timeout, and `SET LOCAL ROLE zen_report_reader`: a `NOLOGIN` role with SELECT on
the fact tables and only the non-personal columns of `cdrs`, `rpt_calls`,
`acd_queues`, `acd_agents` (and the dialer's campaigns, lists and attempts, without phone numbers or
disposition notes). It cannot
read `web_users`, SIP credentials or configuration, and cannot write. RLS
still applies under that role.

### 4. Plain-language analytics through the AI gateway only

`POST .../reporting/analytics/ask` sends the question to `services/ai-gateway`
(route `analytics`) with one tool, `report_query`, whose JSON Schema is the
spec schema. The model never sees the database and never writes SQL.

- The gateway checks the arguments against the tenant policy's
  `report_query` schema (kept identical to the catalog by a test) and returns
  canonical arguments; this service validates them again against the catalog,
  compiles them itself and runs them as in section 3, in the asking user's
  tenant. The worst a confused or manipulated model can do is pick the wrong
  report for the same tenant, and every answer shows the query it ran.
- One repair turn is allowed when the arguments are invalid. Off-topic or
  unanswerable questions get a clarifying message, not a query.
- The written answer is built from the data. An optional model-written answer
  (`ANALYTICS_NARRATE=true`) is kept only if every number in it appears in the
  result.
- The gateway's chat endpoint does not accept supervisor tokens, so web-admin
  forwards a service token (`sub: service:reporting`, `aud: ai-gateway`, the
  tenant's `tid`, a 60-second lifetime and an `act: {sub: <user id>}` claim
  for the gateway's audit) in `X-AI-Gateway-Token`, minted only for callers who
  are supervisors or tenant admins of that tenant. Reporting uses it for that
  one request and never stores or logs it. Without it, reporting signs its
  own 60 s token (ADR 0025).
- Every question is recorded in `rpt_questions` (who, what, query, outcome).

### 5. API

REST under `/api/v1/tenants/{tenant_id}/reporting/...` on port 8104
(`services/reporting/openapi.yaml`), JWT audience `reporting`. Supervisors,
tenant admins, platform admins and services read reports; settings are for
tenant admins. Errors are problem+json with `errors: [{field, message}]` on
422. Results are chart-ready (`chart.labels`, `chart.series[{key, label, unit,
values}]`). List reports page with an opaque cursor.

### 6. Exports and schedules

CSV (UTF-8 with BOM, formula-injection guarded) and XLSX (written with the
standard library). Schedules run daily, weekly or monthly at a local time in
an IANA time zone; due schedules are claimed with `FOR UPDATE SKIP LOCKED` so
two instances never run one twice. Files are kept as runs for download and
e-mailed through the customer's SMTP relay (STARTTLS required). Recipients must
be active users of the tenant or in the tenant's allowed recipient domains.
Each finished run publishes `zc.<tid>.report.run_completed`.

### 7. Office hours (migration 110, 2026-12-16)

Calls and conversations have an `office_hours` dimension (open, closed,
holiday, no_schedule) and the calls source has `calls_outside_hours` and
`calls_answered_outside_hours` (inbound calls that started outside office
hours, and those answered by a person or an AI agent). Office hours are one
of the company's shared business-hours schedules (`ivr_schedules`), read with
the IVR's rules (pbx-control `schedule_state`: holidays first, open only within
a holiday's hours, then weekly windows; a bad time zone is UTC). The live
override is ignored: it is not history. The schedule is the report setting
`office_hours_schedule_id`, else the company's only schedule, else the one
named "Business hours" or "Office hours"; without one, outside-hours metrics
count nothing. `rpt_office_hours()` prepares the schedule once per report and
`rpt_office_hours_state()` checks each call (about 2 microseconds).

## Consequences

- One more set of durable consumers on the producers' streams. Producers must
  keep the agreed fields; reporting tolerates new fields.
- History before this service was installed only exists within stream
  retention.
- A large tenant may later need partitioning of `rpt_queue_legs` and
  `rpt_agent_states` by month, or rollup tables; the semantic layer hides that
  from callers.
- Accuracy of plain-language answers depends on the model. The evaluation set
  (`services/reporting/evals/questions.json`, `cmd/nleval`) measures it once a
  provider key exists.
