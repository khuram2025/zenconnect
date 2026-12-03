# ADR 0012: Outbound dialer and campaigns

- Status: Accepted
- Date: 2026-12-02
- Owner: `services/dialer`
- Builds on: ADR 0003 (subjects, envelope, REST, auth, data), ADR 0004 (the
  `call.cmd.dial` and `call.cmd.originate` commands, call facts), ADR 0005
  (enqueue, `queue.contact.*` events, `queue.cmd.stats`, auto-answer queues).

## Context

Plan task 5.4 asks for preview, progressive and predictive dialing with
answering-machine detection (AMD), do-not-call (DNC), time-zone and consent
rules, and an abandon rate held under the configured legal limit. ZenConnect is
sold worldwide, so these limits must come from configurable country packs,
not from one country's law.

## Decision

### 1. Responsibilities

| Concern | Owner |
|---------|-------|
| Campaigns, contact lists, records, DNC lists, country packs, pacing, retries, scheduled campaign callbacks, dispositions, attempt history | dialer (`services/dialer`, tables `dialer_*`) |
| Placing calls, AMD, playing the abandon message, bridging | `pbx-control` (`call.cmd.dial`, `call.cmd.originate`, `call.cmd.transfer`) |
| Choosing the agent for a live answer, the 2-second connect-or-abandon timer | ACD (the campaign's queue, `max_wait_seconds`, `on_timeout`) |
| Callback-in-queue for inbound callers | ACD |
| Campaign screens, agent preview card and disposition form | `web-admin`, through this API |
| Campaign reports | `services/reporting`, from `dialer_attempts` and `dialer.attempt.*` events |

The dialer never chooses an agent for a customer-first call: every live answer
is enqueued into the campaign's ACD queue, whose members are the campaign's
agents. Set `auto_answer` on that queue (ADR 0005) so that the agent's phone
answers at once and the 2-second rule is met by design. Two running campaigns
may not share a queue, because both would count the same free agents.

### 2. Modes

| Mode | How many dials | Who hears the callee first |
|------|----------------|----------------------------|
| `preview` | The agent pulls a record (`preview/next`), reads it, then dials or skips. | Agent (agent-first `call.cmd.originate`) |
| `progressive` | One dial per free agent not already covered by a dial in flight or a live answer waiting. | Agent, through the ACD |
| `power` | `lines_per_agent` dials per free agent (1-5). | Agent, through the ACD |
| `predictive` | Enough dials that the expected live answers match the agents expected to be free when those answers arrive. | Agent, through the ACD |

**Predictive pacing.** The pacer estimates the live-answer rate (Beta prior,
last 300 dials) and the time from dial to answer, then counts the agents free
now plus the share of agents on calls and in wrap-up expected to finish within
that time (exponential talk-time model, using the ACD's average talk time).
Dials = (expected free agents x aggressiveness - live answers waiting -
dials in flight x answer rate) / answer rate, never fewer than progressive.
Aggressiveness rises slightly on every connected live answer and drops by 0.05
on every abandon. The two steps are set so that the controller settles at the
target abandon rate (default 75% of the legal limit).

**Abandon guard (power and predictive).** Over the compliance window (24 hours
or 30 days, rolling, per campaign) the pacer keeps an abandon budget:
`budget = guard x (live answers + 1) - (abandons + 1)`, where the guard level
defaults to 90% of the limit.
- With no budget left, the campaign dials progressively until the window has
  room again. Early in a window (fewer than about 37 live answers at 3%) a
  campaign therefore starts progressive.
- Dials beyond the agents free right now are capped so that their expected
  live answers fit in the budget, even if no agent frees up.
- In simulation (section 8) the rate stayed under the limit at every point after
  100 live answers, not only at the end of the window.

**Abandoned call.** An abandoned call is a live answer, from a person or from
AMD "unknown", that did not reach an agent within the pack's
`abandon_connect_seconds`. The pack's `abandon_clock_start` says when that
time starts:
- `answer` (the default and the strictest) counts from the callee's answer, so
  AMD time counts against the limit. The start checks warn when AMD is on.
- `greeting_end` counts from AMD's result when AMD is on, because AMD's
  "human" result marks the end of the greeting. The US rule counts the 2 s
  "of the called person's completed greeting" (47 CFR 64.1200(a)(7)(i)).
  Without AMD it counts from the answer. pbx-control enqueues right after
  AMD, so the ACD's max-wait timer starts at the same moment.

The built-in packs use `greeting_end` for US and lab numbers, and `answer`
for GB and the default until counsel confirms Ofcom's reading.
`wait_to_connect_ms` is measured from the clock start. An abandoned call
covers:
- the ACD's max-wait timer firing (`on_timeout` plays the abandon prompt and
  hangs up);
- the callee hanging up while waiting, after the limit;
- an agent connecting after the limit. Such a call is recorded `connected` with
  `abandoned: true`.

A callee who hangs up before the limit is `caller_hung_up` and is not counted as
an abandon. Calls that AMD classes as machines are not live answers.

### 3. Country packs

A pack holds one country's rules:

- calling hours per weekday, in the callee's local time;
- holidays;
- the abandon limit, its window and the connect seconds;
- whether an abandon message is required;
- minimum and maximum ring time;
- attempts per number per day and per week, and the minimum gap between attempts;
- how long after an abandon or an AMD machine drop only an agent-first
  (preview) call is allowed;
- whether predictive dialing and AMD are allowed;
- whether a caller id is required;
- which modes need recorded consent (`ai_voice` included);
- whether AI disclosure is required;
- whether a national DNC registry must be checked.

**Built-in packs.** Three packs ship with the service, all with status `draft`:
`*` (a strict default), `US` (federal rules) and `GB`. The sources for each are
listed in `services/dialer/internal/compliance/packs/`. **They are not legal
advice.**

**Tenant packs.** A tenant stores its own copy of a pack (`PUT /packs/{country}`)
and can mark it `reviewed` with `reviewed_by`.

**Which pack applies.** For each callee, the dialer uses the tenant's pack for
the callee's country (from the number), then the built-in one, then the
tenant's default pack, then the built-in default. A campaign's `restrictions`
can only tighten its pack:
- hours are intersected;
- limits take the smaller value.

The campaign's pacing limit comes from its `default_country` pack. Call
countries with different limits from separate campaigns.

**Starting a campaign** is refused when its pack requires something the
campaign lacks (caller id, abandon prompt, predictive allowed). It needs
`acknowledge_warnings: true` when the pack is still a draft, when the pack
requires a DNC registry list the campaign does not check, or when AMD is on.
Every attempt row records the pack id and status that applied.

**Lab numbers.** A test stack can set `DIALER_LAB_PREFIX` (it must start
with `+999`, an unassigned calling code) to match `pbx-control`'s
`LAB_TRUNK_PREFIX`. Those numbers map to the pseudo-country `ZZ` (UTC) with
a permissive built-in pack. The pack does not exist unless the variable is
set.

### 4. Per-record checks before every dial

These checks run in this order, at claim time and again when a preview agent
presses Dial:

1. DNC: the `internal` list and the campaign's `dnc_lists`. Entries can expire.
2. Caller id.
3. Mode allowed.
4. Consent.
5. Redial cool-downs after an abandon or a machine.
6. Minimum gap.
7. Weekly cap.
8. Daily cap, counted per local calendar day.
9. Calling hours and holidays.

**Time zone.** The callee's time zone is the record's `timezone`. Without it,
the dialer uses every zone of the number's country, and the call must be inside
the hours in all of them. For example, a US number with no zone can be called
only while every zone from New York to Honolulu is inside the hours.

**When a check fails:**
- a refusal that can pass later reschedules the record to the first allowed
  time;
- a permanent refusal (DNC, no consent, unknown country) blocks the record and
  writes a `blocked` attempt row as the audit trail.

### 5. Commands the dialer sends

`zc.<tid>.call.cmd.dial` (customer first) and `zc.<tid>.call.cmd.originate`
(agent first, preview). Both are defined in ADR 0004 section 4. The dialer
pre-assigns `call_id` for `dial`. Both carry
`origin {connector: "dialer", record_id: <attempt id>}`, which `pbx-control`
echoes in call events.

**`on_answer`** for `dial`:
`{type: "queue", value: <campaign queue number>, priority, max_wait_seconds: <connect seconds>, on_timeout: {type: "play", value: <abandon prompt>} | {type: "hangup"}, preferred_extension?, sticky_seconds?}`.
The preferred extension carries personal callbacks to the same agent.

**When the reply is not ok:**
- `capacity`, `timeout` or no responder: the record goes back without counting
  an attempt;
- `no_route`: retried by the `no_route` rule;
- `invalid_caller_id`: pauses the campaign (`status_reason: invalid_caller_id`).

`zc.<tid>.queue.cmd.stats` (ADR 0005) is requested when a tenant loads, when
a campaign starts, and every 10 s. Between those, `queue.stats_updated` keeps
agent counts current.

### 6. Events the dialer consumes

| Subject | Used for |
|---------|----------|
| `zc.<tid>.call.answered` | answer time (`origin.record_id` links preview calls) |
| `zc.<tid>.call.amd` | `human` / `machine` / `unknown` |
| `zc.<tid>.call.ended` | `hangup_cause` (NO_ANSWER, USER_BUSY, UNALLOCATED_NUMBER...), `billsec` |
| `zc.<tid>.queue.contact.enqueued` / `.answered` / `.abandoned` / `.overflowed` | live answer waiting, agent connected (`extension`), gave up |
| `zc.<tid>.queue.stats_updated` | free, on-call and wrap-up agents per queue, average talk time |

`call.*` and `queue.contact.*` are read with the durable JetStream consumers
`dialer-call-events` and `dialer-queue-events`, falling back to one plain
wildcard subscription each until the streams exist. Events for calls the dialer
did not place are ignored.

### 7. Events the dialer publishes

Domain `dialer`, `source` `service/dialer`, `dataschema` `<type>/v1`.
Stream `ZC_DIALER` captures `zc.*.dialer.attempt.*` and
`zc.*.dialer.campaign.state_changed`. Phone numbers are **not** in these
events (ADR 0003): consumers join on `record_id` / `external_ref` or read the
API.

| Type | `data` |
|------|--------|
| `zc.dialer.attempt.completed` | `attempt_id`, `campaign_id`, `record_id`, `list_id`, `mode`, `call_id`, `attempt_no`, `outcome`, `abandoned`, `amd_result`, `hangup_cause`, `agent_extension`, `dialed_at`, `answered_at`, `connected_at`, `ended_at`, `wait_to_connect_ms`, `talk_seconds`, `block_reason`, `pack_id`, `pack_status` |
| `zc.dialer.attempt.dispositioned` | `attempt_id`, `campaign_id`, `record_id`, `external_ref`, `disposition`, `success`, `final`, `callback_at`, `agent_extension`, `dispositioned_by`, `dispositioned_at` |
| `zc.dialer.campaign.state_changed` | `campaign_id`, `name`, `status`, `previous_status`, `by` (or `reason` when the system paused it) |
| `zc.dialer.campaign.stats_updated` (core NATS, every 2 s while loaded) | `campaign_id`, `status`, `mode`, `effective_mode`, `pacing_note` (`abandon_guard`, `abandon_budget`, `no_agents`), `in_flight`, `waiting_live`, `previews_open`, `agents`, `answer_rate`, `aggressiveness`, `abandon {window, live_answers, abandoned, rate_pct, limit_pct, connect_seconds}`, `today {dials, live, abandoned, <outcome>, blocked_<reason>, disposition_<code>, success}` |

**Outcomes:** `connected`, `abandoned`, `caller_hung_up`, `no_answer`,
`busy`, `machine`, `invalid_number`, `failed`, `no_route`, `lost` (no events
in time), `skipped` (preview skip or timeout, or an agent-side failure),
`blocked`, `preview_ended`.

**Retry rules** are per outcome: `after_minutes` and `max`. There is also a
campaign `max_attempts`. These outcomes finish the record:
- `connected` and `preview_ended`, unless the disposition says otherwise;
- `invalid_number`;
- a final disposition.

### 8. REST (`/api/v1/tenants/{tid}`, audience `dialer`, dev port 8105)

| Method and path | Role |
|-----------------|------|
| `GET/POST /campaigns`, `GET/PATCH/DELETE /campaigns/{id}` | read: supervisor; write: tenant_admin (agents may GET one campaign for its dispositions) |
| `POST /campaigns/{id}/start` / `pause` / `complete`, `/archive` | supervisor (archive: tenant_admin) |
| `GET /campaigns/{id}/stats`, `GET /campaigns/{id}/check?phone=` | supervisor |
| `GET/POST /campaigns/{id}/lists` (JSON or `text/csv`), `GET /campaigns/{id}/records`, `GET .../records/{rid}`, `POST .../records/{rid}/cancel`, `GET /campaigns/{id}/attempts` | read: supervisor; write: tenant_admin |
| `POST /campaigns/{id}/preview/next`, `POST .../preview/{aid}/dial`, `POST .../preview/{aid}/skip` | agent |
| `POST /campaigns/{id}/attempts/{aid}/disposition` | agent (their own attempt when the token has `ext`) |
| `GET /dnc`, `POST /dnc`, `GET /dnc/check`, `DELETE /dnc/{list}/{phone}` | agents may add to `internal` only |
| `GET /packs`, `GET/PUT/DELETE /packs/{country}` (`default` = `*`) | read: supervisor; write: tenant_admin |

**Agent extension.** The agent's extension comes from an optional JWT claim
`ext`. When the claim is present, the dialer refuses preview actions and
dispositions for any other extension. Until `web-admin` adds the claim, the
extension in the request body is trusted.

Schema: `services/dialer/openapi.yaml`.

### 9. Data

Migration `012_dialer.sql` creates:
- `dialer_country_packs`;
- `dialer_campaigns` (settings in jsonb, a unique running queue per tenant);
- `dialer_lists`;
- `dialer_records` (one per number per campaign);
- `dialer_attempts`;
- `dialer_dnc`.

Every table has `tenant_id` with FORCE row-level security.

**Personal data:** `phone_e164` and record `fields`.

**Reporting.** If `zen_report_reader` exists, it gets `SELECT` on campaigns and
lists, and on every attempt column except `phone_e164`.

**Restart.** At start the dialer finds tenants with live campaigns through
`dialer_active_tenants()`, a SECURITY DEFINER function that returns tenant ids
only. It then:
- reloads open attempts;
- rebuilds each compliance window from `dialer_attempts`;
- puts records stuck in `dialing` with no open attempt back to pending.

## Consequences

- The legal limits are data, so a new country is a reviewed pack, not code.
- The 2-second rule depends on the ACD timer (fires within 250 ms of the
  limit) and on campaign agents' phones auto-answering. A phone that ignores
  auto-answer turns into late connects, which count as abandons and slow the
  pacer down.

**Unverified until real trunks exist:**
- the `call.cmd.dial` implementation in `pbx-control`;
- AMD accuracy (expect many `unknown` results; the plan's goal is at least 90%);
- the abandon prompt playback;
- carrier hangup causes;
- caller id rules (STIR/SHAKEN).

Pacing has been proven only against the simulator in `internal/sim`.

**Not built yet:**
- per-state US rules (narrow the pack or the campaign instead);
- automatic national DNC registry downloads (import them into a named list);
- the ACD knowing that an agent is busy on a preview call (agents set
  `away/outbound`);
- AI-agent campaigns;
- WFM-driven pacing;
- multi-instance active/standby.
