# Post-call CSAT surveys and CDR export

Status: in the work branch (migrations 054, 055, 069; services ivr-studio, pbx-control, pbx-provisioner,
call-export). This is the contract those pieces refer to. Everything here is **off by default**; nothing
leaves the appliance unless a company and an administrator both switch it on.

## 1. What it does

- **Post-call survey (CSAT).** After a call, an agent transfers the caller to a survey IVR (an IVR number
  from migration 044, or a short alias such as `csat`). The IVR flow asks questions with `collect_dtmf`
  nodes; the answers are kept on the appliance and appear in reports.
- **Satisfaction in reports.** The post-call score (1-5) lands on the conversation (`rpt_conversations.csat`,
  migration 069) and feeds the Analytics "Conversations" section (average CSAT, rated conversations).
- **CDR export.** Optionally, one line per finished call in the 27-field 3CX "Active Socket" format is sent
  to a CDR collector the customer runs (for billing or call-accounting tools that expect 3CX output).
- **CSAT webhook.** Optionally, each finished survey is posted as JSON to a URL the customer runs.

## 2. Survey settings (migration 054, ivr-studio API)

A survey belongs to one IVR flow: table `csat_surveys` (one row per flow, FORCE RLS).

| field | meaning |
|---|---|
| `enabled` | store answers for this flow (default false: nothing is stored) |
| `campaign_slug` | label kept with each response (default `post-call-csat`) |
| `transfer_alias` | optional name agents transfer to, e.g. `csat` (letters first; `zc_` and `zen_` are reserved) |
| `questions` | `[{node, tag}]`, at most 10; empty = every `collect_dtmf` node is a question, tagged by its `save_as` |
| `store_abandoned` | keep partial answers when the caller hangs up (default true) |
| `webhook_enabled`, `webhook_url` | the optional webhook of section 5 (default off) |

ivr-studio routes (`/api/v1/tenants/{tid}/surveys`): `GET /surveys`, `GET /surveys/{flowId}`,
`PUT /surveys/{flowId}` (publishers), `DELETE /surveys/{flowId}`, and `GET /surveys/{flowId}/responses`
(finished surveys as `zenconnect.csat/v1` documents, oldest first, `?from`/`?to`).

## 3. Answers (migration 054)

`csat_responses` holds one row per survey call: flow and version, call id, IVR number or alias, caller number,
the transferring extension, `status` (`in_progress`, `completed`, `abandoned`), `end_reason` and `answers`
(`[{tag, value}]`, digits, `*` and `#` only). pbx-control writes it while the flow runs, through definer
functions owned by `zen_csat`; it never reads other companies' rows.

Reports read the answer tagged `csat`, `rating`, `satisfaction` or `score` (first match, 1-5) and set it on
the conversation of the original call (069, `rpt_conversation_refresh` and a trigger on new answers).

## 4. 3CX-compatible CDR export (migration 055)

- Per company: `cdr_export_settings` (one row; `enabled` default false; `host`, `port` of the collector;
  `time_zone`, else the company's call time zone; `historyid_prefix` `''` or `'Call '`;
  format `3cx_active_socket_v1`).
- While a company's export is off, its calls never enter the outbox. When on, an AFTER INSERT trigger on
  `cdrs` adds the call to `cdr_export_outbox` (it never fails the CDR insert).
- `cdr_export_facts(cdrs)` gives everything the 27 fields need; `services/call-export` formats the line
  (`threecx_cdr.py`) and connects out to the collector (Active Socket: the appliance is the TCP client).
- The worker claims rows with `cdr_export_claim`, reports `cdr_export_done`, and `cdr_export_tidy` drops
  sent rows after 30 days.

## 5. CSAT webhook

When a survey has `webhook_enabled` and a URL, each finished response is posted as `zenconnect.csat/v1`
JSON. `Idempotency-Key` is the response id; with `CALL_EXPORT_WEBHOOK_SECRET` set, each POST carries
`X-ZenConnect-Signature: sha256=<hex HMAC of the body>`.

## 6. Switching exports on

Three keys are needed before anything is sent (see services/call-export/README.md):

1. the company setting (`cdr_export_settings.enabled`, or the survey's `webhook_enabled`);
2. the worker switch in `.env`: `CALL_EXPORT_CDR_SOCKET=on` and/or `CALL_EXPORT_CSAT_WEBHOOK=on`;
3. the destination on the allow-list: `CALL_EXPORT_CDR_ALLOW=host:port,...`, `CALL_EXPORT_WEBHOOK_ALLOW=<url prefix>,...`.

The worker runs in the compose profile `exports` (`docker compose --profile exports up -d call-export`).
Its database role `zen_call_export` has no password until `CALL_EXPORT_DB_PASSWORD` is set in `.env`
(`make migrate` sets it, and removes it when empty). The role can only call the claim/done functions,
never read `cdrs` or `csat_responses` directly. Secrets stay in the gitignored `.env`.

## 7. Tests

- ivr-studio: `test/csat-surveys.test.ts` (settings API on a synthetic IVR 8250).
- call-export: `ci.sh` (golden 27-field lines, hostile values, both senders against loopback servers;
  `test_db_loopback.py` end to end on a loopback Postgres in CI).
- reporting: CSAT and first-contact resolution on conversations (069 tests).
- Stack: `tests/phase1p_test.sh` (make test-phase1p) runs the worker container against loopback receivers
  with a synthetic company.

Not verified against a real 3CX CDR collector or a customer webhook receiver (none available); the line
format follows published 3CX samples.
