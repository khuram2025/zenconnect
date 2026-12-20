# ADR 0015: Presence and internal team chat (services/collab)

- Status: Accepted
- Date: 2026-12-05

## Context

Agents and staff need what UC and contact-centre apps (3CX, Genesys Cloud,
RingCentral, Teams Phone, Five9) give them besides calling: who is free right
now, and a quick way to message a colleague or a team. ZenConnect has customer
chat, WhatsApp and email in `services/channels` (ADR 0009), but nothing for
staff talking to staff, and no shared notion of presence. The web console, the
desktop app (which shows the console), the Chrome extension and the Android
app all need the same data.

## Decision

A new Go service `services/collab` (dev port 8107, JWT audience `collab`,
migration `017_collab.sql`, NATS domain `collab`).

### Presence

Each person's presence is computed from four sources:

| Source | How collab learns it | Effect |
|--------|----------------------|--------|
| Status they picked: `auto` (default), `available`, `busy`, `dnd`, `away`, `offline` (appear offline), with an optional expiry, plus a status message with an emoji and its own expiry | `PUT me/status`, `PUT me/status_message` (stored in `collab_profiles`) | sets the dot; an expiry returns to `auto` |
| Apps they have open | each app holds `GET stream` (server-sent events); `POST me/activity {idle}` after about 5 minutes without input | no app and no call: offline (20 s grace for reloads); every app idle: away (idle) |
| Calls on their extension | `zc.<tid>.call.started/answered/bridged/bridge_failed/held/resumed/ended` (ADR 0004) | ringing, on a call, on hold; caller is busy from the moment they dial |
| Contact-centre state | `zc.<tid>.agent.state_changed` (ADR 0005), seeded at start from `acd_agents` + `acd_agent_status` (read-only) | wrap-up, away with a reason (break, lunch), reserved = ringing |
| A phone signed in on their extension (desk phone, softphone, app) | `zc.<tid>.pbx.registration.changed {extension, registered}` from pbx-control (FreeSWITCH `sofia::register/unregister/expire`), seeded when a tenant is first loaded and every 3 minutes by the request `zc.<tid>.pbx.cmd.registrations` -> `{ok, extensions: [...]}` | no app open but the phone registered: available ("Available on phone"); `phone_online` on the presence |

Result per person (`Presence`): `availability` (the dot: available, busy, dnd,
away, offline), `activity` (on_call, on_hold, ringing, wrap_up, idle, break),
an English `label`, the status and message, the apps open now, `on_call_since`
and `since`. Precedence: appear offline > a call (DND stays red) > DND >
ringing > ACD on_call > busy > wrap-up > away (picked) > ACD away > available
(picked) > no app and no phone registered = offline > no app but phone
registered = available on phone > all apps idle = away > available.

Extensions also get a line state (`idle`, `ringing`, `on_call`, `on_hold`, and
`registered`) for BLF, including extensions without a person (lobby phones).

### Team directory

`GET directory` is what the Team page lists: every extension of the tenant
(from `sip_subscribers`, with the person whose web account is linked to it) and
every person without an extension. Each entry has presence (people) and line
state (extensions). An extension nobody signs in with can be called and shows
ringing, on a call and phone online or offline, but cannot be chatted with:
chat needs a person who can read it, so an admin links the extension to a user
(Users page) to make it chat-capable.

Live state is in memory: one collab instance per appliance. Running more than
one needs the hub and presence fed through NATS; not done yet.

### Team chat

- Kinds: `direct` (one per pair of people, enforced by `direct_key`), `group`
  (named; any member posts and adds people, owners remove people), and
  `announcement` (created by supervisors and tenant admins; only owners post,
  members read and react).
- Messages have a per-conversation `seq` taken under the conversation row
  lock, so apps catch up with `?after=<seq>` after a reconnect. `client_id`
  makes retried sends idempotent.
- Read receipts: each member's `last_read_seq` (never moves back), shown as
  "Seen by". Unread and mention counts per conversation.
- Mentions are `<@user_id>` in the body; only members count.
- Replies (`reply_to`), edits (own messages), deletes (own; group owners and
  supervisors can remove any message in a group), reactions (up to 20 emoji per
  message), typing (live only), pin, mute, close a direct chat (re-opens on the
  next message), search (PostgreSQL full text, `simple` config, prefix on the
  last word), and call cards (`kind: call` with call id, number, name,
  direction, queue, duration) to hand a call's context to a colleague.
- Files up to 10 MB in PostgreSQL (`bytea`, like `chn_attachments`). Upload
  first, then send with `file_ids`; unsent uploads are private to the uploader
  and removed after a day. PNG, JPEG, GIF and WebP are served inline (the type is
  checked against the bytes); everything else downloads, with a sandbox CSP.
- System messages record group changes (created, members added, renamed, topic,
  removed, left) and do not count as unread.

### Access and data

- Only people of the tenant: the token's `sub` must be a web user id with
  `tid` = the path tenant and a tenant role. Service tokens and platform admins
  are refused. A conversation is visible only to its members; anything else is
  404.
- People come from `web_users` and `sip_subscribers` (read-only; collab adds
  only `collab_profiles` for status, title, department and notification
  preferences). Disabled users disappear from lists and cannot be added.
- All `collab_*` tables have `tenant_id` with FORCE row-level security on
  `app_current_tenant()`. Cleaning up unsent files across tenants goes through
  the SECURITY DEFINER function `collab_delete_unsent_files` (owner
  `zen_definer`).

### How apps reach it

Through web-admin's backend-for-frontend proxy (`/api/v1/svc/collab/...`,
ADR 0003 §5) with the console cookie, or with the native bearer token from
`POST /api/v1/auth/token` (Chrome extension, Android). The proxy streams
`.../stream` instead of buffering it and passes binary uploads through.

### Events (`zc.<tid>.collab.*`, core NATS, no stream yet)

`collab.presence.changed` (the Presence without the status message),
`collab.conversation.created|updated`, `collab.message.created|updated|deleted`
(ids, seq, sender, mentions, counts; never message text or file names).
Apps get the full content over their stream instead.

### Teams, channels and threads (2026-12-17, migrations 133-134)

The Team page works like a Teams-style client, with ZenConnect's own look:

- **Teams** (`collab_teams`, `collab_team_members`): anyone can make one; public
  teams can be found and joined, private teams only by invitation (others get
  404). Owners add and remove people, rename, and delete; the last person to
  leave deletes the team, the last owner can't leave while others remain.
- **Channels** are conversations of kind `channel` with a `team_id`. Every team
  has a General channel (`is_general`, can't be renamed or deleted). Channel
  membership follows the team: joining a team adds every channel, and channel
  member calls return 403. Older apps don't see channels unless they ask with
  `include_channels=true`, so their chat lists are unchanged.
- **Posts and threads**: a channel message without `thread_root` is a post; it
  may carry a `subject` and `priority` (normal, important, urgent). Replies set
  `thread_root` to the post (one level only, 422 otherwise) and move the post to
  the bottom of Posts (`bumped_seq`). `GET messages?posts=true` returns posts
  with a thread summary (count, people, latest two replies); `?thread=<post>`
  returns the replies. A `thread.updated` stream event refreshes open threads.
- **Activity and Saved**: `GET activity` lists, from the last 30 days, mentions,
  replies in threads you posted or replied in, and reactions to your messages,
  unread after `activity_seen_at`. `PUT/DELETE .../saved` keeps a message for
  you; `GET saved` lists them.
- **Meeting cards**: message kind `meeting` with `meta {code, title}`, posted
  when someone starts a meeting from a chat or channel (Meet now / Video).

## Consequences

- One presence for every app, with call and queue state included, and a chat
  that works the same in the console, desktop app, Chrome extension and Android.
- Not covered here (phone system work, owned by the telephony build): DND that
  sends calls to voicemail, call forwarding rules, park and pickup, conference,
  and BLF lamps on desk phones (Kamailio presence). The ACD could later read
  `collab.presence.changed` to stop offering contacts to someone in DND.
- Message text is personal data kept in PostgreSQL only; no retention policy
  yet (follow-up with the tenant settings).
