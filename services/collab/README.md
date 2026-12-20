# collab: presence and team chat

Presence (who is free, on a call, in DND, away) and internal team chat (1:1,
groups, announcement channels) for a tenant's agents, supervisors and admins.
Design and contracts: [ADR 0015](../../docs/adr/0015-presence-and-team-chat.md).
API: [openapi.yaml](openapi.yaml). Schema: `deploy/compose/migrations/017_collab.sql`.

## Run locally

```sh
cp .env.example .env            # set COLLAB_DATABASE_URL (zen_app), NATS and AUTH_* values
set -a; . ./.env; set +a
go run ./cmd/collab             # listens on 127.0.0.1:8107
```

The web console reaches it at `/api/v1/svc/collab/...` when web-admin has
`COLLAB_URL=http://127.0.0.1:8107` (in production it uses `http://collab:8107`).

## Tests

```sh
go test -race ./...
```

The API tests start a throw-away PostgreSQL from the server binaries on the
machine (GitHub's Ubuntu runners have them) and apply the real schema, so
row-level security is tested as deployed. Set `COLLAB_TEST_PG_ADMIN_URL` to use
an existing server; the tests skip when neither is available. The NATS test runs
an embedded server.

## What it covers

- Presence: picked status with expiry, status message with emoji and expiry,
  apps open (live stream per app), idle, calls per extension (ringing, on a call,
  on hold), ACD wrap-up and break reasons; BLF state for every extension.
- Directory (`GET directory`): every extension, with its person or on its own (a lobby phone),
  and people without one; line state and phone registration per extension.
- People: search by name, email, extension, title or department; favourites;
  profile cards.
- Chat: direct, group and announcement conversations; mentions, replies, edits,
  deletes, reactions, read receipts, typing, unread and mention counts, pin,
  mute, close; files and images up to 10 MB; search; call cards.
- Teams and channels (migrations 133-134, ADR 0015): public and private teams
  with owners, a General channel each, more channels; posts with a subject and
  importance, replies in threads; Activity (mentions, replies, reactions) and
  Saved messages; meeting cards.

## Not yet

- One instance per appliance (live state is in memory).
- DND that sends calls to voicemail, call forwarding, park and pickup,
  conference and desk-phone BLF lamps need the phone system (see the ADR).
- No message retention setting yet.
