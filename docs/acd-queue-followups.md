# Queue follow-ups: supervisors, notifications, callbacks, first-responder chat, chat links

Status: review branch `claude/acd-queue-notify-chat-links` (not merged). Migrations **052** and **053**.
Builds on queue parity (ADR 0005 section 12, `docs/acd-queue-provisioning.md`). ADR 0005 section 13 and
ADR 0009 sections 9-10 point here. Everything below was tested with synthetic data only (fake event
socket, fake NATS, fake SMTP, throwaway Postgres); nothing has run on FreeSWITCH.

## 1. Migration 052 (`acd_queues`, `acd_contacts`)

New `acd_queues` columns (all with defaults, so existing queues behave as before):

| Column | Type / values | Default | Meaning |
|---|---|---|---|
| `supervisor_extensions` | `text[]`, 2-8 digit extensions, at most 20 | `{}` | Supervisors of the queue |
| `notify_emails` | `text[]`, at most 20 | `{}` | Extra notice recipients |
| `notify_supervisors` | bool | `true` | Also mail the supervisors (at the e-mail of the web user linked to each extension) |
| `notify_lost_calls` | bool | `false` | Voice caller hung up while waiting (short abandons excluded) |
| `notify_sla_breach` | bool | `false` | A contact waited past `sla_seconds` (once per contact; never when SLA is 0) |
| `notify_callbacks` | `off` / `failed` / `all` | `off` | Callback completed and/or failed |
| `notify_voicemail` | `off` / `notify` / `attach` / `attach_delete` | `off` | Voicemail left in the queue's overflow box |
| `callback_enabled` | bool | `false` | Waiting callers may press `callback_digit` |
| `callback_digit` | one digit | `'2'` | Must differ from `opt_out_digit` when `recording = opt_out` (check constraint) |
| `callback_prompt` | prompt name or NULL | NULL | Played after the key (same prompt store as intro/comfort) |
| `callback_max_attempts` | 1-10 | 3 | Tries to reach the caller |
| `callback_retry_seconds` | 30-3600 | 120 | Gap between tries |
| `chat_assignment` | `acd` / `first_responder` | `acd` | Digital contacts: one agent at a time, or all free agents at once |

`acd_contacts` gains `callback`, `callback_requested_at`, `callback_attempts`, `callback_not_before`,
`callback_call_id`, `callback_last_cause` (restored after an ACD restart). `zen_pbx_provisioner` may read
`(id, tenant_id, name, display_name, number, enabled, overflow_type, overflow_value, supervisor_extensions,
notify_emails, notify_supervisors, notify_voicemail)`.

REST: the fields above are on `GET/POST/PATCH /api/v1/tenants/{tid}/queues` (ACD, audience `acd`);
validation errors are 422 with the field name (`services/acd/openapi.yaml`).

## 2. Callbacks (voice)

1. `queue.cmd.enqueue` reply `media` gains `callback_digit` / `callback_prompt` when the queue allows callbacks
   (the key is left out if it clashes with the opt-out key).
2. Caller presses the key: pbx-control sends `zc.<tid>.queue.cmd.callback {call_id}` (request/reply). The ACD
   answers `{ok, contact_id, prompt}` or `{ok:false, code}` with `not_found` (not waiting), `callback_disabled` or `no_number`; a repeated key press is `ok` again. On
   success pbx-control plays `callback_prompt` (or a tone) and hangs up.
3. The contact keeps its place (`callback: true`), overflow no longer applies, and it is not offered for 5 s.
4. When it is its turn the ACD reserves an agent and sends `zc.<tid>.call.cmd.callback`
   `{contact_id, queue_id, attempt, number, target {type: extension, value}, ring_timeout_seconds,
   caller_id_name: "[<queue>] Callback <caller>"}`. Commands are not stored in streams, so the number may be in it.
5. pbx-control rings the agent first (`originate user/<ext>@<domain> <number> XML <domain>` with `zc_originate` and
   `zc_callback_contact`), then dials the caller through the tenant dial plan, and publishes
   `zc.<tid>.call.callback_result {call_id, contact_id, queue_id, attempt, outcome, cause}`. Outcomes:
   `agent_answered`, `customer_answered` (done), `agent_no_answer` (agent missed, contact goes back),
   `customer_no_answer`, `customer_busy` (retry after `callback_retry_seconds`), `failed` (no route).
6. After `callback_max_attempts` caller failures the contact ends as `abandoned` with `callback: true` and the
   cause. A number the ACD cannot dial (`^\+?[0-9]{3,20}$`) gives up at once.
7. Callbacks get no SLA verdict (`within_sla` null). `cancel_bridge` without `call_id` cancels a callback leg
   (pbx-control matches by contact and attempt).

## 3. Notifications

The ACD publishes `zc.<tid>.queue.notification` on core NATS only (never stored, no caller number):
`{kind, contact_id, queue_id, queue_name, wait_seconds, supervisor_extensions, sla_seconds?, callback_attempts?}`.
Kinds: `lost_call`, `sla_breach`, `callback_completed`, `callback_failed`.

When there are recipients it also sends `zc.<tid>.call.cmd.queue_notify {notification: {kind, queue_name,
queue_display_name, queue_number, channel, caller_number, caller_name, wait_seconds, sla_seconds, agent_extension,
attempts, cause, at, emails, supervisor_extensions}}` to pbx-control, which owns outbound mail.

**E-mail is off unless explicitly configured**: pbx-control sends only when `SMTP_HOST` is set **and**
`QUEUE_NOTIFY_EMAIL=on` (compose default `off`, `.env.example` documents it). Otherwise the command is
acknowledged and dropped. Mail goes through a durable spool (`NOTIFY_SPOOL_DIR`, compose volume
`zc_notify_spool` at `/spool`, files 0600), one message per recipient, retried from 60 s doubling to 1 h,
dropped after 24 h; header values are stripped of CR/LF.

**Voicemail**: pbx-provisioner writes `/zen/queue/notify.json`
`{"tenants": {tid: {"voicemail": [{queue_id, name, display_name, number, box, mode, emails, supervisor_extensions}],
"supervisor_emails": {ext: email}}}}` for queues whose overflow is a voicemail box. On a leave-message event the
box owner's own `voicemail_email` setting and every queue using the box are merged into one delivery. The
recording is deleted (`vm_delete`) only when every applicable setting is `attach_delete`, the file was actually
attached, and every recipient's server accepted the mail. Any failure keeps it in the box.

## 4. First-responder chat (052 `chat_assignment`, 053 `offer_candidates`)

Applies to digital contacts in a `first_responder` queue when auto-answer is off and more than one agent is free.

- ACD sends one `conversation.cmd.offer` with `offers: [{agent_id, user_id, attempt}]`; top-level `attempt` is the
  base (first leg) and `agent_id`/`user_id` name the first leg, so older channels builds still work (they offer to
  the first agent only). Each candidate holds a capacity slot.
- channels stores `offer_candidates` (top-level offer agent/user empty), publishes one `offered` event per
  candidate (`first_responder: true`), shows it in each candidate's inbox and lets any of them open it.
- Accept by a candidate (with the base or their own attempt): `accepted` carries **their** leg attempt and agent;
  the ACD sends `offer_failed answered_elsewhere` for the others.
- Decline by a candidate ends only their leg (`offer_declined` with their `agent_id` and attempt); when no
  candidate is left the conversation is queued again.
- Expiry or a supervisor's decline ends the whole offer: `offer_declined` **without** `agent_id` and with the base
  attempt; the ACD drops every leg and waits 2 s before offering again.

## 5. Chat links (053, channels)

Table `chn_chat_links` (FORCE RLS): `account_id` (a web chat account), `alias` (unique on the appliance,
`^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$`, no `--`, reserved words refused), `target_type` `queue`/`department`,
`queue_name`, `department_id` (required for department links), `title` (1-80), `subtitle` (<=160),
`greeting_text` (<=500), `color` (`#rrggbb`), `language`, `published` (**default false**), `published_at`,
`expires_at`. Branding is plain text: control characters and `<`/`>` are refused, and the page sets it with
`textContent`. `chn_conversations` gains `link_id` and `offer_candidates`.

Admin API (channels, audience `channels`): `GET/POST /api/v1/tenants/{tid}/chat_links`,
`GET/PATCH/DELETE .../chat_links/{id}`. Create/update/delete need `tenant_admin`; supervisors may list.
409 `alias_taken`. Responses add `url` (`CHANNELS_PUBLIC_URL/l/<alias>`) and `live`.

Public side:
- `GET /l/<alias>`: one static page for every alias; branding comes from the API. Headers: CSP
  `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:;
  base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Robots-Tag: noindex, nofollow`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, COOP/CORP same-origin.
- `/public/v1/links/<alias>/{config, sessions, messages, conversations/{cid}/messages|stream|typing|close}`:
  the widget API, same origin only (a foreign `Origin` gets 403, no CORS), visitor tokens bound to the link (a
  widget token is refused and vice versa), name and a valid e-mail required before the first message (400
  `name_required` / `email_required`). The link's queue replaces the account's and its greeting replaces the
  account's greeting.
- Unknown, unpublished and expired links, and links of a disabled account, answer an identical 404
  (`chn_link_by_alias()`, SECURITY DEFINER).
- The appliance's 9443 nginx proxies `/l/` and `/public/v1/links/` to channels (127.0.0.1:8106);
  `CHANNELS_TRUST_PROXY` is now `true` so rate limits see the client address nginx sets.

## 6. Console

Queues dialog: callbacks block, "Who gets new chats and messages", supervisors and notifications (SLA notice
disabled at SLA 0). Messaging channels: Chat links section with publish switch, copy link and a preview. Inbox:
shared offers say "first to accept gets it". Screenshots (mocked APIs): `/mnt/project-files/queue-followups/`.

## 7. Not verified

Real FreeSWITCH behaviour of the callback originate (job result when the agent answers, `CHANNEL_BRIDGE` on the
callback leg, `last_bridge_hangup_cause` values), real SMTP servers, and the hosted page behind the real nginx.
