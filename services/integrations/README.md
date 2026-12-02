# integrations

ZenConnect's connector framework for CRM and third-party integrations
(ADR 0006). One service, many connectors: each connector declares what it can
do, and the engine routes screen-pop lookups, call logging, click-to-dial and
presence to every tenant connection that supports it.

| Connector | Screen-pop lookup | Call logging | Click-to-dial | Presence | Other |
|-----------|:-:|:-:|:-:|:-:|-------|
| `salesforce` | Contacts, Leads, Accounts (SOSL phone search) | completed Task (`TaskSubtype=Call`) on the record | via Open CTI panel | | client credentials or JWT bearer |
| `hubspot` | Contacts | Call engagement associated with the contact | via Calling Extensions SDK panel | | private app token or OAuth |
| `teams` | | | | both ways (Graph setPresence / getPresencesByUserId) | missed-call card in a channel (Workflows) |
| `webhook` | your own lookup URL | signed `zc.call.ended` | | | live `call.started` / `call.answered`; reaches Zapier, Make, n8n, Power Automate, in-house systems |

Teams calling (Direct Routing) is not here: it needs a Microsoft-certified SBC
in front of the phone system.

## How it works

```
 telephony ── zc.<tid>.call.started|answered|bridged|ended ──▶ integrations ──▶ Salesforce / HubSpot / Teams / webhooks
                                                                   │  ▲
              zc.<tid>.integration.contact.matched (screen-pop) ◀──┘  └── web-admin: settings, screen-pop, click-to-dial
              zc.<tid>.call.cmd.originate (click-to-dial)       ──▶ telephony
```

- **Screen-pop**: on `call.started` the engine looks the caller up in every
  lookup connection in parallel, within a 900 ms budget, and publishes
  `zc.<tid>.integration.contact.matched` (data = `ScreenPop` in
  `openapi.yaml`, `correlationid` = the call uuid). It sends it again with
  `extension` set when an agent answers (`call.answered` /
  `call.bridged`). `GET .../calls/{call_id}/screen_pop` returns the same.
- **Call logging**: on `call.ended` one outbox row per connection goes into
  `integration_call_logs` (Postgres). A worker writes it to the CRM with the
  matched record and the CRM user linked to the agent's extension, retrying
  with backoff (30 s up to 30 min) for 72 hours. Writes are idempotent
  (Salesforce `CallObject`, HubSpot `hs_call_external_id`, webhook message id),
  so retries never duplicate.
- **Presence**: an extension on a call shows Busy / In a call in Teams, and
  is cleared when the call ends; Teams presence of linked users is polled
  every 30 s and published as `zc.<tid>.integration.presence.changed`.
- **Click-to-dial**: `POST .../click_to_dial` checks that the signed-in
  person owns `from_extension` (web_users -> sip_subscribers), then sends
  `zc.<tid>.call.cmd.originate`.
- **AI tools**: `crm_lookup_contact` is offered to AI agents; the runtime must
  get an allow from the AI gateway's `tool_authorizations` first.

### Offline and on-site behaviour

The appliance may have no internet. Every connection has a circuit breaker:
after 3 connection failures in a row it is skipped (lookups answer at once,
marking that source `unreachable`, so screen-pop never waits on a dead link)
and its status becomes `unreachable`. Call logs stay queued in Postgres and
flow once a background probe finds the CRM again. Nothing in the call path
waits on a CRM.

Outbound calls go through `HTTPS_PROXY` when set. With
`INTEGRATIONS_ALLOW_PRIVATE_NETWORKS=false` (for hosted deployments) targets
on private, loopback and link-local addresses are refused after DNS
resolution; cloud metadata addresses are always refused.

### Security

- Secrets (client secrets, tokens, private keys, webhook signing secrets)
  are AES-256-GCM encrypted with a key from `INTEGRATIONS_SECRET_KEYS`, bound
  to tenant and connection; the API never returns them (`secrets_set` lists
  names only).
- Tenant isolation is row-level security on every table (migration
  `005_integrations.sql`); cross-tenant background scans go through
  SECURITY DEFINER functions owned by `zen_definer` that return ids only.
- Webhooks are signed per the Standard Webhooks spec.

## Run locally

```sh
cp .env.example .env            # set INTEGRATIONS_SECRET_KEYS
go run ./cmd/devtoken -init dev-keys
AUTH_JWKS_FILE=dev-keys/jwks.json INTEGRATIONS_SECRET_KEYS="k1:$(head -c 32 /dev/urandom | base64)" \
  go run ./cmd/integrations      # no database/NATS: in-memory, events logged
TOKEN=$(go run ./cmd/devtoken -keys dev-keys -aud integrations -tid <tenant-uuid> -sub <user> -roles tenant_admin)
curl -H "Authorization: Bearer $TOKEN" localhost:8095/api/v1/integrations/connectors
```

With Postgres, run `deploy/compose/migrate.sh` (applies `005_integrations.sql`) and set
`INTEGRATIONS_DATABASE_URL` to the `zen_app` DSN.

## Tests

```sh
go test -race ./...
```

Connector tests run against local fakes of each vendor API built from the
vendors' documented request and response shapes. Store tests start a
throwaway PostgreSQL (server binaries from the machine, as on GitHub's
Ubuntu runners), apply the real `deploy/compose` schema and every migration,
and check row-level security as `zen_app`. Event tests run an embedded NATS
JetStream server. Engine tests cover the offline cases: breaker, queued call
logs across hours offline, recovery, permanent failures and retry.

## Not yet verified against real accounts

No vendor accounts exist yet, so these are checked only against fakes built
from documentation:

- Salesforce: client-credentials and JWT bearer token exchange, SOSL phone
  matching on real data (formatting of stored numbers), Task creation
  permissions. External Client App setup steps.
- HubSpot: `hs_searchable_calculated_*` phone properties, `hs_call_external_id`
  search, association type 194, private-app scopes.
- Microsoft Teams: `setPresence` / `clearPresence` with an application
  session and `getPresencesByUserId` with application permissions; the
  Workflows card format. (The Entra token endpoint itself was reached from
  this environment and answered a fake tenant with an auth error, as mapped.)

## Still to do

- Screens in web-admin (connector settings, screen-pop panel, sync errors);
  Salesforce Open CTI and HubSpot calling-extension panels.
- OAuth authorization-code flows ("Connect with Salesforce" button) instead
  of pasted credentials.
- More connectors from the plan's catalogue (Dynamics 365, Zendesk,
  ServiceNow, Zoho, Freshdesk, Slack); nightly contract tests against
  sandbox accounts once they exist.
- Agent state (`zc.<tid>.agent.state_changed`) to Teams presence, in addition
  to call state.
- Running more than one replica (call state is in memory; the outbox is
  already safe for several workers).
