# Per-company feature codes (migrations 048, 049)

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
- There is no console page yet, only the API.
- `privacy`, `valet_info` slot checks and the read-PIN flow are checked by tests/phase1m_test.sh in
  the telephony workflow only. FreeSWITCH can't be built in the cloud sandbox.
