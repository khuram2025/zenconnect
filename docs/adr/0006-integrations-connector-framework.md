# ADR 0006: Connector framework for CRM and third-party integrations

- Status: Accepted
- Date: 2026-12-02

## Context

ZenConnect must integrate with "all possible third parties": CRMs
(Salesforce, Dynamics 365, HubSpot, Zoho), helpdesks (Zendesk, ServiceNow),
collaboration (Teams, Slack) and automation tools. The plan's integrations
catalogue lists about 40 launch and marketplace connectors. The common jobs
are screen-pop, call logging, click-to-dial and presence. The first product
is an on-site appliance that may run without internet access, so no
integration may sit in the call path or lose data when a vendor is
unreachable.

## Decision

1. **One service, `services/integrations`** (Go, port 8095, JWT audience
   `integrations`) hosts every connector. Connectors are Go packages that
   register a **manifest** (id, capabilities, config and secret fields,
   egress hosts) and a factory. A tenant's **connection** is a connector plus
   config and encrypted secrets.
2. **Capabilities, not connector-specific code paths.** The engine knows
   `contact_lookup`, `call_logging`, `click_to_dial`, `presence_publish`,
   `presence_read`, `call_events` and `missed_call_notify`, each a small Go
   interface. Adding a connector means implementing some of them; the API,
   events, retries and UI forms (generated from the manifest) come for free.
3. **Events in, events out.** Connectors never touch FreeSWITCH. The service
   consumes `zc.<tid>.call.started|answered|bridged|ended` (ADR 0004) with the
   durable consumer `integrations-calls` and publishes in the new domain
   `integration` (stream `ZC_INTEGRATION`): `contact.matched` (screen-pop),
   `call_log.written`, `call_log.failed`, `connection.status_changed`,
   `connection.created|updated|deleted`, `presence.changed`. Click-to-dial
   uses the telephony command `zc.<tid>.call.cmd.originate`.
4. **Outbox for writes.** Call logs are rows in `integration_call_logs`,
   claimed by a worker with one atomic UPDATE that also sets a lease, retried
   with backoff for 72 hours, idempotent on the call id in the remote
   system, and visible to admins with a retry action.
5. **Circuit breaker per connection** for offline operation: three
   connection failures open it (30 s to 5 min), lookups skip the connection
   immediately, and a background probe closes it.
6. **Generic webhook connector** with Standard Webhooks signatures and an
   optional lookup URL, so any system can integrate before it has a native
   connector.
7. **Secrets** are AES-256-GCM encrypted in the database with a key from the
   service's `.env` (`INTEGRATIONS_SECRET_KEYS`, rotatable), bound to tenant
   and connection by associated data, and write-only through the API.
8. **Tenancy** follows ADR 0003: `tenant_id` + FORCE RLS on every table,
   `zen_app` for queries, SECURITY DEFINER functions owned by `zen_definer`
   (pattern from migration 003) for cross-tenant scans that return ids only.
9. **Egress guard**: in hosted deployments
   (`INTEGRATIONS_ALLOW_PRIVATE_NETWORKS=false`) connectors cannot reach
   private or loopback addresses, checked on the dialled IP; on-site
   appliances allow the customer LAN. Cloud metadata addresses are always
   blocked.
10. **AI tools**: read-only tools (first `crm_lookup_contact`) are offered to
    AI agents and invoked only by service tokens after the AI gateway's
    `tool_authorizations` allows the call. Write tools come later behind the
    same check.
11. **Customer facts on the card** (build plan P3-12, 2026-12-16): a lookup
    match may carry a `profile` (segment, lifetime value, up to 3 open cases
    and 3 recent orders, each with a link). The connector fills it inside the
    same lookup, so it shares the 900 ms budget and the 60 s cache, rides on
    `integration.contact.matched` and reaches the Customer 360 card with the
    screen-pop. Only the first match of an account carries it. The sandbox
    builds it from its synthetic orders and cases; Salesforce reads it with
    one SOQL query (account segment and value fields named in the connection,
    open Cases, Orders) when the connection's `profile` switch is on, and a
    failed query leaves the matches without facts. Not yet verified on a real
    org; HubSpot and the ERP connectors (P3-06) follow the same shape.

First connectors: Salesforce, HubSpot, Microsoft Teams (presence and
missed-call notifications; calling needs a certified SBC) and the webhook
connector.

## Consequences

- New connectors are mostly one file plus tests; the plan's marketplace
  connector SDK can later load the same interfaces out of process.
- Call-to-CRM latency is bounded (900 ms lookup budget) and a dead CRM costs
  nothing after three failures.
- `integration` joins the ADR 0003 domains; its events carry phone numbers
  and contact names, so the stream keeps 7 days.
- Call state for screen-pops is in memory: one replica for now. The outbox is
  already safe with several workers.
- Vendor behaviour is verified only against documented API shapes until
  sandbox accounts exist; nightly contract tests are planned then.
