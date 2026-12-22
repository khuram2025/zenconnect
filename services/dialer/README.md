# dialer

ZenConnect's outbound dialer: campaigns, contact lists, preview,
progressive, power and predictive dialing, do-not-call lists, calling-hour
windows, retries, callbacks and dispositions. Compliance limits come from
**country packs** (JSON), so nothing is hard-coded to one country. The
dialer decides **who to call and when**; `pbx-control` places the calls and
the ACD connects answered calls to agents. The contract is
[ADR 0012](../../docs/adr/0012-outbound-dialer.md); the dial command is in
[ADR 0004 section 4](../../docs/adr/0004-pbx-events.md).

Go 1.26, one static binary. Dev port 8105 (ADR 0003).

## What it does

| Area | What is built |
|------|---------------|
| Campaigns | Draft, running, paused, completed, archived. Mode, ACD queue, caller ID, default country, ring time, abandon prompt, AMD, pacing knobs, retry rules per outcome, dispositions, extra DNC lists, preview time. Starting runs hard checks (422) and warnings that need `acknowledge_warnings` (409). |
| Lists | JSON or CSV import, up to 50,000 rows per request. Numbers normalised to E.164; duplicates in a campaign skipped; bad rows reported by row number. Extra CSV columns go to `fields` for the agent's screen. |
| Modes | **Preview**: the agent gets a card, then dials (agent first, `call.cmd.originate`). **Progressive**: one dial per free agent. **Power**: a fixed number of lines per agent. **Predictive**: dials ahead from the measured answer rate and agent free times, steered to 75% of the abandon limit, with a hard guard that falls back to progressive when the window has no room left for an abandon. |
| Lines for normal calls | On a trunk with a call limit (`max_channels`, `max_outbound`) campaigns use only what other calls leave over, minus a reserve of 20% of the lines, at least one (`DIALER_TRUNK_RESERVE_PCT`, 0 = none). Calls in use come from pbx-control's `pbx.trunk.usage` (every 10 s), corrected with the dialer's own calls in between. Without a report for 35 s nothing new is dialled; calls in progress stay. Running campaigns share the free lines in turn. A preview call that would use the reserve is refused with 409 `lines_busy` and the agent keeps the card. pbx-control's `capacity` answer means wait 10 s and try again: it does not count as an attempt. A trunk with one line is never used by campaigns unless the reserve is 0. |
| Compliance | Checked before every dial: DNC lists, consent, calling hours in every zone the number may be in (or the record's own zone), holidays, daily and weekly caps, minimum gap, cool-down after an abandon or machine, mode allowed, caller ID, AMD allowed, abandon message present. Campaign `restrictions` can only tighten a pack. `GET .../check?phone=` explains a decision. |
| Country packs | Built in: `*` (conservative default), `US` (TCPA and FCC), `GB` (Ofcom and PECR). All are **drafts** until a person who knows the law reviews them. Tenants can override a country with their own pack (`PUT /packs/{country}`). |
| Abandon rule | A live answer that does not reach an agent within `abandon_connect_seconds` (2 s in GB) is an abandon. The clock starts at the answer, or, for packs with `abandon_clock_start: greeting_end` (US) and AMD on, when AMD hears the end of the greeting. The ACD's `max_wait_seconds` enforces it, then plays the abandon prompt and hangs up. Rate is kept per campaign over the pack's window (24 h or 30 days). |
| Outcomes and retries | connected, abandoned, caller_hung_up, no_answer, busy, machine, invalid_number, failed, no_route, lost. Each outcome has a retry rule (after N minutes, at most M times); retries are always moved into the next allowed calling window. |
| Dispositions | Per campaign (defaults: success, not_interested, callback, do_not_call, wrong_number, no_answer, busy, answering_machine). Final, success, callback (with time, optionally to the same agent), DNC (adds to the internal list), or retry as an outcome. |
| Callbacks | Scheduled campaign callbacks are the dialer's: the record is due at `callback_at` and the dial asks the ACD for the same agent (`preferred_extension`). The ACD owns callback-in-queue for inbound callers. |
| Events | `zc.<tid>.dialer.attempt.completed`, `dialer.attempt.dispositioned` and `dialer.campaign.state_changed` (stream `ZC_DIALER`), and `dialer.campaign.stats_updated` on core NATS every 2 s per loaded campaign. No phone numbers in events. |
| Data | Migration `deploy/compose/migrations/012_dialer.sql`: six `dialer_*` tables, all with `tenant_id` and FORCE row-level security. `zen_report_reader` gets read access without `phone_e164`. |
| Restart | Records caught mid-dial go back to the list; open attempts are closed as `lost` when no events arrive; abandon counts are rebuilt from the database. |
| AI agent campaigns | Mode `ai_agent` (migration 090, ADR 0012 section 10): every live answer goes to a named AI agent (`ai_agent_id`) through pbx-control's `on_answer` type `ai_agent`, with the campaign brief, the record's fields and the pack's disclosure rule. The optional queue takes calls the AI cannot. One line per free AI session (`ai.max_concurrent`). The AI's outcome, flow outcome, summary and whether it said it is automated are stored on the attempt. |
| Best time to call | `best_time.enabled` (migration 091, ADR 0012 section 11): each number's answers per UTC hour are kept in `dialer_contact_hours`. A record is held for its best-ranked hour (smoothed answer rate) when that hour comes within `max_delay_hours` and inside calling hours. Numbers without history and a holdout share keep the default order. `GET .../best_time` reports connect rates per group. |
| Results to CRM | `results_to_crm` (ADR 0012 section 12): every completed attempt goes through the AI gateway's binding check and integrations' `log_call_outcome` action, once per attempt (attempt id = tool-call id). Needs `DIALER_SIGNING_KEY_FILE`, `AI_GATEWAY_URL` and `INTEGRATIONS_URL`; `deploy/compose/service-keys.sh` makes the key. |
| Campaigns page | `GET .../campaigns/overview?tz=`: today's tiles and, per campaign, figures, funnel, calls per hour, calling window, lines and source, for web-admin's Campaigns page. |

## Pacing results (simulator)

`go run ./cmd/dialersim` runs the real engine against a simulated network,
`pbx-control` and ACD: 50 agents, 6 hours, 30% of dials answered by a
person, 3 minute talk time, 3% abandon limit.

| Mode | Connects per agent hour | Agent busy | Abandon rate |
|------|-------------------------|------------|--------------|
| progressive | 17.9 | 74.8% | 0% |
| power (2 lines) | 20.3 | 83.5% | 0.15% |
| predictive | 21.0 | 85.4% | 2.36% (highest 2.60%) |

With a 15% answer rate and AMD on, progressive gives 12.5 connects per agent
hour and predictive 18.4, at 2.43% abandons. The tests check, over three
seeds, that predictive never goes over the limit and beats progressive by
at least 10%.

These numbers come from a model, not from real calls. Real answer rates,
ring times and AMD accuracy will differ; the pacer measures them as it
runs, but its behaviour on real trunks has not been seen yet.

## Run it

```sh
cp .env.example .env                    # then set DATABASE_URL, NATS_*
go run ./cmd/devtoken -init dev-keys    # local keys if web-admin is not running
set -a; . ./.env; set +a
AUTH_JWKS_FILE=dev-keys/jwks.json go run ./cmd/dialer

TOKEN=$(go run ./cmd/devtoken -keys dev-keys -tid <tenant-uuid> -sub admin -roles tenant_admin)
T=localhost:8105/api/v1/tenants/<tenant-uuid>; H="Authorization: Bearer $TOKEN"
curl -sH "$H" $T/campaigns -d '{"name":"renewals","mode":"predictive","queue_id":"<acd-queue-uuid>",
  "queue_number":"8001","caller_id_number":"+442071234567","default_country":"GB","abandon_prompt":"abandon_gb"}'
curl -sH "$H" -H 'Content-Type: text/csv' "$T/campaigns/<id>/lists?name=march" --data-binary @contacts.csv
curl -sH "$H" $T/campaigns/<id>/start -d '{"acknowledge_warnings":true}'
curl -sH "$H" $T/campaigns/<id>/stats
```

Without `NATS_URL` the dialer logs events and places no calls (every dial
is refused as `capacity`). The compose stack runs the dialer (service `dialer`,
127.0.0.1:8105, 64 MB limit, about 4 MiB in use idle) with this block:

```yaml
dialer:
  build: ../../services/dialer
  environment:
    DATABASE_URL: postgres://${APP_DB_USER}:${APP_DB_PASSWORD}@postgres:5432/${POSTGRES_DB}
    NATS_URL: nats://nats:4222
    NATS_APP_USER: ${NATS_APP_USER}
    NATS_APP_PASSWORD: ${NATS_APP_PASSWORD}
    AUTH_JWKS_URL: http://web-admin:8090/api/v1/auth/jwks.json
    DIALER_TRUNK_RESERVE_PCT: ${DIALER_TRUNK_RESERVE_PCT:-20}
  ports: ["127.0.0.1:8105:8105"]
  mem_limit: 64m
  depends_on: [postgres, nats]
```

## Lab numbers (test stacks only)

`pbx-control` can send numbers that start with `LAB_TRUNK_PREFIX` (default
`+99900`) to a test SIP endpoint instead of a carrier. Set
`DIALER_LAB_PREFIX=+99900` on the dialer to call them through campaigns.
Those numbers then belong to the pseudo-country `ZZ`, in UTC, with a
permissive built-in pack: calls at any hour, no attempt caps, every mode
allowed. DNC lists and the abandon limit still apply. The prefix must start
with `+999`, which no country uses, so a real number can never match. The
dialer logs a warning at start while it is on. Leave it empty on a real
install.

## Tests

```sh
bash ci.sh     # gofmt, vet, a throwaway PostgreSQL 16, all tests with -race, then the simulations
```

| Package | What it covers |
|---------|----------------|
| `phone` | E.164 parsing, country and zone lookup (NANP area codes) |
| `compliance` | Every refusal reason, pack merge only tightening, calling hours across zones and DST, next allowed time |
| `pacing` | Answer-rate estimate, controller, abandon guard, sliding window |
| `campaign` | Engine with an in-memory store: outcomes, the 2 s abandon rule, retries, dispositions, callbacks, preview, late events |
| `sim` | Hours of simulated calls: predictive under 3% and 1% limits, power, AMD, no calls outside hours or to DNC numbers |
| `store` | PostgreSQL: RLS isolation between tenants, import dedupe, claim order, packs, DNC, a simulated hour with a restart |
| `itest` | End to end: real PostgreSQL, embedded NATS, a fake `pbx-control` and ACD, the REST API and JWTs |

## Not verified

- **Nothing has dialled a real number.** There are no SIP trunks yet.
  `pbx-control` implements `call.cmd.dial`, tested end to end over a lab
  loopback trunk (`+99900...` to a SIPp callee, `tests/phase1d_test.sh`):
  answer, busy, no answer, capacity, queue entry and the abandon prompt. Real
  carriers, ring times and answer rates have not been seen.
- **AMD.** The media gateway's own energy/silence detector (no speech
  recognition). It separates the lab's synthetic "hello" from a long greeting,
  but real accuracy is unknown and `unknown` will be common; the dialer treats
  it as a person.
- **The packs are drafts**, written from public sources and not reviewed by
  a lawyer. National DNC registries (US National DNC, UK TPS) are not
  downloaded; tenants must load them as DNC lists (`dnc_lists`).
- The 2 s connect limit depends on the ACD's timer (fires up to 250 ms late)
  and on agents auto-answering campaign calls.
- Reporting and the admin web app's campaign screens are separate work.
