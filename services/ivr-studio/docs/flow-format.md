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
| `collect_dtmf` | `mode` (`menu`/`input`), `prompt`, `retry_prompt?`, `min_digits`, `max_digits`, `timeout_ms`, `terminator?`, `max_attempts`, `save_as?`, `pattern?`, `sensitive?` | menu: `options{digits: {next, set?}}`; input: `next`; both: `on_failure` |
| `condition` | `branches[{when}]` | `branches[].next`, `else` |
| `route` | `target` (`{kind: queue, queue}` or `{kind: extension, extension}`), `timeout_s`, `priority?` (0-9), `required_skills?` (e.g. `["lang_ar"]`, queues only), `intent?` | success leaves the flow; `on_failure` |
| `ai_agent` | `agent` (profile id), `instructions?`, `language?`, `max_turns`, `timeout_s`, `inputs?`, `outputs?` | `outcomes{name: node}`, `on_error` |
| `http_tool` | `method`, `url`, `headers?`, `body?`, `timeout_ms`, `save_as?` | `next` (2xx), `on_error` |
| `transfer` | `to` (E.164 or `sip:`), `timeout_s` | success leaves the flow; `on_failure` |
| `hangup` | `reason?` | none |

Every node may also carry `label` and `ui {x, y}` (canvas position; ignored by
everything except the builder and the diff).

- **Prompts** are `{"say": {"en": "...", "ar": "..."}}` or `{"audio": {...}}`,
  with an entry for every flow language. Text may use `{{variable}}` or
  `{{variable.field}}`.
- **Retries** are built into `collect_dtmf`: silence or invalid input
  re-prompts (with `retry_prompt` first) up to `max_attempts`, then
  `on_failure`. Flows never need hand-made retry loops.
- **Menu options** can set variables, e.g. `{"next": "welcome", "set": {"language": "ar"}}`
  switches the call's language.
- **Conditions** are `{var, op, value}` (`eq`, `neq`, `in`, `exists`,
  `not_exists`, `gt`, `lt`, `matches`), `{schedule, is: open|closed}`, or
  `{all: [...]}`, `{any: [...]}`, `{not: ...}`. Dotted names read HTTP
  results: `{"var": "customer.tier", "op": "eq", "value": "vip"}`.
- **Built-in variables**: `caller_number`, `called_number`, `language`,
  `call_id`, `tenant_id`.
- **AI agents** end with one of their `outcomes`. The outcome `emergency` is
  reserved: the runtime sends it to the emergency destination.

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

`scenario.now` (RFC 3339) drives schedules; `scenario.language` and
`scenario.vars` preset variables. `expect` may check `outcome` (`hangup`,
`routed`, `transferred`, `emergency`), `end_node`, `target`
(`queue:<name>`, `extension:<n>` or the number) and `visits`.

## Versioning

Additive, optional fields keep `v1`. Removing or changing a field's meaning
needs `zenconnect.ivr/v2` and a converter, so stored versions stay readable.
