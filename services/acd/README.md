# acd

ZenConnect's contact center router (ACD): queues, skills-based routing, agent
states, and the queue and agent events that the wallboard and agent desktop
use. It decides **which agent gets which call, chat, WhatsApp or email**; `pbx-control` moves the call
in FreeSWITCH. The contract with the other services is
[ADR 0005](../../docs/adr/0005-acd-contract.md).

Go 1.26, one static binary (about 18 MB). Dev port 8093 (ADR 0003).

## What it does

| Area | What is built |
|------|---------------|
| Queues | Number 8000-8099 and a `snake_case` name per tenant (IVR flows use the name), default priority, SLA threshold, short-abandon threshold, ring timeout, wrap-up time, max wait, max callers waiting, overflow target (another queue, extension, voicemail, IVR node, play a prompt then hang up, or hangup), overflow when nobody is logged in, enable/disable, channels taken (voice, chat, whatsapp, email; the number is needed only with voice), auto-answer for campaign queues. |
| Skills | Per tenant (`lang_ar`, `billing`...). Agents hold skills at levels 1-5; queues need skills at a minimum level; a call can add required skills (for example `lang_ar` from the IVR). |
| Routing | Priority 0-9, then longest wait. Agent choice: `longest_idle`, `fewest_answered` or `most_skilled`. Bullseye widening (queue skill minimums drop one level per step; a call's own required skills never relax). Sticky agent (preferred extension for N seconds, skipped at once if that agent is not logged in). Greedy pass on every arrival, agent change, timer and config change. |
| Agent states | `logged_out`, `available`, `reserved` (ringing), `on_call`, `wrap_up`, `away` with reasons. Agents ask for `away` or log out during a call and it applies after the call (pending state). Missed calls put the agent `away/no_answer` (configurable) and the caller goes back to the front of the line. |
| Chat, WhatsApp, email | Same queues, skills and agents. Per-agent capacity per channel (default voice 1, chat 3, WhatsApp 3, email 2); an agent stays `available` while it holds conversations under capacity; open chat or WhatsApp blocks voice, email does not; agents without a phone take digital contacts only. Offers go to the `channels` service as `conversation.cmd.offer / cancel_offer / transfer`; consumes `conversation.accepted / offer_declined / ended` (durable consumer `acd-conversation-events` when stream `ZC_CONVERSATION` exists). ADR 0005 section 11. |
| Call control | NATS request/reply with `pbx-control`: `call.cmd.bridge` with an attempt number, `cancel_bridge` when the ACD's own offer timer fires, `transfer` for overflow. Consumes `call.bridged`, `call.bridge_failed`, `call.ended` (JetStream durable consumer `acd-call-events` when stream `ZC_CALL` exists). Late results of an old attempt are ignored. A `ring_all` queue with more than 50 free members rings them 50 at a time (the most one `bridge` takes), each round continuing where the last one stopped. |
| Lost events | At start and every 30 s the ACD asks `pbx-control` which of the calls ringing at or connected to agents still exist (`pbx.cmd.calls_alive`, at most 200 per request). A call missing from two checks in a row is closed as if `call.ended` had come, so its agent is not left `on_call`. No clear answer closes nothing. Calls younger than 15 s, conversations and demo companies are not checked. A call whose end time cannot be told is completed without a talk time. |
| Events | `agent.state_changed`, `queue.contact.enqueued / offered / offer_failed / answered / abandoned / overflowed / completed` (JetStream streams `ZC_AGENT`, `ZC_QUEUE`), and `queue.stats_updated` on core NATS at most once a second per queue (waiting, longest wait, agents by state, today's offered / answered / abandoned / overflowed, service level, average wait and talk). No caller numbers in events (ADR 0003); the authenticated wallboard snapshot has them. |
| REST | CRUD for skills, queues and agents; agent state (`/agents/me/state` for the signed-in agent, `/agents/{id}/state` for supervisors); `GET /wallboard` snapshot; enqueue and end for services. See `openapi.yaml`. |
| Data | Migrations `deploy/compose/migrations/006_acd.sql` and `009_acd_channels.sql`: nine `acd_*` tables, all with `tenant_id` and FORCE row-level security. Agents point at `sip_subscribers (id, tenant_id)` and `web_users (id, tenant_id)` with composite keys, so they cannot cross tenants. Live state is written through (`acd_agent_status`, `acd_contacts`), and agent state history goes to `acd_agent_state_log`. |
| Restart | Waiting callers come back in their place; offers in flight are cancelled and re-offered; connected calls come back with their agent still `on_call`, and those that ended meanwhile are closed (see Lost events); other agents who were `reserved`, `on_call` or in `wrap_up` come back `away/recovering`; today's counters are rebuilt from `acd_contacts`. |

Predictive routing (off by default, ADR 0005 section 14): when several agents are free, a queue can learn from its past
calls who does best with each caller. `internal/predict` is the model, `internal/runtime/predictive.go` trains it,
`internal/engine/predictive.go` uses it and `GET .../queues/{id}/predictive` measures it against normal routing.

## Run it

```sh
cp .env.example .env            # then set DATABASE_URL, NATS_*
go run ./cmd/devtoken -init dev-keys   # local keys if web-admin is not running
set -a; . ./.env; set +a
AUTH_JWKS_FILE=dev-keys/jwks.json go run ./cmd/acd

TOKEN=$(go run ./cmd/devtoken -keys dev-keys -tid <tenant-uuid> -sub admin -roles tenant_admin)
curl -s -H "Authorization: Bearer $TOKEN" localhost:8093/api/v1/tenants/<tenant-uuid>/wallboard
```

Set up a queue (tenant admin token):

```sh
T=localhost:8093/api/v1/tenants/<tenant-uuid>; H="Authorization: Bearer $TOKEN"
curl -sH "$H" $T/skills -d '{"name":"lang_ar"}'
curl -sH "$H" $T/agents -d '{"extension":"1001","skills":[{"name":"lang_ar","level":5}]}'
curl -sH "$H" $T/queues -d '{"name":"sales","display_name":"Sales","number":"8000","members":["<agent-id>"]}'
```

The appliance compose stack does not start the ACD yet (`deploy/compose` belongs
to the telephony build). A service block for it would be:

```yaml
acd:
  build: ../../services/acd
  environment:
    DATABASE_URL: postgres://${APP_DB_USER}:${APP_DB_PASSWORD}@postgres:5432/${POSTGRES_DB}
    NATS_URL: nats://nats:4222
    NATS_APP_USER: ${NATS_APP_USER}
    NATS_APP_PASSWORD: ${NATS_APP_PASSWORD}
    AUTH_JWKS_URL: http://web-admin:8090/api/v1/auth/jwks.json
  ports: ["127.0.0.1:8093:8093"]
  mem_limit: 64m
  depends_on: [postgres, nats]
```

## Tests

```sh
go test ./...            # unit tests and the 10k calls/hour simulation (about 2 s)
go test -race ./...
```

**Simulation (plan task 2.1 acceptance).** One simulated hour: 10,000
Poisson calls, 30 % needing Arabic, 548 agents (the Erlang C staffing for
80/20 at this load, no margin), half of them Arabic-speaking, exponential talk
times (mean 180 s), 3 s ring, 10 s wrap-up, callers who give up (mean
patience 180 s) and agents who miss 2 % of calls. A fake `pbx-control` answers
the bridge commands. While the engine decides, every offer is checked against
the rules: the agent is eligible, not busy, not in wrap-up, and no caller
ahead in line that the same agent could take is still waiting. Last run: no
rule violations, every call accounted for, service level 99.6 % (target 80 %),
routing pass p99 about 75 µs, enqueue plus decision p99 about 120 µs (target 50 ms).

**Integration test** against real PostgreSQL (all migrations) and NATS
with JetStream (skipped unless the variables are set):

```sh
ACD_IT_ADMIN_URL=postgres://<superuser>@127.0.0.1:5432/zenconnect \
ACD_IT_APP_URL=postgres://zen_app:<password>@127.0.0.1:5432/zenconnect \
ACD_IT_NATS_URL=nats://zen_app:<password>@127.0.0.1:4222 \
go test -count=1 -v ./internal/itest
```

It seeds two tenants, configures skills, agents and queues over REST (with
validation, conflicts, role checks and cross-tenant attempts), logs agents in,
enqueues an Arabic call over NATS, plays `pbx-control` (bridge command,
`call.bridged`, `call.ended`), checks the events, the JetStream stream, the
history rows and RLS, then restarts the service and checks that the waiting
caller, agent states and today's counters come back and that call events now
arrive through the durable JetStream consumer. A second test routes a chat to an agent without
a phone through a fake `channels` service, restarts the ACD with the chat
open, and checks the stored contact.

## Not built yet

- Callback in queue and scheduled callbacks (`call.cmd.originate`, ADR 0005 section 6).
- Agent login and pause feature codes on desk phones (the `queue.cmd.agent_state` command is ready; the dialplan side is not).
- Tenant time zones for "today" counters (UTC for now) and historical reports beyond the `acd_*` tables.
- Per-channel queue statistics.
- Active/standby ACD with a lease for appliance HA; today one instance serves a tenant.
- Supervisor monitor, whisper and barge (they belong to `pbx-control` plus the desktop).
