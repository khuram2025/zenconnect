# IVR numbers: provisioning contract (3CX-style IVRs inside 8000-8099)

Migration `044_ivr_numbers.sql`. Owner: ivr-studio (API, flow format), pbx-provisioner (dial plan),
pbx-control (runtime). Tests: `tests/ivr_numbers_db_test.sh` (SQL), `services/ivr-studio/test/ivr-numbers.test.ts`
(API, validator, simulator), `services/pbx-control/test_ivr.py` (runtime on a fake event socket),
`services/pbx-provisioner/tests/test_ivr_numbers.py` (dial plan), `tests/phase1l_test.sh` (real SIP calls).

A 3CX migration has IVRs on arbitrary 4-digit numbers, some of them inside the range ZenConnect uses for ACD
queues (8000-8099). An **IVR number** is a 4-digit internal number that runs a published IVR flow, optionally
from one of its nodes and in one language. IVR numbers and queues share one number space per company.

## 1. Dial precedence (what a dialled number reaches)

Tenant dial plan, first match wins (`services/pbx-provisioner/render.py`, `dialplan_xml`):

1. setup entries (caller, directory; they `continue`)
2. emergency numbers of the company
3. `*8` department pickup, `0` department operator
4. `zen_clock`, echo `9196`, `*98` voicemail, `*99<ext>` mailbox, `*70` park
5. park slots `70xx`, `**<ext>` intercept, conference rooms `30xx`
6. **IVR numbers** (`ivr_number_<NNNN>`, exact match)
7. **ACD queues**: every remaining `8000-8099` (`acd_queue`; pbx-control enqueues by queue number)
8. internal `zc_*` helpers, `9300`
9. legacy ring groups and time conditions, then department / ring / paging groups, pickup
10. extensions (`local_extension`, `zx_<ext>`)
11. outbound rules and policy, then `not_found`

Before 044 every `80xx` went to the ACD, so an IVR could not sit there. An IVR number renders above the queue
catch-all; anything above it in the list still wins, and the renderer leaves out (with an XML comment) an IVR
number that clashes with an extension, a legacy ring group or a time condition. The database stops the clash in
the first place (section 3).

## 2. Table `ivr_numbers`

| column | type | notes |
|---|---|---|
| `id` | uuid PK | |
| `tenant_id` | uuid | FK `tenants`, cascade |
| `number` | text | exactly 4 digits; UNIQUE (`tenant_id`, `number`) |
| `flow_id` | uuid | FK (`tenant_id`, `flow_id`) -> `ivr_flows` (deleting a flow that has numbers fails) |
| `start_node` | text null | node id to start at; null = the flow's `start` |
| `language` | text null | e.g. `en`, `ar`; null = keep the caller's current language, else the flow default |
| `name` | text | 1-120 characters |
| `enabled` | bool | default true; disabled numbers answer "not available" |
| `schedule_override` | jsonb null | `{mode: open\|closed\|holiday, from?, until?, reason?, set_by?, set_at?}` |
| `created_by`, `updated_by`, `created_at`, `updated_at` | | |

FORCE row-level security on `tenant_id` (`app_current_tenant()`); `zen_app` reads and writes, `zen_pbx_provisioner`
reads all tenants. An unpublished flow renders as "not available" (`zc_ivr_unavailable`) until it is published.

## 3. One number space per company

Trigger `zc_dial_number_guard` (BEFORE INSERT / UPDATE of the number) on `ivr_numbers`, `acd_queues`,
`sip_subscribers` (extensions), `ring_groups` and `paging_groups` calls
`zc_dial_number_owner(tenant, number, kind)` under a per-number advisory lock:

- the number is used by another kind in the same company: SQLSTATE `23505`, constraint `zc_dial_number_unique`,
  message "number N is already used by a <kind> of this company", DETAIL = the owner kind
  (`extension`, `queue`, `ivr`, `ring_group`, `paging_group`). Duplicates of the same kind are left to each table's
  own UNIQUE constraint, so upserts keep working.
- IVR numbers only: `30xx`, `70xx`, `9196`, `9300` and the company's emergency numbers
  (`tenant_dialing.emergency_numbers`) are refused with SQLSTATE `23514`, constraint `zc_dial_number_reserved`.

API mapping (ivr-studio, and the ACD for queues): `number_in_use` (409), `number_reserved` (409). A clash with one of the company's dial feature codes (migration 048, SQLSTATE 23505, constraint `zc_feature_code_number`) is also `number_in_use`.

## 4. REST API (ivr-studio, `/api/v1/tenants/{tid}/ivr`)

| method and path | role | body / result |
|---|---|---|
| `GET /numbers` | read | `{items: [number]}` with `flow_name`, `published`, `override_active` |
| `GET /numbers/{number}` | read | one number |
| `PUT /numbers/{number}` | publish | `{flow_id, start_node?, language?, name?, enabled?}`; 201 created / 200 replaced (the override is kept); `start_node` and `language` are checked against the published (else latest) version; a warning when the flow is unpublished |
| `DELETE /numbers/{number}` | publish | 204 |
| `PUT /numbers/{number}/override` | override | `{mode, from?, until?, reason?}`; `until` must be in the future and after `from` |
| `DELETE /numbers/{number}/override` | override | removes it |
| `DELETE /flows/{id}` | publish | 409 `flow_has_numbers` while numbers point at it |

Importer order: recordings (`PUT /prompts/{name}/{lang}`, WAV 8/16 kHz) -> shared schedules (`POST /schedules`) ->
flows (`POST /flows` with `definition`, then `POST /flows/{id}/publish`) -> numbers (`PUT /numbers/{n}`) ->
overrides. Writing the tables directly also works, but then nothing tells the provisioner (section 5) until its
next full render.

## 5. Events

`zc.<tid>.ivr.number.created|updated|deleted` (CloudEvents, ADR 0003): `{number, flow_id, enabled}`, override changes
`{number, flow_id, change: "override", override}`. pbx-provisioner listens on `zc.*.ivr.number.*` and re-renders the
tenant dial plan. Runtime events `zc.<tid>.ivr.call.started|node|ended` now carry `number` when the call came in on
an IVR number. pbx-provisioner writes the runtime file of **every** published flow (before 044 only flows that a DID
pointed at), so a flow reached only by an IVR number or a transfer runs too.

## 6. What the dial plan hands the runtime

`ivr_number_<N>` sets channel variables and transfers to `zc_ivr`:

| variable | value |
|---|---|
| `zc_ivr_number` | the IVR number |
| `zc_ivr_flow` | flow id |
| `zc_ivr_node` | `start_node`, or unset |
| `zc_ivr_language` | `language` when the number has one; otherwise left as it was, so a caller who chose Arabic keeps it across a transfer to another IVR number or a return from a queue |
| `zc_ivr_override` | `mode\|from\|until` of the number's override, or unset |

## 7. Flow fields used by 3CX imports (`zenconnect.ivr/v1`, see `services/ivr-studio/docs/flow-format.md`)

| 3CX setting | ZenConnect |
|---|---|
| IVR number | `ivr_numbers` row |
| menu prompt / invalid prompt / timeout prompt | `collect_dtmf.prompt`, `invalid_prompt`, `no_input_prompt` |
| timeout (seconds, up to 60) | `timeout_ms` 1000-60000 |
| repeat count | `max_attempts`; split limits `max_no_input`, `max_invalid` (1-5) |
| "if no input" / "if invalid input" destination | `on_no_input` / `on_invalid` (`on_failure` is the required fallback) |
| IVR with no keys (announcement) | menu without `options`, `on_no_input` set; `on_invalid` -> itself to repeat |
| key -> another IVR | `transfer` node `to: "<IVR number>"`, or `next` to a node of the same flow |
| key -> sub-menu also dialable on its own | second `ivr_numbers` row with `start_node` |
| dial extension from the menu | `direct_dial: {timeout_s, on_failure}`, `max_digits: 4`, `inter_digit_timeout_ms` (option `1` and extension `1001` coexist: a pause after `1` picks the option) |
| key -> queue | `route` with `target: {kind: queue, queue: "8001"}` (number or name) |
| queue "destination if no answer" | `route.timeout_s` + `timeout_target: {kind: extension\|voicemail, extension}`; or `use_queue_overflow: true` for the queue's own overflow |
| office hours / holidays / "force closed" | `schedules` (shared `ref`), `override {mode, from?, until?}`; per-number override |

Language: a menu option's `set: {language: "ar"}` switches the call's language for every later prompt.

## 8. Not covered

- Real carrier calls and real 3CX data (synthetic fixtures only).
- Dial-by-name directory and recording prompts by phone.
- `ai_agent` nodes on live calls (not deployed).
