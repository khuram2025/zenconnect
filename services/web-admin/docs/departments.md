# Departments, ring groups and paging groups

Migrations 033 (departments, members, view `department_extensions`) and 034 (ring and paging
groups). web-admin writes; pbx-provisioner (`services/pbx-provisioner/groups.py`) renders the dial
plan; the call rules thread keys outbound rules, permission profiles and quotas on `departments.id`
(`department_call_policy`, 031). Console: `/<company>/departments`.

## Model

- **Department**: name, optional parent (sub-departments), colour, prompt language, office hours
  (`always` | `schedule` = an `ivr_schedules` row | `parent`), receptionist extension
  (`operator_extension`), `closed_dest` / `holiday_dest`, `pickup_enabled`, `publish_presence`,
  `record_calls`, `caller_id_e164`, `rights`.
- **Member** roles: `manager`, `supervisor`, `receptionist`, `member`. A person may be in several
  departments; where one department must be picked (*8, 0, caller ID) the first by name wins.
- **Rights** per role (missing role = defaults): `view_members`, `view_presence`,
  `view_call_history`, `listen_recordings`, `view_reports`, `monitor_calls`, `manage_members`,
  `manage_groups`, `edit_settings`. Defaults: manager all; supervisor all but manage_members and
  edit_settings; receptionist view_members/presence/call_history; member view_members/presence.
  Company admins can do everything; only they rename, move, delete, change rights or appoint
  managers. Other services read rights from `departments.rights` + `department_members.role`
  (`GET /tenants/{tid}/departments/mine` returns them for the signed-in user).
- **Dest**: `{"type": "voicemail|extension|ring_group|queue|external|operator|hangup", "value"?}`.
  `operator` = the department's receptionist.

## Ring groups

`ring_all` (all members ring for `ring_seconds`), `hunt` (in order, `ring_seconds` each, `rounds`
times), `round_robin` (like hunt, starting one member further each call; FreeSWITCH hash
`<domain>-zcrr/<number>`). Members: extensions or outside numbers (dialled through the outbound
routes). Office hours: `always`, `department`, or `schedule`. When closed: the group's
`closed_dest`, else the department's, else the receptionist's voicemail, else hang up. Holidays:
`holiday_dest`, then the closed rules. Optional caller-name prefix and music while ringing.

A member leg is skipped while pbx-control's hash `zc_rg/<ext>@<domain>` is `0` (status, office
hours, the per-status `ring_groups` flag of extension_settings). CDR `route_tag`:
`ring_group_<n>`, `ring_group_<n>_closed`, `ring_group_<n>_holiday`.

## Phone features

- `*8`: pick up a call ringing any member of the caller's department (pickup enabled).
- `0`: the caller's department receptionist.
- Paging group number: `page` = members' phones auto-answer muted (one-way), `intercom` = two-way.
  `Call-Info: <sip:domain>;answer-after=0`; the caller's own phone is skipped; `max_seconds` cap;
  `allowed_callers` anyone | department | members (others get 403).
- `record_calls` on a department records its members' extensions.

Numbers: 3-6 digits, never an extension, another group, 30xx, 70xx, 80xx, 9196 or 9300.

## API

`/api/v1/tenants/{tid}/departments` (GET, POST), `/departments/mine`, `/departments/{id}` (GET,
PATCH, DELETE), `/departments/{id}/members` (POST `{user_ids, role}`), `/members/{uid}` (PATCH
`{role}`, DELETE), `/ring-groups` (+ `?department_id=`), `/ring-groups/{id}` (GET, PATCH, DELETE),
`/ring-groups/{id}/preview?at=`, `/paging-groups`, `/paging-groups/{id}`,
`/group-numbers/check?number=`. Every change publishes `zc.<tid>.pbx.group.updated`
`{kind: department|ring_group|paging_group, action, id, ...}`; pbx-provisioner re-renders.

## Tests

`server/test/departments.test.ts`, `services/pbx-provisioner/tests/test_groups.py`,
`tests/phase1g_test.sh` (real SIPp calls; telephony workflow). Office hours in the dial plan can be
faked with the FreeSWITCH global `zc_fake_now` = `YYYY-MM-DD|Ddd|HHMM`.
