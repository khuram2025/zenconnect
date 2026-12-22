# ADR 0163: Workforce management: forecast, shifts, adherence, time off and trades

- Status: proposed (review branch), improvement plan Phase 4
- Date: 2026-12-22
- Owner: `services/web-admin` (plan, adherence, requests, screens), `services/reporting` (forecast);
  migrations `163_workforce_schedules.sql` and `164_workforce_requests.sql`
- Builds on: ADR 0005 (ACD), ADR 0013 (reporting), ADR 0035 (roles, supervisors limited to their queues)

## Context

A supervisor needs to plan a week of shifts against the calls to expect, see who is off schedule, and answer time
off and shift swaps without another product. Before this there was one forecast, `forecast/intraday`: the rest of
today per hour for the wallboard. It has no handling time, no staffing and no day after today, and stays as it is.

## Decision

### 1. No new service

The forecast is a read of reporting's facts, so it is one more endpoint there. The plan is company settings and
people, which web-admin already owns with its roles, audit log and supervisor scope. Deploying this means those two
images and two migrations. No events are published: nothing consumes them yet.

### 2. Forecast: the same weekday's last eight weeks, per half hour

`GET /tenants/{tid}/reporting/forecast/workload` gives calls, average handling time (talk plus wrap-up) and agents
needed per queue and half hour, up to 14 days at a time. At least four of the eight weeks must exist, else the queue
says how many are missing instead of guessing. Only voice counts: chats and e-mails are handled several at a time,
which the staffing formula does not cover. Callers who hung up at once are left out.

Each answer carries its own test: the last 28 days forecast again with only what was known a week before, and the
error per day and per half hour. A mean over weekdays was chosen over a fitted model because it can be explained to
a supervisor and needs no tuning; the published error shows where that is not good enough.

A planner changes a queue's day by a percentage (holiday, campaign) with a reason. Holidays are not learned.

### 3. Agents needed: Erlang C with a ceiling on occupancy

Fewest agents that answer the target share of calls within the queue's own answer goal, while nobody is busy more
than the ceiling; then more for absence. Defaults 80%, 85% and 10%; an administrator changes them. Below a quarter
of a call per half hour no agent is asked for. Erlang C assumes callers never hang up, so it asks for slightly too
many agents, never too few. Agents in several queues are not modelled: with all queues shown, needs are added up and
each person counts once; with one queue shown, its members count in full. The screen says so.

### 4. A working plan and a published copy

Planners edit `wfm_shifts`. Agents, adherence and trades read only `wfm_published_shifts`, and publishing a range of
days copies one to the other under the same ids. A half-made plan is therefore never visible or measured. An
exclusion constraint per agent makes overlapping shifts impossible in both tables. Breaks, lunches, meetings and
training are offsets in minutes inside the shift, so they move with it.

Days are the company's (reports setting, else business hours, else the time zone the browser sends).

### 5. Adherence is computed, not stored

Published shifts are compared with `acd_agent_state_log` when somebody looks. A correction of the plan or the grace
period applies to the past at once, and there is no second copy of agents' behaviour to keep and erase.

- A call and its wrap-up always keep to the schedule: nobody should hang up on a customer because lunch began.
- During a break any kind of away does; during a meeting or training, away for a meeting or just away.
- Being off for no longer than the grace period (5 minutes) is forgiven; a longer stretch counts in full.
- No recorded state means signed out. Away because the phone lost its registration counts as signed out.
- Adherence is time kept over time planned. "Time worked" is time on queue over the time planned for it.

Lunch and prayer count as breaks. Away reasons the code does not know count as plain away, so company-defined reasons work without a change here, but
count as off schedule while the plan says "on queue".

### 6. Time off lies over shifts

An approved request does not delete shifts: the time is not counted as cover and not measured, and taking the
approval back restores the plan. New shifts cannot be put on approved time off. A supervisor enters a sick day
directly, approved at once.

### 7. Trades

An agent gives a shift away, to one colleague or to anyone who shares a queue, or swaps it for a named shift. The
colleague accepts, then a planner approves (an administrator can switch that step off). The shifts change hands in
both tables in one transaction, after checking again that they are still what was agreed, have not started, and
that both people are free. Publishing a changed plan cancels trades that no longer fit.

### 8. Who may do what

| | Agent | Supervisor | Administrator |
|---|---|---|---|
| Own published shifts, adherence, requests, trades | yes | yes, if an agent | yes, if an agent |
| Plan, publish, adherence of others, decide requests | no | their queues' agents when limited to queues, else all | all |
| Approve their own request | no | no | yes |
| Rules | no | read | change |

Every table has FORCE row-level security. Publishing, decisions, trades and rule changes are in the audit log.

## Not covered

- Working-hour law, rest times, overtime and leave balances are not checked.
- Shifts are not generated or optimised; the screen shows where people are short.
- Digital work, several skills at once, and holidays (beyond a manual percentage) are not in the forecast.
- Agents get no notification of a published week or an answered request; they see it on My schedule.
- Schedules are not exported to or imported from payroll or calendars.

## Consequences

- Adherence for a month of a large team reads that month's state log on each request. If this becomes slow, store
  the result per finished shift.
- The console's My schedule page is not in the phone apps.
