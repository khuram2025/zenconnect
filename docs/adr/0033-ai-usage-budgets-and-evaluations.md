# ADR 0033: AI usage, daily budgets and agent evaluations

- Status: Accepted (build plan tasks P2-19, P2-18, P2-02)
- Date: 2026-12-16
- Owner: `services/ai-gateway` (usage, budgets), `services/web-admin` (evaluations, agent builder);
  migration `095_ai_usage_budgets_evals.sql`
- Builds on: ADR 0003 (service contracts), ADR 0016 (AI provider settings), ADR 0024 (AI off switches),
  ADR 0025 (service identity), ADR 0026 (AI agent registry)
- Number: 0033 was picked to stay clear of the other parallel packages (0028-0032). Rename on merge
  if another ADR takes it first.

## Context

The gateway counted usage in memory only: a restart lost the month, there was no split per AI agent or
feature, and the only limit was one monthly cap per company. The deck promises a cost view per agent
and "a budget stop sends calls to people". AI agents could be published with no check that a change
to instructions, tools or models still does the job, and creating one meant writing JSON.

## Decision

### 1. Usage is stored per day, agent, feature, route, provider and model

`ai_usage_daily` holds additive counters (requests, unpriced requests, input/output tokens, cost in
USD with 8 decimals). The gateway's meter keeps the totals in memory, loads a company's month and day
from the table once per process, and flushes increments every second with `INSERT ... ON CONFLICT DO
UPDATE SET x = x + EXCLUDED.x`. A failed flush keeps the increments and retries; a row the database
rejects (constraint or data error) is dropped and logged so it cannot block the queue. On shutdown the
meter flushes once more. zen_app may not delete usage rows.

- Days are UTC. The agent is `context.agent_id` of the chat request ("" for none). The feature is the
  ADR 0024 feature of the caller and route, or "other".
- A request whose model has no price in the catalog is counted in `unpriced_requests` so an invoice
  check can see it.
- Without `DATABASE_URL` the gateway keeps usage in memory as before and says so (`durable: false`).

### 2. Daily budgets per company, AI agent or feature

`ai_budgets` (scope company | agent | feature, `daily_usd`, action stop | warn, `warn_pct`). Budgets are
cached for 15 seconds. Before a model turn the gateway checks the monthly cap (unchanged), then each
budget that applies (company, the turn's agent, the turn's feature):

- A used-up **stop** budget answers `429 daily_budget_exceeded` with `fallback: {action: human_queue}`
  and no target, so the voice agent hands the call to the agent's own handover queue (the same path
  as provider outages); other callers get the same fallback. `resets_at` is the next UTC midnight.
- A used-up company stop budget also shows every AI feature as off with `off_by: "budget"` on the
  features endpoint, so runtimes that check features at call start skip the AI for new calls.
- Warnings (at `warn_pct`) and stops are written once per budget and day to `ai_budget_hits` and
  published as `zc.<tid>.ai.budget.warning` / `zc.<tid>.ai.budget.stopped`.

### 3. Usage API and console

`GET ai/usage` adds today's spend per agent and feature and the budgets. `GET ai/usage/report` groups
a period by day, agent, feature, model or detail; `format=csv` is the invoice check file.
`GET|PUT ai/budgets` reads and replaces the list (company admins). The console's AI page has a
"Usage and budgets" tab.

### 4. Evaluations gate publishing

`ai_eval_cases` holds scripted caller conversations per agent (language, 1-12 caller turns, expected
outcome: answered, contained or handed over, tools used or not used, phrases said or not said, caller
verified). `ai_eval_runs` holds each run with task success, containment and cost per conversation.

- A run plays every enabled case as a voice agent test call (P2-04: dry-run tools, mock provider in
  tests), two at a time, and reads each call's cost from `ai/usage/conversations?prefix=test:<id>`.
- Task success = cases whose checks all pass. Containment = calls the AI finished without a handover.
- Saving a draft or changing cases queues a "change" run. Publishing a version needs a finished run of
  that version with the current suite (by hash). Its task success is compared with the published
  version on the same suite (a "baseline" run, reused for a day). More than 5 points lower blocks
  publishing (`422 eval_regression`). Without a run publishing queues one (`409 eval_required`). An
  agent with no cases, or a site without the voice agent, publishes as before.
- `AI_EVAL_NIGHTLY_HOUR` (0-23, unset = off) runs every published agent each night and publishes
  `zc.<tid>.ai.eval.report`; `GET ai-evals/report` returns the same report.

### 5. Agent builder

"New AI agent" is a five-step dialog (role and languages, knowledge, tools, guardrails and handover,
test) that writes a registry definition. It creates the draft with starter cases and runs them, then
offers Publish only with a handover queue and an evaluation that did not regress.

## Consequences

- Usage survives restarts. Matching provider invoices within 2% needs real provider keys and a week of
  traffic; the CSV is there for that check.
- A per-agent budget stops the AI at its next model turn; a company stop also stops new AI calls.
- A model change in AI settings does not start a run by itself; the nightly run catches it when on.
- The usability target (three administrators under 15 minutes) needs a test with people; the builder
  shows how long it took.
