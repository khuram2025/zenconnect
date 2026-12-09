# Per-company feature codes (migrations 048, 049, 056, 057)

Each company picks a feature-code set. `zenconnect` is the built-in set every company had before 048,
and it stays the default. `3cx` is the set that companies moving from 3CX already know. A company can
also change single codes or turn them off. A company with no row in `pbx_feature_settings` gets
exactly the dial plan it had before. `test_features.py` checks that the rendered XML is byte-identical.

## Catalogue

| key | kind | ZenConnect | 3CX | what follows the code |
|---|---|---|---|---|
| voicemail_access | exact | `*98` | `6666` | nothing |
| voicemail_deposit | ext | `*99` | `*4` | extension (3-6 digits) |
| operator | exact | `0` | `0` | nothing |
| pickup_group | exact | `*8` | `*8` | nothing |
| pickup_directed | ext | `**` | `*20*` | extension |
| park_auto | exact | `*70` | off | nothing (parks in 7001-7099, needs 70xx reserved) |
| park_slot | slot | off | `*0` | slot digit 0-9 |
| unpark_slot | slot | off | `*1` | slot digit 0-9 |
| status | status | off | `*3` | optional digit (status map); no digit = prompt |
| acd_login | exact | off | `*62` | nothing |
| acd_logout | exact | off | `*63` | nothing |
| hide_caller_id | number | off | `*5` | the number to call |
| billing_code | separator | off | `**` | `<number>**<code>` (3CX format: the code comes after the number) |
| hotdesk | hotdesk | off | `*77*` | extension to log in; nothing to log out |
| conference_access (056) | exact | off | `7000` | nothing; then room number and #, then PIN and # |

Status map default: `0` available, `1` away, `2` dnd, `3` away, `4` out_of_office, `9` auto
(auto = back to presence and office hours). Companies may override single digits.

Lunch and business trip (063): `status_map` values may also be `lunch` and `business_trip`
(3CX: `{"3": "lunch", "4": "business_trip"}`); the default map does not change. Without rules or
greetings of their own, lunch acts as available and business trip as out of office (forwarding,
ring groups, queue flag, greeting). `pbx_call_statuses()` lists the six statuses and
`pbx_call_status_base()` the fallback. A company's dial plan lists the two only once it uses them
(status map, an extension's status, rule or greeting), so other companies' dial plans are byte-identical.

## SQL contract

048_feature_codes.sql

- `pbx_feature_settings(tenant_id PK, profile 'zenconnect'|'3cx', codes jsonb, operator_extension,
  status_map jsonb, version, updated_by, updated_at)`. `codes` holds overrides only:
  `{"<key>": "<code>"}` changes a code and `{"<key>": null}` turns it off. FORCE RLS on
  `app_current_tenant()`. zen_app has ALL. zen_pbx_provisioner and zen_definer have SELECT.
- `pbx_feature_codes_v` (security_invoker) has one row per company and feature: tenant_id, profile,
  key, kind, code (NULL = off), operator_extension, status_map (merged), version. version 0 means
  there is no row, so the provisioner keeps the built-in plan.
- `pbx_feature_codes_check(tenant, profile, codes, operator_extension, status_map)` returns
  `(key, code, problem, detail)` and is empty when the proposal is valid. The problems are:
  - `unknown_feature`, `bad_code`.
  - `overlap`: two codes can match the same dialled string. detail has the sample string.
  - `number_in_use`: an extension, ring group, paging group, queue or IVR number matches.
  - `system_number`: matches 9196, 9300, 30xx, 80xx, 70xx while park_auto is on, or the internal
    `*99<ext>` voicemail target.
  - `emergency_number`: the code could swallow an emergency number.
  - `unknown_operator`, `bad_status_map`.
- Trigger `pbx_feature_settings_guard` runs the same check on every insert or update. It raises
  SQLSTATE 23514 with constraint `pbx_feature_codes_valid`, and DETAIL is the problems as JSON.
  It bumps version.
- Trigger `pbx_feature_number_guard` runs on sip_subscribers, ring_groups, paging_groups,
  acd_queues and ivr_numbers (when that table exists). It refuses a new number that a feature code
  of that company would swallow, with SQLSTATE 23505 and constraint `zc_feature_code_number`.
  ivr-studio and the ACD API map this to 409 `number_in_use`.
- Both guards take `pg_advisory_xact_lock(hashtextextended('zc_feature_codes:'||tenant_id, 0))`,
  so two concurrent saves can't pass the check together.

049_feature_code_runtime.sql

- `cdrs.billing_code text` is filled from the channel variable `zc_billing_code` (cdr_pg_csv).
- `pbx_feature_set_status(tenant, extension, status) RETURNS integer` is SECURITY DEFINER, and
  EXECUTE is granted only to zen_pbx_provisioner. It sets extension_settings.manual_status, clears
  status_until, bumps version and returns it. It returns NULL for an unknown extension.
- `pbx_hotdesk_sessions(tenant_id, desk_subscriber_id PK, user_subscriber_id UNIQUE, started_at)`
  has FORCE RLS. zen_pbx_provisioner has ALL. zen_app has SELECT and DELETE (log a desk out).

056_conference_access.sql

- `pbx_feature_catalogue()` and `pbx_feature_code_format_ok()` are replaced to add `conference_access`
  (digits allowed, like voicemail_access). 048's checks and guards apply to it unchanged:
  - 7000 is refused as `system_number` while park_auto (`*70`, orbits 7001-7099) is on.
  - An extension, group, queue or IVR number 7000 is refused while it is the access number.
  - The 3CX slot codes `*0` and `*1` can never overlap a digit-only code.
- Companies already on the 3CX set whose 7000 is taken get `{"conference_access": null}` added to their
  overrides, so the migration never fails.
- `pbx_conference_rooms` has FORCE RLS. zen_app has ALL, zen_pbx_provisioner has SELECT. Its columns:
  - id, tenant_id, room (3-8 digits, unique per company), name.
  - organizer_pin_hash: NOT NULL.
  - participant_pin_hash: NULL means participants press # alone.
  - max_members (2-100), end_with_organizer, enabled, version.
  - allow_dial_out: `CHECK (NOT allow_dial_out)`.
- PIN hashes have the format `scrypt$16384$8$1$<salt b64>$<key b64>`, with a 16-byte salt and a 32-byte key.
  web-admin writes them (lib/pin-hash.ts) and pbx-control checks them (featurecodes.scrypt_ok).

057_voicemail_policy.sql

- `pbx_voicemail_policy(tenant_id PK, operator_transfer, mailbox_limit_mb, retention_days, purge_enabled,
  purge_enabled_at, purge_enabled_by, version, updated_by, updated_at)` has FORCE RLS. zen_app has ALL,
  zen_pbx_provisioner has SELECT.
  - Defaults: operator_transfer true, 5120 MB, 30 days, purge off.
  - With no row, a company keeps today's behaviour: no quota, no operator key, nothing deleted.
- Trigger `pbx_voicemail_policy_guard`:
  - Turning purge on needs `purge_enabled_by`. Without it, it raises 23514 with constraint
    `pbx_voicemail_purge_activation`.
  - It stamps `purge_enabled_at`, and keeps both values while purge stays on.
  - Turning purge off clears both values.
- `pbx_voicemail_retention_runs` has one row per pass. mode is `report` or `purge`, and there is a CHECK
  that a report never deleted anything. zen_pbx_provisioner writes it and zen_app reads it.
- The minimum message length is 2 seconds. It is set appliance-wide in the FreeSWITCH image
  (voicemail profile `min-record-len`), because FreeSWITCH has no per-company value.

## Console API (web-admin, tenant_admin; GET also supervisor)

- `GET /api/v1/tenants/{tid}/feature-codes` returns the profile, version, operator_extension,
  status_map, overrides, `features[] {key, kind, label, code, defaults, overridden}` and
  hotdesk_sessions.
- `POST .../feature-codes/check` takes the same body as PUT and does a dry run. It returns
  `{ok, errors, problems, codes}`.
- `PUT .../feature-codes` takes `{profile, codes, operator_extension, status_map, version?}`.
  - A stale version gives 409 `version_conflict`.
  - Any problem gives 422 with fields such as `codes.<key>`.
  - On success it writes the audit entry `feature_codes.updated` and publishes
    `zc.<tid>.pbx.routing.updated {what: "feature_codes"}`.
- `DELETE .../feature-codes` goes back to the ZenConnect set.
- `DELETE .../feature-codes/hotdesk/{desk_subscriber_id}` logs a desk out. FreeSWITCH picks this
  up within 30 s.

- `GET|POST /api/v1/tenants/{tid}/conference-rooms` and `PATCH|DELETE .../conference-rooms/{id}`:
  - GET returns `{access_code, items}`.
  - PINs are write-only. The organizer PIN is required (6-10 digits) and the participant PIN is
    optional (4-10).
  - Weak PINs are refused: one repeated digit, a straight run, a PIN containing the room number, or
    organizer = participant.
  - A duplicate room gives 409 `room_in_use`.
- `GET|PUT|DELETE /api/v1/tenants/{tid}/voicemail-policy` and `POST .../voicemail-policy/run`:
  - Turning purge on needs `confirm_purge: "DELETE OLD VOICEMAIL"`. Without it the answer is 422 on
    `confirm_purge`.
  - Turning purge on and off writes the audit entries `voicemail_policy.purge_enabled` and
    `voicemail_policy.purge_disabled`.
  - `run` sends the NATS request `zc.<tid>.pbx.cmd.vm_retention_run` and returns the run.
  - PUT and DELETE publish `routing.updated {what: "voicemail_policy"}`.
- The console page is `/<company>/dial-codes` (DialCodesPage.tsx), with three sections: dial codes,
  conference rooms and voicemail.

## Dial plan (features.py) and runtime (pbx-control featurecodes.py)

- Voicemail, park, directed pickup, group pickup and operator are rendered with the company's
  codes. `*99<ext>` is always kept as `voicemail_deposit_system`, because IVR, groups and
  pbx-control send calls to it.
- Park slots use valet_park lot `zcslot_<domain>`, slots 0-9, with no timeout, so a parked call
  waits until someone takes it back or hangs up. Parking into a busy slot is refused with 486.
  Retrieving an empty slot plays the failure tone and hangs up.
- `*5<number>` sets `privacy full`, `origination_privacy=hide_name:hide_number` and the caller ID
  `Anonymous <anonymous>`, then continues as a normal call. Inside the company the From is anonymous;
  a trunk call still carries the company number the route sets, with `Privacy: id` for the carrier. An emergency number dialled with `*5` goes out without the code and is never
  hidden.
- `<number>**<code>` sets `zc_billing_code` (1-16 digits) and continues with `<number>`.
- Status, ACD login and logout, and hot desk login and logout park the caller in `zc_feature` and
  fire CUSTOM `zc::feature` with `zc_feature` and `zc_feature_arg`. pbx-control does the work, then
  sends the call to `zc_feature_ok` (a rising tone) or `zc_feature_failed` (a busy tone). If
  pbx-control doesn't answer within 15 s, the caller hears the failure tone.
  - status: calls pbx_feature_set_status, updates the zc_status hash at once and publishes
    `zc.<tid>.pbx.extension.updated`.
  - acd_login and acd_logout: sends a NATS request to `zc.<tid>.queue.cmd.agent_state`
    `{extension, state: available|logged_out, reason: "feature_code"}`. `pending: true` counts as
    success. not_found and agent_disabled count as failures.
  - hotdesk_login: `*77*<ext>` asks for that extension's voicemail PIN, which is compared in
    constant time. After 5 wrong PINs in 15 minutes the extension is locked. The PIN is cleared
    from the channel afterwards. Logging in replaces any earlier session of the desk or the person.
    FreeSWITCH hashes `zchd/<person>@dom` and `zchdr/<desk>@dom` are reconciled with the database
    every 30 s and when ESL reconnects.
  - While someone is logged in, the desk shows that person's number and name, calls to that person
    also ring the desk, and `voicemail_access` on the desk opens that person's mailbox.

- Conference access (`7000`):
  - The caller keys the room number and #, then the PIN and #. The dial plan sets
    `zc_feature=conference_join`, `zc_feature_arg=<room>` and `zc_conf_pin`, then parks in `zc_feature`.
  - pbx-control clears the PIN from the channel and reads the room.
    - The organizer PIN joins with flags `moderator`, or `moderator|endconf` when end_with_organizer is on.
    - The participant PIN, or # alone when the room has no participant PIN, joins with `wait-mod`. These
      callers hear music until the organizer joins.
  - pbx-control then sets `zc_conf_name=zcc-<room>-<domain>`, `zc_conf_role` and `zc_conf_flags`, and
    transfers the call to `zc_conference_enter`.
  - `zc_conference_enter` only accepts those exact flag sets and this company's conference names. It
    clears every `conference_auto_outcall_*` variable and then joins `${zc_conf_name}@default`.
  - It refuses:
    - an unknown room or a wrong PIN; 5 failures per room in 15 minutes lock that room's PIN entry.
    - a full room (`conference <name> count` reaches max_members).
    - a disabled room.
  - Callers from outside the company may join through an IVR or a DID, because the PIN protects the room.
- No dial-out:
  - The access path never calls `conference_set_auto_outcall`.
  - The conference keypad, the vanilla `default` caller-controls group, has no dial or transfer action.
  - Nothing in pbx-control sends `conference ... dial`.
  - The database refuses `allow_dial_out`.
- Voicemail policy:
  - `zc_vm_operator`, a continue extension before every voicemail entry, sets
    `vm_operator_extension=<operator> XML <domain>`. A caller who presses 9 during a greeting reaches the
    operator. The FreeSWITCH image pins `operator-key` to 9.
  - In the mailbox menu (6666 or `*98`), `bind_meta_app 9 a s transfer::<operator> XML <domain>` makes
    `*9` reach the operator. While it is bound, the star key alone needs pressing twice.
  - The directory gets `vm-disk-quota = mailbox_limit_mb * 1048576 / 16000` seconds on every mailbox.
    5 GB comes to 335544 s.
  - pbx-control `vmretention.py` runs once a day (`VM_RETENTION_S`), first 10 minutes after start, and on
    the `run` command.
    - For each mailbox of each company with a policy it runs `vm_list`.
    - It counts messages older than retention_days.
    - Only with purge on does it delete them, by id: `vm_delete <box>@<domain> <uuid>`. It never runs
      `vm_delete` without an id, because that empties the mailbox.
    - It deletes at most 5000 a pass, then writes a run row.

## Gaps (known, not done)

- device-provisioning still writes the ZenConnect codes (`*70`, `**`, `*98`) into phone configs and
  BLF keys. Park slots have no BLF.
- A hot-desked call keeps the desk extension's outbound permissions, call rules and DID. Only the
  caller ID number and name change. Ring groups, queues and departments don't ring the desk for
  the person, only direct calls do. Sessions never expire on their own.
- There is no billing-code allow-list or PIN per code. Any 1-16 digits are stored.
- The status digit map has no voice prompts. With no digit, the caller hears a tone and keys a
  digit.
- Some desk phones (Yealink) handle `*3x` or `*30`/`*31` codes on the phone itself. The phone's own
  feature codes must be turned off before the 3CX set works on them.
- The console page (`/<company>/dial-codes`) edits the code set, single codes and the operator. It
  does not edit the status digit map or log hot desks out (the API does).
- Conference: tones only, no voice prompts ("enter the room number"). There are no room schedules,
  recordings or PIN changes by phone. Moderator keypad controls are FreeSWITCH's defaults. The 30xx
  rooms without a PIN still work as before.
- Voicemail:
  - The 2-second minimum is appliance-wide.
  - The quota counts 8 kHz audio. Messages recorded from wideband (browser Opus) calls use more disk per
    second.
  - The operator key is 9 (FreeSWITCH profile, appliance-wide). In the menu it is `*9`.
  - A user deleting their own messages (Phone page) is not affected by the policy.
  - Deleting old messages has only been checked on new messages (none old enough) on real calls. Age
    and ids are covered by unit tests.
- `privacy`, `valet_info` slot checks and the read-PIN flow are checked by tests/phase1m_test.sh in
  the telephony workflow only. FreeSWITCH can't be built in the cloud sandbox.
