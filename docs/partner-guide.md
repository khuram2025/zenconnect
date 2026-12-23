# Partner guide: connecting your product to ZenConnect

For companies and developers who connect a CRM, a web shop, a help desk, a reporting tool or an AI assistant to a
customer's ZenConnect. Every call, field and event is described in the reference that each server carries itself:
`https://<server>/api/public/docs`, and as an OpenAPI file at `/api/public/v1/openapi.json`. This guide says how to
put them together.

## Choose the way in

| You want to | Use | The customer does |
|---|---|---|
| Show who works where, how busy a queue is, or what calls happened | Public API, read scopes | Creates an API key |
| Have a customer called back from a form or a CRM | `POST /callbacks` | Creates an API key with `callbacks:write` |
| Hear about calls and callbacks as they happen | Webhooks | Adds your address and gives you the signing secret |
| Keep people in step with a company directory | SCIM 2.0 at `/api/public/scim/v2` | Creates an API key with `directory:write` |
| Let an AI assistant answer questions about calls | MCP at `/api/public/mcp` | Approves the AI tool |

There is no partner account and no central address: each customer has their own server, and gives you a key for it.
Make the server address and the key settings of your product.

## Start in ten minutes

1. Ask the customer's administrator for a key: **Integrations > API & webhooks > New key**. Ask only for the scopes
   you use, and one key for each of your products, so one can be taken away without breaking another.
2. Check the key. This needs no scope:

   ```
   curl https://<server>/api/public/v1/me -H "Authorization: Bearer $ZENCONNECT_API_KEY"
   ```

3. Read something:

   ```
   curl "https://<server>/api/public/v1/calls?status=missed&limit=20" -H "Authorization: Bearer $ZENCONNECT_API_KEY"
   ```

| Scope | Opens |
|---|---|
| `directory:read` | `GET /people`, `/people/{extension}` |
| `queues:read` | `GET /queues`, `/queues/{queue_number}`, with the figures of this moment |
| `calls:read` | `GET /calls`, `/calls/{call_id}`, `/calls/summary` |
| `callbacks:read`, `callbacks:write` | `GET /callbacks`, and asking for or cancelling one |
| `directory:write` | SCIM directory sync |

`calls:read` and `callbacks:read` give you customers' names and phone numbers. Ask for them only when your product
needs them, and tell the customer what you keep and for how long. `/calls/summary` holds no numbers.

## Three common jobs

**Log each call in a CRM.** Subscribe to `call.ended`. When it arrives, check the signature, answer 2xx at once and do
the work afterwards. Read `GET /calls/{call_id}` for the tidy record: who called, who answered, the queue and
the times. The record can appear a few seconds after the event, so try again after 5 and 30 seconds on a 404. Once a
night, page through `GET /calls?from=…&to=…` for the day before, in case your server was away longer than the 24 hours
webhooks are retried.

**Call back from a web form.** `POST /callbacks` with your own `external_ref`. If the answer is lost, send the same
request again: the same `external_ref` never makes a second callback. The customer's team sees the request;
ZenConnect does not place that call by itself yet.

**Show a wallboard elsewhere.** Read `GET /queues` every 5 to 10 seconds. Faster than every 2 seconds gives the same
figures. `live` is null when the figures cannot be read: show "not available", not zero.

## Being a good guest

- **Pages.** Send `limit` and then `cursor` with each `next_cursor` until it is null. Do not build cursors yourself.
- **Limits.** Each key has its own limit a minute (120 unless the customer changed it). On 429 wait `Retry-After`
  seconds. Do not run several keys to get around it: the customer can raise the limit.
- **Errors.** Act on `status` and `code`, show `detail` to people, and use `errors` to mark fields. Try again on 429 and
  5xx, waiting longer each time. Do not repeat other 4xx answers.
- **Webhooks** can come twice or out of order. Use `webhook-id` to drop repeats and the event's `time` to sort.
- **Keys** are passwords. Keep them on your server, never in a web page, an app or a log. When you replace a key, have
  the customer create the new one first, switch, then revoke the old one.
- **Own certificate.** Some servers use a certificate the customer's own IT issued. Let the customer add it to your
  product; do not switch off certificate checks.

## What we promise

- Within `v1`, fields and endpoints are only added. Ignore fields you do not know, and treat a status you do not know
  as "other". A breaking change becomes `/v2`, with `v1` kept for at least 12 months.
- Every answer carries `ZenConnect-Api-Version`.
- A revoked key stops working within a minute.

## AI assistants (MCP)

ZenConnect is a server of the open Model Context Protocol. The customer's administrator approves each AI tool under
**Integrations > API & webhooks > Outside AI tools**, chooses what it may see and do, and gets an address and a
key. An ordinary API key does not work there, and the AI tool's key does not work on the API.

- Send the key as `Authorization: Bearer <key>`, or sign in with OAuth (below).
- Protocol versions: 2026-07-28, and the handshake of 2025-11-25, 2025-06-18 and 2025-03-26. One POST for each
  message, no session, no stream.
- An AI tool that runs on the internet must be able to reach the customer's server.

For example, with Claude Code:

```
claude mcp add --transport http zenconnect https://<server>/api/public/mcp --header "Authorization: Bearer <key>"
```

### Signing in with OAuth instead of a key

For AI tools that take no key. The customer's administrator first switches on **Sign-in for AI tools** and adds your
web address to the list; until then the server does not offer it.

- Send any request to `/api/public/mcp` without a token. The 401 answer names the document that leads to the sign-in, as
  the MCP standard describes.
- Your client id is the https address of a Client ID Metadata Document on your own host, with `client_id`,
  `client_name` and `redirect_uris`. There is no registration and no client secret.
- Authorization code with PKCE (`S256`), scope `ai_tools`. Send `resource` with the MCP address. Check `state` and `iss`
  in the answer.
- Access tokens last an hour. Each refresh gives a new refresh token: store it, because using an old one again ends the
  connection. After `invalid_grant`, ask the administrator to connect again.
- Only a company administrator can approve, and the permissions are the ones in the table below.
- When a customer disconnects in your product, call the revocation address so that it ends here too.

This was tested with made-up AI tools and the published MCP client programs, not yet with ChatGPT.

| Tool | Answers or does | Approved to begin with |
|---|---|---|
| `list_queues` | Callers waiting, agents available, today's totals | Yes |
| `get_call_totals` | Calls counted for a period, and by queue | Yes |
| `find_people` | Staff names, extensions, departments | Yes |
| `list_calls` | The call list, with callers' names and numbers | No |
| `list_callbacks` | Callback requests, with names and numbers | No |
| `request_callback` | Asks for a customer to be called back | No |
| `cancel_callback` | Cancels a request | No |

## Before you go live

- [ ] Your product has a setting for the server address and the key, and a button that calls `/me`
- [ ] It asks for the fewest scopes that work
- [ ] It handles 401 (key ended), 403 (scope missing), 429 and an unreachable server, and says so plainly
- [ ] It checks webhook signatures and their time, and ignores repeats
- [ ] It keeps customers' numbers only as long as you agreed
- [ ] You tried it with made-up data on a test company, not on a customer's calls

## Not there yet

Placing calls, sending messages, recordings and transcripts, and changing queues. Tell us which
of these your product needs.
