# ADR 0026: AI agent registry

- Status: Accepted (build plan task P2-01)
- Date: 2026-12-16
- Owner: `services/web-admin` (API, migration `071_ai_agent_registry.sql`); user: `services/voice-agent`
- Builds on: ADR 0011 (voice agent runtime), ADR 0023 (actions), ADR 0024 (AI off switches),
  ADR 0025 (service identity)

## Context

AI agents lived only in the voice agent's file (`deploy/compose/voice-agent/agents.json`). Changing
one meant editing a file on the appliance and restarting the service, and nothing recorded who changed
what. The build plan needs agents that a company creates, edits, publishes and rolls back in the
console (P2-01), with the agent builder (P2-02), test calls (P2-04) and the AI agents page (P2-03)
on top.

## Decision

### 1. Agents are versioned rows in Postgres

`ai_agents` holds one row per agent (`tenant_id`, `agent_id`, `name`, `status` draft / published /
archived, `draft_version`, `published_version`). `ai_agent_versions` holds numbered definitions. A
definition has the shape of an agent in the voice agent's file (name, profile, instructions,
languages, greeting, disclosure, voices, tools, outcomes, handoff, limits). Both tables are tenant
tables under FORCE RLS.

- Editing writes the draft. A draft changes in place until it is published; editing a published
  agent starts a new draft (highest version + 1). Published versions never change.
- Publishing points `published_version` at a version. A rollback is a publish of an older version.
- An agent cannot be published without `handoff.queue` naming one of the company's ACD queues
  (the plan's "an agent with no handover queue cannot be published").
- Every create, save, publish, rollback and archive goes to `audit_log`.

### 2. The voice agent follows a NATS key-value bucket

web-admin copies each published definition to the JetStream key-value bucket `zc_ai_agents`, key
`<tenant_id>.<agent_id>`, value `{tenant_id, agent_id, version, published_at, definition}`.
Archiving deletes the key. The voice agent watches the bucket from start-up (current values first),
so a publish reaches the next call without a restart and survives a voice agent restart. Calls
already running keep the agent they started with. web-admin also announces
`zc.<tid>.ai.agent.published` and `zc.<tid>.ai.agent.archived` for screens and reporting.

At start-up web-admin copies every published agent again (companies found through the SECURITY
DEFINER function `ai_agent_registry_tenants()`, ids only), so a lost bucket heals itself.

Chosen over: the voice agent reading Postgres (a new driver and database role in a service that has
neither) and asking web-admin over HTTP per call (a new dependency on every call and a new service
identity to verify).

### 3. Company definitions are untrusted

- web-admin validates the definition (zod schema, unknown fields refused). The voice agent builds it
  again with its own rules and refuses what does not build; the previous version stays in use and
  the reason is logged.
- Tools in a company definition may use only the `mock`, `knowledge` and `integration` executors.
  `http` (any URL) stays a file-only executor. The addresses of the knowledge and integrations
  services come from the voice agent's configuration (`VOICE_AGENT_KNOWLEDGE_URL`,
  `VOICE_AGENT_INTEGRATIONS_URL`); a `url` in a definition is dropped.
- The key must name the same company and agent as the value.
- A company agent with the same id as a file agent wins for that company only.

### Test calls (P2-04)

Before publishing, a company admin or supervisor can talk to any saved version (draft by default) from the AI
agents page. web-admin reads the version's definition, audits `ai_agent.test_call` and asks the voice agent to
start a test call (`POST /api/v1/tenants/{tid}/voice/test-calls`); the turns then go straight to the voice agent
through `/svc/voice-agent`. The voice agent builds the agent exactly as the registry would (same executor rules)
and runs it on the simulated line: typed caller, simulated recognition and speech, the real model and gateway
policy. A test call cannot change real records: integration actions are sent with `dry_run` (checked, audited as
checked, nothing changes) unless the tool says `"safe_for_tests": true`, plain HTTP tools are not called, events
stay in memory (no reports, wallboard or recordings) and transfers are recorded only. The debug view shows what
was heard, the replies, each tool's proposal and binding check with the gateway's reasons, the dry run's result,
and each turn's stage delays. Speaking into the browser or calling from a phone is later work: both need the
media path with a real speech provider.

## Consequences

- `GET /voice/agents` on the voice agent now says where each agent came from (`source` file or
  registry) and its registry `version`.
- The file stays for the default agents and for speech profiles and providers, which are
  appliance settings, not company settings.
- Not yet: the agent builder screens (P2-02), test calls of drafts (P2-04), per-version guardrail
  checks (P2-05). Archived agents are kept with their versions; there is no hard delete.

## Tests

- `services/web-admin/server/test/ai-agent-registry.test.ts`: create, validation, handover rule,
  publish to the bucket, draft on edit, rollback, start-up copy, roles, company isolation, archive.
- `services/voice-agent/tests/test_registry.py`: bucket entries to catalogue, rollback, archive,
  file agent override, service addresses, refused definitions keep the previous version.
- `tests/phase2a_test.sh` on a running stack: draft, rule, publish, edit, rollback, restart, archive.
