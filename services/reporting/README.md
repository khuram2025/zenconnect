# services/reporting

Historical reporting and analytics for ZenConnect (ADR 0013): contact center
reports, a report builder, dashboards, CSV and Excel exports, scheduled
e-mails, and plain-language questions answered through `services/ai-gateway`.
Live wallboard figures stay with the ACD; this service is the history.

- Go, PostgreSQL only (migration `deploy/compose/migrations/013_reporting.sql`), NATS JetStream for input.
- REST API on port 8104, JWT audience `reporting`: [openapi.yaml](openapi.yaml).
- No SQL is ever written by a user or a model. Every report is a query spec
  (metrics, dimensions, filters, period) checked against a fixed catalog and
  compiled by this service into parameterised SQL, run read-only as
  `zen_report_reader` inside the caller's tenant (RLS).

## What it reports

| Area | Standard reports | Source |
|------|------------------|--------|
| Queues | queue performance, 15-minute intervals, service level trend, abandonment (with wait bands), arrival pattern | ACD events `queue.contact.*` |
| Agents | agent performance (handled, AHT, occupancy, utilization, missed offers), away reasons | ACD events `agent.state_changed`, offers |
| Calls | calls summary, call detail (one row per call, paged) | `cdrs` + `call.*` events |
| Contacts | contact detail (one row per queue visit, paged) | ACD events |
| AI agents | containment, handoff reasons | voice agent `voice.ended` |
| Quality | scores by agent, pass rate, auto-fails, sentiment | conv-intel `insight.evaluation_completed` |

Prebuilt dashboards: `contact_center`, `agents`, `ai_agents`, `quality`. People
can also save their own reports and dashboards (private or tenant-wide).

A call is **answered** when a person took it (an extension or agent, or the
other party of a call placed) or an AI agent did: `rpt_call_outcome()`
(migration 148), which the console uses too, so the totals agree. The phone
system also "answers" to play a menu, a message, queue music or voicemail;
`cdrs.answer_stamp` alone does not count. A caller who only reached the menu or
a recorded message is `calls_menu_only`: neither answered nor missed, and left
out of both answer rates (answered / (calls - menu only)).

Days and hours are in the company's zone, `rpt_company_zone()`: the reports
setting when one was chosen (the default `UTC` counts as not chosen), else the
zone of the business hours, else UTC. The console passes the viewer's zone when
the company has none.

Definitions follow the ACD: service level = answered within SLA / (answered +
abandoned - short abandoned) x 100; AHT = talk + after-call work; occupancy =
(on call + wrap-up) / (available + reserved + on call + wrap-up).

## How data gets in

Durable consumers on the producers' streams, created by this service but never
the streams themselves (a missing stream shows as `waiting_for_stream` in
`GET /api/v1/reporting/ingest` and is retried):

| Stream | Consumer | Subjects |
|--------|----------|----------|
| `ZC_QUEUE` | `reporting-queue` | `zc.*.queue.contact.>` |
| `ZC_AGENT` | `reporting-agent` | `zc.*.agent.state_changed` |
| `ZC_CALL` | `reporting-call` | `zc.*.call.started`, `.answered`, `.ended` |
| `ZC_VOICE` | `reporting-voice` | `zc.*.voice.ended` |
| `ZC_INSIGHT` | `reporting-insight` | `zc.*.insight.evaluation_completed` |

On first start a consumer replays everything its stream still holds, so a new
install backfills the retention window (30 days for queue events). Applying an
event twice changes nothing.

Conversations (ADR 0022, migration 068): every call, queue and AI event also
rebuilds its call's row in `rpt_conversations` (with its AI, queue and agent
segments) through `rpt_conversation_refresh()`. Internal calls are not
conversations. A builder loop backfills calls that have no conversation yet
(older calls, demo data) once a minute and closes conversations whose call never
ended after 24 hours; `REPORTING_CONVERSATIONS=off` stops it and
`REPORTING_CONVERSATION_BATCH` (default 2000) sets calls per tenant per round.
The report catalog's `conversations` source gives handled by / resolved by /
outcome and the AI resolution rate.

Satisfaction surveys (build plan P1-03, migration 078): the `surveys` source reads
the `rpt_surveys` view, which joins the scores channels keeps (after chats,
WhatsApp and other messaging, and after calls an AI agent resolved) with the
post-call IVR survey scores on `rpt_conversations`. Metrics: surveys sent and
answered, response rate (asked surveys only), average 1-5, satisfied % (4 or 5)
and declined; by channel, agent, AI agent, queue, language, handled by and score.
The `conversations` source's CSAT takes the AI agent's answer for a call when
there is one, else the IVR score.

## Plain-language questions

`POST /api/v1/tenants/{tid}/reporting/analytics/ask` with `{"question": "..."}`:

1. The service sends the question, a description of the catalog and the
   tenant's queue and agent names to the AI gateway (route `analytics`) with
   one tool, `report_query`. Nothing goes to a provider directly.
2. The gateway checks the tool arguments against the tenant policy's schema
   (`services/ai-gateway/config/policy.dev.json`; a test keeps it equal to the
   catalog). This service validates them again, compiles and runs them.
3. The answer carries the query it ran, an explanation in words, the result
   (chart-ready), a written summary built from the data, and a link to the
   matching contact detail. With `ANALYTICS_NARRATE=true` the model also writes
   the summary, which is kept only if every number in it is in the data.

The gateway's chat endpoint does not take supervisor tokens, so web-admin must
forward a service token in `X-AI-Gateway-Token` (sub `service:reporting`, aud
`ai-gateway`, the tenant's `tid`, 60 s). Without one, reporting signs its own
60 s token with `AI_GATEWAY_SIGNING_KEY` (ADR 0025).

## Run it

```sh
cp .env.example .env            # fill in DATABASE_URL, NATS, SMTP, AI gateway
bash ../../deploy/compose/migrate.sh   # applies 013_reporting.sql
set -a; . ./.env; set +a
go run ./cmd/reporting

# Dev tokens without web-admin:
go run ./cmd/devtoken -init dev-keys          # then AUTH_JWKS_FILE=dev-keys/jwks.json
TOKEN=$(go run ./cmd/devtoken -tid <tid> -sub user-1 -roles supervisor)
curl -H "Authorization: Bearer $TOKEN" "localhost:8104/api/v1/tenants/<tid>/reporting/standard/queue_performance?preset=last_week"

# Made-up activity for a demo tenant (needs its ACD queues and agents):
go run ./cmd/seed -tenant <tid> -days 30
```

## Tests

`bash ci.sh` runs gofmt, vet and `go test -race`. It starts a throw-away
PostgreSQL when server binaries are installed (CI has them) and builds a
database per test from `001_schema.sql` plus every migration. The NATS test
starts an embedded JetStream server.

- Reports equal counts computed directly from a deterministic simulation
  (queue legs, SLA, ASA, talk, AHT, agent states to the second, AI, QA),
  whether events are applied directly or delivered through JetStream, and
  redelivery does not double count.
- Tenant isolation: the same report for another tenant sees nothing; the report
  role cannot read `web_users`, SIP credentials or caller numbers, or write.
- Every metric compiles with every dimension of its source (711 pairs), and
  values never appear in SQL text.
- Plain-language flow with a scripted stand-in model: answers match the report
  builder and the raw events, invalid arguments get one repair turn, smuggled
  fields (`tenant_id`, `sql`) and policy denials are refused, off-topic
  questions get a clarifying answer, and invented numbers in a model summary
  are replaced.
- HTTP: roles and tenant checks, standard reports, CSV/XLSX, cursor paging,
  saved reports and dashboards with ownership, schedules (recipient rules,
  next run in the tenant's zone, run now, e-mail, download), exports, settings.

## Not verified yet

- **Real-model accuracy.** No provider key exists yet, so every analytics test
  uses a stand-in model. Measure it with `go run ./cmd/nleval -tenant <tid>`
  (27 questions in `evals/questions.json`, including ones that must be declined)
  once the gateway has a key.
- **E-mail through a real SMTP relay.** The SMTP client is written against the
  standard library and tested only with a fake mailer.
- **The Docker image** was not built locally (CI builds it).
- **Producers' live events.** Field names follow what the ACD, voice agent,
  conv-intel and dialer threads agreed; the voice and QA producers are in open
  PRs, so their events have only been checked against their written contracts.
- **Volume.** Tested with weeks of simulated traffic, not a year of a large
  tenant. Monthly partitioning or rollups may be needed later (ADR 0013).
- Dialer reports (campaign results, abandon rate per regulator window) are not
  in the catalog yet; the report role already has the grants.
