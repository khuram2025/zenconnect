# User and extension settings (migration 023)

The console's user editor (`/<company>/users/<id>`) keeps profile fields on the person (`web_users`)
and call handling on the extension (`extension_settings`), so a phone with no user still has
forwarding and voicemail. web-admin writes both under RLS as `zen_app`; the phone system reads
`extension_settings` (and `web_users.mobile`, column grant only) as `zen_pbx_provisioner`.

Plan and comparison with 3CX, Genesys, Teams, RingCentral and Zoom: the "ZenConnect user settings
plan" doc linked from the PR.

## API

- `GET /api/v1/tenants/{tid}/users/{id}`, `PATCH` takes `first_name`, `last_name`, `mobile` (E.164),
  `language` (BCP 47), `time_zone` (IANA); `null` clears a field.
- `GET /api/v1/tenants/{tid}/extensions/{id}/settings` returns every field with defaults filled in.
- `PUT` the same path with any subset. `forwarding` statuses that are sent replace the stored ones;
  statuses not sent stay. Every save bumps `version`.

## Event

`zc.<tid>.pbx.extension.updated` with `data = {extension, domain, settings_version, actor_user_id}`.
On it, the phone system re-reads the extension's row and rebuilds its dial plan.

## Settings

| Field | Default | Meaning |
| --- | --- | --- |
| `ring_seconds` | 30 | 5-120, then the `no_answer` rule |
| `call_waiting` | true | false = a second call follows the `busy` rule |
| `manual_status` | `auto` | `auto` (team-chat status; DND there = DND for calls, else available), `available`, `away`, `dnd`, `out_of_office`, `lunch`, `business_trip` (063) |
| `status_until` | null | back to `auto` after this time |
| `forwarding` | see below | rules per status |
| `voicemail_enabled` | true | false = calls that would reach voicemail get a busy tone |
| `voicemail_email` | `off` | `off`, `notify`, `attach`, `attach_delete` (to the user's e-mail) |
| `voicemail_play_caller_id` | true | announce caller and time before each message |
| `apps_allowed` | true | may sign in to web/desktop/Chrome/mobile apps with the extension |
| `external_calls` | true | false = internal and emergency calls only |
| `missed_call_email` | false | e-mail the user on each missed call |
| `hidden` | false | left out of the directory and team lists |

### Forwarding

```json
{
  "available":     { "ring": true,  "no_answer": Dest, "busy": Dest, "offline": Dest, "log_out_queues": false, "ring_groups": true },
  "away":          { "ring": true,  ...,                                               "log_out_queues": true,  "ring_groups": false },
  "dnd":           { "ring": false, ... },
  "out_of_office": { "ring": false, ... }
}
```

`Dest = {"type": T, "value"?: string, "internal"?: Dest}`. When `internal` is present, calls from
other extensions go there instead. `ring: false` = don't ring, send every call to `no_answer`.
A missing status or case means voicemail.

| type | value |
| --- | --- |
| `voicemail` | optional: another extension's box |
| `extension` | extension number (checked to exist) |
| `mobile` | none; the linked user's `web_users.mobile` (must be set) |
| `external` | number, `+` and 3-15 digits; dialled with the company's dialling rules |
| `queue` | queue number |
| `ivr` | IVR id |
| `busy` | none; busy tone and hang up |

`lunch` and `business_trip` (migration 063): without a rule of their own, `forwarding.lunch` is the
extension's `available` rule and `forwarding.business_trip` its `out_of_office` rule (stored fields of
their own are merged over it). `PUT` drops a lunch / business trip rule that adds nothing (`{}` means
"same as"), and reads return `forwarding_own: {lunch, business_trip}`. Greetings fall back the same
way (lunch -> available -> default). `after_hours_status` keeps its three values.

Which status applies: `manual_status` if not `auto`, else the user's collab status (`dnd` -> dnd,
`away` -> away, anything else -> available). Office-hours schedules come later (P1).

## Voicemail PIN and greetings (migration 024)

- `PUT .../settings` takes `vm_pin` (4-10 digits, `null` removes it). Reads only return `has_vm_pin`;
  the audit log says "changed"/"removed", never the digits. Stored in `extension_settings.vm_pin`
  for the phone system (FreeSWITCH needs the PIN itself).
- `GET .../extensions/{id}/greetings` lists `{kind, duration_ms, sample_rate, sha256, updated_at}`.
- `PUT .../greetings/{kind}` with `{audio_base64}`: WAV, 16-bit PCM, mono, 8 or 16 kHz, up to 5 MB
  (the console converts any recording or upload to 16 kHz). `GET` returns `audio/wav`; `DELETE` removes it.
- `kind`: `default` (any status without its own), `available`, `away`, `dnd`, `out_of_office`, `lunch`, `business_trip`, `busy`
  (caller reached voicemail because the extension was busy).
- Every greeting change bumps `extension_settings.greetings_version`, and `pbx.extension.updated`
  carries `greetings_version` next to `settings_version`.
- Voicemail and missed-call e-mail go to the linked user's `web_users.email` (column grant for
  `zen_pbx_provisioner`), sent with the appliance's `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
  `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TLS` (`starttls|tls|none`); empty `SMTP_HOST` = no e-mail.

## Office hours and automatic status (migration 025)

| Field | Default | Meaning |
| --- | --- | --- |
| `hours_mode` | `none` | `none` = always in hours; `company` = the `ivr_schedules` row in `schedule_id` (holidays and override included); `own` = `own_hours` |
| `schedule_id` | null | required for `company`; set to null if that schedule is deleted |
| `own_hours` | `[]` | `[{days: [mon..sun], open: "HH:MM", close: "HH:MM"}]`, several windows give breaks |
| `own_timezone` | null | zone for `own_hours`; filled with the user's time zone (else UTC) on save |
| `after_hours_status` | `out_of_office` | `away`, `dnd` or `out_of_office`: the status outside hours |
| `block_outbound_after_hours` | false | outside hours only internal and emergency calls |

Schedules are evaluated like IVR schedules (`services/ivr-studio/docs/flow-format.md`, "Schedules").

### Which status applies (first match wins)

1. `manual_status` is not `auto` and `status_until` is empty or still ahead.
2. The linked user's collab status (`collab_profiles.status`, while its `status_until` is ahead or empty):
   `dnd` -> dnd, `away` -> away (other values fall through).
3. Outside office hours (`closed` or `holiday`) -> `after_hours_status`.
4. `available`.

Then: `forwarding[status].ring` false -> straight to `no_answer`; otherwise ring `ring_seconds`, then
`no_answer`/`busy`/`offline`; `internal` overrides for callers on another extension; a voicemail
destination with `voicemail_enabled` false becomes a busy tone.

`POST /tenants/{tid}/extensions/{id}/settings/preview {at?, caller: internal|external, outcome:
no_answer|busy|offline, settings?}` runs exactly these rules (with optional unsaved settings) and
returns `{status, reason, rings, ring_seconds, destination, steps, office_hours}`. The console's
"Test the rules" card uses it; the phone system can use it as a reference implementation.

## Bulk import and export (CSV)

`GET /tenants/{tid}/users/export.csv` and `POST /tenants/{tid}/users/import {csv, dry_run}` (tenant
admins). Columns: `email, display_name, first_name, last_name, mobile, language, time_zone, roles,
extension, ring_seconds, voicemail_email, disabled`. Only `email` is required; users are matched by
e-mail, empty cells leave a value unchanged. Roles are separated by `;` (`admin` = tenant_admin). An
extension number that does not exist yet is created (random SIP password, not returned; reset it on
the extension). `ring_seconds` and `voicemail_email` go to `extension_settings`. Export puts `'`
before cells starting with `= + - @` so spreadsheets do not run them as formulas; import removes it.
Applying is all-or-nothing; new users' first passwords are returned once. Every applied import
publishes `pbx.extension.created` / `pbx.extension.updated` for the extensions it touched.

## Copy settings to other extensions

`POST /tenants/{tid}/extensions/{id}/settings/copy {to: [extension ids], sections: [...]}` copies
`call_handling` (ring_seconds, call_waiting, forwarding), `voicemail` (voicemail_enabled,
voicemail_email, voicemail_play_caller_id), `office_hours` (hours_* and schedule fields) and
`options` (apps_allowed, external_calls, missed_call_email, hidden). Status, PIN and greetings are
never copied. Each target is validated like a normal save (e.g. forwarding to a mobile needs that
user's mobile); one failure saves nothing. Each changed extension gets `pbx.extension.updated`;
audit action `pbx.extension_settings_copied` with `from_extension` and `sections`.
