# ADR 0175: AI tools that sign in with OAuth

- Status: Proposed (improvement plan Phase 6)
- Date: 2026-12-22
- Owner: `services/web-admin` (`server/src/public/oauth.ts`, `server/src/public/client-docs.ts`,
  `server/src/routes/ai-tool-sign-in.ts`)
- Migration: `175_ai_tool_sign_in.sql`
- Builds on: ADR 0174 (outside AI tools through MCP)

## Context

ADR 0174 gives each approved AI tool a key. Some AI tools take no key: ChatGPT's documentation offers only OAuth or no
sign-in at all. They send a person to the server's own sign-in page and collect tokens. The authorization part of the
MCP standard (2026-07-28) says how.

## Decision

### 1. Off until a company switches it on, and only for makers it lists

- A company administrator switches it on under Integrations > API & webhooks and lists web addresses, such as
  `chatgpt.com`. Until some company does, the server answers 404 at every new address and its refusals say nothing new.
- It needs `PUBLIC_URL` (`ZC_PUBLIC_URL` in compose) to be https. The address of the request is not trusted for this.
- Switching it off, or taking a maker off the list, stops that maker's connections at the next request. They are
  shown as paused, and work again if it is switched back on.

### 2. ZenConnect signs people in itself, for one resource

- Authorization code with PKCE (S256) for public clients, tokens for `/api/public/mcp` only. No other grant, no client
  secrets, no `openid`.
- **No registration.** The AI tool is known by the address of a document its maker publishes (Client ID Metadata
  Document), which the standard recommends and ChatGPT prefers. Dynamic registration is deprecated in the standard
  and would let anybody write to the database.
- `authorization_endpoint` is a console page, `/connect-ai-tool`. The person signs in as always, with two-step or
  single sign-on. The request waits in the browser tab meanwhile, because it is too long to pass through every way of
  signing in.

### 3. The same approval as before

- Only a company administrator can approve, with the same three groups of permissions and the same end after 90 days.
  Others are told to ask one.
- The connection is a row in `ai_tool_connections` like any other: it can be changed and ended in the same list, has
  the same 60 requests a minute and the same audit entries. It keeps who approved it, and stops when that person is
  disabled or is no longer an administrator.
- It appears only when the tool has collected its tokens, not at the approval.

### 4. Safety

- The maker's document is read only after an administrator is signed in and the maker is on the list. The read is https
  on the usual port, to a host name whose every address is public, at the very address that was checked, without
  following redirects, 32 KB and 5 seconds at most. So it cannot be used to look into the company's network.
- The return address must be in that document, letter for letter (a program on the person's own computer may choose its
  port). Until that is certain, errors are shown on the page and nobody is sent anywhere.
- The page shows the maker's address next to the name, because the maker chooses the name, and warns when the answer
  goes to a program on the same computer.
- Codes last 2 minutes and work once. Access tokens last an hour. Refresh tokens last 30 days and are replaced at each
  use. A code used twice, or an old refresh token used again after 30 seconds, ends the connection.
- Codes and tokens are 32 random bytes and only their SHA-256 is stored. Access tokens are read from the database on
  each request, so whatever ends a connection counts at once.
- Every answer to the tool carries `iss`, so the tool can tell which server answered.

## Gaps

- **Not tried with ChatGPT or any other real AI tool.** That needs an account, a server on the internet and a
  certificate the tool trusts. Tried with a stand-in and with the published MCP TypeScript clients.
- Only administrators can connect a tool, each for the whole company. Letting every employee connect with their own
  rights needs tools that answer differently for each person.
- An AI tool that insists on signing its token requests (`private_key_jwt` only) or on dynamic registration cannot
  connect.
- ChatGPT can limit an app to a company's e-mail domain; that needs OpenID Connect and is not offered.

## Test

`server/test/ai-tool-sign-in.test.ts` (addresses, document, each refusal, reuse, isolation, switching off) and
`e2e/connect-ai-tool.e2e.ts` (browser, console and real server together). The published clients 1.32.3 and 2.6.0 were run
once: they found the sign-in from the refusal, got tokens, called a tool, and renewed an expired token by themselves.
