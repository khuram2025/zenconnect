# ADR 0037: A wider public API, and outside AI tools through MCP

- Status: Proposed (improvement plan Phase 6)
- Date: 2026-12-22
- Owner: `services/web-admin` (`server/src/public`, `server/src/routes/ai-tools.ts`, table `ai_tool_connections`)
- Migration: `174_ai_tool_connections.sql`
- Builds on: ADR 0028 (public API and webhooks), ADR 0024 (AI off switches), ADR 0027 (audit log)

## Context

The public API could only take callback requests. Partners replacing a 3CX or Genesys connection need to read people,
queues and calls. 3CX lets AI tools work with it through the open Model Context Protocol (MCP); companies ask for the
same here, and must stay in charge of what leaves the building.

## Decision

### 1. Read people, queues and calls (API 1.1)

- `GET /people`, `/people/{extension}` (`directory:read`), `/queues`, `/queues/{queue_number}` (`queues:read`), `/calls`,
  `/calls/{call_id}`, `/calls/summary` (`calls:read`). Added to v1 under its promise: nothing existing changed.
- `directory:write` (SCIM) implies `directory:read`: SCIM can already read the same people.
- People hidden from the company directory are never listed. Call records use the same query as the console's call
  list, so the two agree. A period is at most 92 days; without one it is the last 7.
- Queue figures come from the queue service and are kept 2 seconds. When it cannot be reached, `live` is null and the
  queue is still listed.

### 2. MCP at `/api/public/mcp`

- One POST for each message, one JSON answer, nothing kept between requests. It speaks 2026-07-28 and the
  `initialize` handshake of 2025-11-25, 2025-06-18 and 2025-03-26. Tools only: no prompts, resources or streams.
- The tools use the same functions as the REST API (`public/data.ts`), so the same company isolation applies.

### 3. An administrator approves each AI tool

- Only a company administrator can approve one, not a developer or integration administrator, because approving
  means the maker of the AI tool receives company data.
- Each approval makes its own key with the scope `ai_tools:read`, and a row that lists the allowed tools. That scope is
  not offered for ordinary keys. An ordinary key is refused at the MCP address and an AI tool's key is refused by
  every REST and SCIM call that needs a scope.
- Tools are in three groups. Figures and colleagues are ticked to begin with. Customers' names and numbers, and
  changes, are each a deliberate choice. A tool that is not allowed does not appear and cannot be called.
- The list of allowed tools is read on every request, so a change counts at once. A new approval ends after 90 days
  unless the administrator chooses otherwise.
- With AI switched off for the company or the site ("all" in ADR 0024), outside AI tools are refused.

### 4. Safety

- Every use is in the audit log (`ai_tool.used`) with the tool, the key, whether it worked and the names of the
  filters, never their values or the answer.
- Names and notes in the answers were written by callers. The server tells the AI model to treat them as information,
  not instructions. That lowers the risk of a planted instruction and does not remove it, which is why changing
  things is a separate choice.
- 60 requests a minute for each AI tool, and at most 50 rows in an answer.
- A request with an `Origin` of another site is refused, so a web page cannot use somebody's network position.

## Gaps

- **No OAuth.** The key is sent as a header. AI tools that can only sign in with OAuth cannot connect; ChatGPT's own
  documentation lists only OAuth or no sign-in, and Claude's web app offers fixed headers to some organizations only
  (both checked 2026-12-22). Claude Code accepts a header. OAuth would also tell us which person is asking.
- The switch `AI_GATEWAY_FEATURES_OFF` in the server's environment is known only to the AI gateway and does not stop
  outside AI tools; the company and site switches in the console do.
- The API does not place calls, send messages, or give recordings and transcripts.

## Test

`server/test/public-api-reads.test.ts` (every answer checked against the published document), `server/test/mcp.test.ts`
(protocol, approval, isolation, audit) and `e2e/integrations-platform.e2e.ts` (approval screen). The published MCP
TypeScript clients 1.32.3 and 2.6.0 were run once against the server, with both ways of connecting.
