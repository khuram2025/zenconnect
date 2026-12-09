# Flow format `zenconnect.ivr/v1`

A flow is one JSON object: settings plus a list of nodes. Each node names the
nodes that follow it through *ports* (`next`, `on_failure`, menu options, AI
outcomes, condition branches). The generator writes it, the builder edits it,
the validator checks it, the simulator runs it, and the store keeps every
version. The JSON Schema is [`../schema/flow.v1.schema.json`](../schema/flow.v1.schema.json);
the TypeScript types are `src/flow/types.ts`.

```json
{
  "schema_version": "zenconnect.ivr/v1",
  "name": "Main line",
  "languages": ["en", "ar"],
  "default_language": "en",
  "start": "answer",
  "emergency": { "pack": "ae", "numbers": ["999", "998", "997", "112"], "destination": "999" },
  "schedules": {
    "business_hours": { "timezone": "Asia/Dubai", "weekly": [{ "days": ["sun", "mon", "tue", "wed", "thu"], "open": "08:00", "close": "17:00" }] }
  },
  "variables": { "customer": { "description": "CRM record" } },
  "nodes": [
    { "id": "answer", "type": "answer", "next": "menu" },
    {
      "id": "menu", "type": "collect_dtmf", "mode": "menu",
      "prompt": { "say": { "en": "For sales press 1.", "ar": "للمبيعات اضغط 1." } },
      "min_digits": 1, "max_digits": 1, "timeout_ms": 5000, "max_attempts": 3,
      "options": { "1": { "next": "sales" } },
      "on_failure": "bye"
    },
    { "id": "sales", "type": "route", "target": { "kind": "queue", "queue": "sales" }, "timeout_s": 300, "on_failure": "bye" },
    { "id": "bye", "type": "hangup" }
  ],
  "tests": [
    { "name": "Sales", "scenario": { "events": [{ "dtmf": "1" }] }, "expect": { "outcome": "routed", "target": "queue:sales" } }
  ]
}
```

## Nodes

| Type | Fields | Ports |
|------|--------|-------|
| `answer` | | `next` |
| `play` | `prompt` | `next` |
| `collect_dtmf` | `mode` (`menu`/`input`), `prompt`, `retry_prompt?`, `no_input_prompt?`, `invalid_prompt?`, `min_digits`, `max_digits`, `timeout_ms` (1000-60000), `inter_digit_timeout_ms?` (default 2000), `terminator?`, `max_attempts`, `max_no_input?`, `max_invalid?` (1-5), `save_as?`, `pattern?`, `sensitive?`, `direct_dial?` (menu only) | menu: `options{digits: {next, set?}}`, `direct_dial.on_failure`; input: `next`; both: `on_no_input?`, `on_invalid?`, `on_failure` |
| `condition` | `branches[{when}]` | `branches[].next`, `else` |
| `route` | `target` (`{kind: queue, queue}` where `queue` is the queue name or its 80xx number, `{kind: extension, extension}` or `{kind: voicemail, extension}`), `timeout_s`, `priority?` (0-9), `required_skills?` (e.g. `["lang_ar"]`, queues only), `intent?`, `timeout_target?` (`{kind: extension\|voicemail, extension}`, queues only), `use_queue_overflow?` (queues only) | success leaves the flow; `on_failure` |
| `ai_agent` | `agent` (profile id), `instructions?`, `language?`, `max_turns`, `timeout_s`, `inputs?`, `outputs?` | `outcomes{name: node}`, `on_error` |
| `http_tool` | `method`, `url`, `headers?`, `body?`, `timeout_ms`, `save_as?` | `next` (2xx), `on_error` |
| `transfer` | `to` (E.164, an internal number such as another IVR number, or `sip:`), `timeout_s` | success leaves the flow; `on_failure` |
| `hangup` | `reason?` | none |

Every node may also carry `label` and `ui {x, y}` (canvas position; ignored by
everything except the builder and the diff).

- **Prompts** are `{"say": {"en": "...", "ar": "..."}}` or `{"audio": {...}}`,
  with an entry for every flow language. Text may use `{{variable}}` or
  `{{variable.field}}`.
- **Retries** are built into `collect_dtmf`: silence for `timeout_ms` is a
  no-input try, a key that is not an option (or only the terminator) is an
  invalid try. Each re-prompt plays `no_input_prompt` / `invalid_prompt` (else
  `retry_prompt`) first. Tries end at `max_attempts`, or earlier at
  `max_no_input` / `max_invalid`; the call then goes to `on_no_input` or
  `on_invalid` by the kind of the last try, else `on_failure`. Flows never need
  hand-made retry loops.
- **Announcement-only menus** (3CX IVRs without keys): a menu with no `options`
  is allowed when it has `on_no_input`, e.g. `timeout_ms: 1000`,
  `on_no_input` -> a hangup or a `transfer` to another IVR number, and
  `on_invalid` -> the menu itself so any key replays the announcement.
- **Queues**: by default the call comes back into the flow at `on_failure` when
  `timeout_s` runs out in the queue. `timeout_target` sends it to an extension
  or mailbox instead; `use_queue_overflow: true` leaves it to the queue's own
  overflow (and a full or closed queue uses that overflow too).
- **IVR numbers**: a flow can be dialled on 4-digit internal numbers, including
  inside the queue range 8000-8099, see `docs/ivr-numbers.md` at the repository
  root. Each number may start the flow at its own node and language; the
  caller's language survives transfers between IVR numbers.
- **Menu options** can set variables, e.g. `{"next": "welcome", "set": {"language": "ar"}}`
  switches the call's language.
- **Conditions** are `{var, op, value}` (`eq`, `neq`, `in`, `exists`,
  `not_exists`, `gt`, `lt`, `matches`), `{schedule, is: open|closed|holiday}`, or
  `{all: [...]}`, `{any: [...]}`, `{not: ...}`. Dotted names read HTTP
  results: `{"var": "customer.tier", "op": "eq", "value": "vip"}`.
- **Built-in variables**: `caller_number`, `called_number`, `language`,
  `call_id`, `tenant_id`.
- **AI agents** end with one of their `outcomes`. The outcome `emergency` is
  reserved: the runtime sends it to the emergency destination.

- **Dialling an extension from a menu**: with `direct_dial: {timeout_s, on_failure}`,
  digits that are not a menu option and match `^[0-9]{3,6}$` ring that extension
  for `timeout_s` seconds, then go to `direct_dial.on_failure`. `max_digits` must
  be at least 3; after the first digit the runtime waits `inter_digit_timeout_ms`
  for the next one.
- **Voice**: optional top-level `voice: {"en": "...", "ar": "..."}` names the
  text-to-speech voice per language; the runtime uses it when it has that voice.
- **Recordings**: `prompt.audio.<lang>` is the name of a recording uploaded with
  `PUT .../ivr/prompts/{name}/{lang}` (WAV, 16-bit PCM mono, 8 or 16 kHz).

## Schedules

`schedules.<name>` is the business hours a `{schedule, is}` condition checks:

```json
"business_hours": {
  "timezone": "Asia/Dubai",
  "weekly": [
    { "days": ["mon", "tue", "wed", "thu", "fri"], "open": "08:00", "close": "13:00" },
    { "days": ["mon", "tue", "wed", "thu", "fri"], "open": "14:00", "close": "17:00" }
  ],
  "holidays": [
    { "name": "National Day", "date": "2026-12-02", "end_date": "2026-12-03" },
    { "name": "New Year's Eve", "date": "2026-12-31", "hours": [{ "open": "08:00", "close": "12:00" }] },
    { "name": "New Year's Day", "date": "2027-01-01", "recurring": "yearly" }
  ],
  "override": { "mode": "closed", "until": "2026-12-08T06:00:00Z", "reason": "Storm" },
  "ref": "6f0c...", "ref_name": "Head office hours"
}
```

- `weekly`: opening windows; several per day give breaks. Overnight hours are two windows.
- `holidays`: `date`..`end_date` (inclusive) is closed, or open only in `hours`
  (a half day). `recurring: "yearly"` repeats on the same month and day (a range may cross the new year).
- `closed_dates`: older form of an all-day holiday.
- `override`: a manual switch ("closed now", "open late", emergency) that beats
  hours and holidays from `from` (optional) until `until` (RFC 3339), or until
  it is removed. An IVR number can carry its own override with the same shape,
  which wins for calls on that number.
- `ref`: the id of a **shared schedule** (`/ivr/schedules`). Its hours, holidays
  and override are used at call time, so a holiday or the override switch takes
  effect without republishing. The other fields are a snapshot taken when the
  version was saved.

Evaluation, in the schedule's time zone, first match wins:

1. an active override (now >= `from` if given, and no `until` or now < `until`): its `mode`; an IVR number's own override is checked first
2. a holiday covering today: `open` inside one of its `hours`, otherwise `holiday`
3. today in `closed_dates`: `holiday`
4. a weekly window containing now: `open`, otherwise `closed`

`{schedule, is: "closed"}` is true for both `closed` and `holiday`;
`is: "holiday"` only for `holiday`; `is: "open"` only for `open`.

## Running a flow (call runtime)

The runtime runs the **published** version with shared schedules inlined:

- SQL `ivr_published_flow(flow_id uuid) -> jsonb` (migration 018; granted to
  `zen_app` under RLS and to `zen_pbx_provisioner` for every tenant), or
- HTTP `GET /api/v1/tenants/{tid}/ivr/flows/{id}/runtime`.

Both return `{tenant_id, flow_id, version, published_at, definition, prompts}`
(`prompts` = `[{name, language, sha256}]` of uploaded recordings the flow uses)
or nothing when no version is published. Reload on
`zc.<tid>.ivr.flow.published`, `zc.<tid>.ivr.schedule.updated` and
`zc.<tid>.ivr.prompt.updated|deleted`.

## Binding to the ACD (ADR 0005)

A `route` to a queue becomes a `zc.<tid>.queue.cmd.enqueue` request:
`queue_name` = `target.queue`, `priority`, `required_skills`, `intent`,
`language` from the call's `language` variable, `max_wait_seconds` =
`timeout_s`, and `on_timeout` = `{"type": "ivr", "value": "<flow_id>:<on_failure>"}`.
Replies `unknown_queue`, `queue_disabled` and `queue_full` also take `on_failure`.

## Emergency bypass

`emergency.numbers` must contain every number from the tenant's country rules
pack. At runtime, dialling one of them at any prompt goes straight to
`emergency.destination`, whatever node the call is in. Generators cannot change
this block; the service writes the tenant's pack over it.

## Tests

`tests[]` are scripted calls. `scenario.events` are consumed in order:

| Event | Meaning |
|-------|---------|
| `{"dtmf": "1"}` | caller presses keys (a trailing terminator is stripped) |
| `{"no_input": true}` | caller is silent until the timeout |
| `{"agent_outcome": "resolved", "set": {...}}` | AI agent finishes with this outcome |
| `{"agent_error": true}` | AI agent fails |
| `{"http_status": 200, "body": {...}}` / `{"http_error": "timeout"}` | result of the next HTTP node |
| `{"route_result": "answered" \| "failed"}` | queue, extension or transfer result (default answered) |

`scenario.now` (RFC 3339) drives schedules; `scenario.schedules`
(`{"business_hours": "closed"}`) forces a schedule's state instead, which keeps
tests of shared schedules stable when the hours change; `scenario.language` and
`scenario.vars` preset variables. `expect` may check `outcome` (`hangup`,
`routed`, `transferred`, `emergency`), `end_node`, `target`
(`queue:<name>`, `extension:<n>` or the number) and `visits`.

## Versioning

Additive, optional fields keep `v1`. Removing or changing a field's meaning
needs `zenconnect.ivr/v2` and a converter, so stored versions stay readable.
