# Provisioning ACD queues (3CX queue parity)

How to create a ZenConnect queue that behaves like a 3CX call queue, and what
each part of the stack does with it. The design is ADR 0005 section 12;
the schema is migration `046_acd_queue_parity.sql`.

## Mapping from 3CX

| 3CX queue setting | ZenConnect field | Value for the usual 3CX queue |
|-------------------|------------------|-------------------------------|
| Polling strategy: Ring all | `strategy` | `ring_all` |
| Polling strategy: Round robin | `strategy` | `round_robin` |
| Polling strategy: Hunt (prioritised) | `strategy` | `hunt` |
| Polling strategy: Longest waiting | `strategy` | `longest_idle` |
| Agent order | `members` (array order) | agent ids, first = position 1 |
| Ring time | `ring_timeout_seconds` | `30` |
| Wrap-up time | `wrap_up_seconds` | `2` |
| Maximum queue wait time | `max_wait_seconds` | `300` |
| Destination if no answer | `overflow` | `{"type": "extension", "value": "1005"}` |
| SLA time (0 = off) | `sla_seconds` | `0` |
| Intro prompt | `intro_prompt` | recording name in IVR studio |
| Announce periodically | `comfort_prompt` + `comfort_interval_seconds` | name, `30` |
| Prompt language | `prompt_language` | `en` |
| Recording: off | `recording` | `off` |
| Recording: allow opt-out (press 3) | `recording` + `opt_out_digit` | `opt_out`, `3` |
| Recording: tenant default | `recording` | `policy` |
| Music on hold | (tenant hold music) | not set per queue |

## REST (ACD, audience `acd`, `/api/v1/tenants/{tid}`)

1. Upload the recordings in IVR studio
   (`PUT /api/v1/tenants/{tid}/ivr/prompts/{name}/{lang}`, WAV), or in the
   console under IVR > Recordings. The queue refers to them by name.
2. Create the agents (`POST /agents`, each with its extension).
3. Create the queue:

```http
POST /api/v1/tenants/{tid}/queues
{
  "name": "support",
  "display_name": "Support",
  "number": "8001",
  "channels": ["voice"],
  "strategy": "ring_all",
  "ring_timeout_seconds": 30,
  "wrap_up_seconds": 2,
  "max_wait_seconds": 300,
  "sla_seconds": 0,
  "overflow": {"type": "extension", "value": "1005"},
  "members": ["<agent 1001 id>", "<agent 1002 id>", "<agent 1003 id>"],
  "intro_prompt": "support_intro",
  "comfort_prompt": "still_waiting",
  "comfort_interval_seconds": 30,
  "prompt_language": "en",
  "recording": "opt_out",
  "opt_out_digit": "3"
}
```

A round robin queue with recording off is the same body with
`"strategy": "round_robin"` and `"recording": "off"`.

`PATCH /queues/{id}` takes any subset. Sending `members` replaces the list and
its order. Sending `""` for `intro_prompt` or `comfort_prompt` clears it;
`"overflow": null` clears the overflow.

Rules the API checks (`400 invalid` with a `field`):

- `strategy`: `longest_idle`, `fewest_answered`, `most_skilled`,
  `round_robin`, `hunt`, `ring_all`.
- `sla_seconds`: 0-3600 (0 turns the service level off).
- Prompt names: `^[a-z0-9][a-z0-9_-]{0,63}$`. `prompt_language`: `en`,
  `ar`, `en-GB` and similar.
- `comfort_interval_seconds`: 0-3600 (0 plays the comfort prompt once).
- `recording`: `policy`, `off`, `opt_out`. `opt_out_digit`: one digit 0-9.
- `members`: agent ids of this tenant, no duplicates.
- `number`: 8000-8099, unique per tenant. Once migration 044 from the IVR
  branch is deployed, a number already used by an IVR answers
  `409 number_in_use` too.

## What happens on a call

1. A caller dials 8001, or an IVR route node sends the call to `support`.
   `pbx-control` sends `queue.cmd.enqueue`; the reply has `media`, and
   `pbx-control` plays the intro over the hold music, then the comfort prompt
   every 30 s, and listens for the opt-out key.
2. `ring_all`: the ACD sends one `call.cmd.bridge` with `targets` for every
   available member. The first phone answered gets the call; the others stop
   ringing and their agents stay `available`.
   `round_robin`: one member at a time, next after the last one offered, in
   member order. `hunt`: always the first free member in order.
3. Nobody answers within 30 s: the caller is offered again (ring all after a
   2 s pause). An offer never rings past the 300 s limit.
4. At 300 s the caller goes to extension 1005 (`call.cmd.transfer`).
5. After the call the agent is in `wrap_up` for 2 s.
6. With `sla_seconds: 0` the answered event has `within_sla: null` and the
   wallboard service level is empty.
7. Recording: `off` refuses every `call.cmd.recording start` with
   `queue_no_record`. With `opt_out`, a caller who pressed 3 while waiting is
   refused with `caller_opted_out`.

## Files on the appliance

`pbx-provisioner` reads `acd_queue_prompts()` on each render and writes
`/zen/queue/prompts/<tid>/<lang>/<name>.wav` (FreeSWITCH sees
`/etc/freeswitch/zen/queue/prompts/...`), only when the sha256 changes, and
removes recordings no queue uses. If a queue's recording is missing in
`<lang>`, `pbx-control` tries the IVR prompt folder, then skips the prompt.

## NATS shapes

See ADR 0005 section 12 for the `call.cmd.bridge` `targets` array, the
enqueue reply `media` object and `call.cmd.queue_media`.

## Deploying

1. Apply `deploy/compose/migrations/046_acd_queue_parity.sql` (after 044-045
   from the IVR branch when both are deployed; 046 does not depend on them).
2. Rebuild `acd`, `pbx-control`, `pbx-provisioner` and `web-admin`.
3. Existing queues keep their strategy; their members get positions in
   agent id order, `recording` = `policy`, and no prompts.
