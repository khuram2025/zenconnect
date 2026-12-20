-- Synthetic customer spread over every store that keeps customer data (phase6c and web-admin privacy.test.ts, P6-06).
-- psql -v tid=<company uuid> -v phone=+15550194321 -v email=pat.erase@example.test -v tag=<unique word>
-- Runs as the database owner (bypasses RLS). The number appears in several written forms on purpose:
-- E.164, national with spaces, and with a 00 international prefix. Rows that erasure keeps carry :tag
-- (cdrs.route_tag, acd_contacts.intent, names) so a test can remove them afterwards.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE seed ON COMMIT DROP AS SELECT
  :'tid'::uuid AS tid,
  gen_random_uuid() AS cust, gen_random_uuid() AS cust_merged, gen_random_uuid() AS conv,
  gen_random_uuid() AS call_in, gen_random_uuid() AS call_out, gen_random_uuid() AS camp,
  :'phone'::text AS e164,
  regexp_replace(:'phone', '^\+1([0-9]{3})([0-9]{3})([0-9]{4})$', '(\1) \2-\3') AS national,
  '00' || substr(:'phone', 2) AS intl,
  :'email'::text AS email, :'tag'::text AS tag;

-- A chat account to hang the conversation on (an existing one when the company has any).
INSERT INTO chn_accounts (tenant_id, kind, name, public_key)
SELECT tid, 'chat', 'Privacy test ' || tag, 'pt' || replace(gen_random_uuid()::text, '-', '')
FROM seed WHERE NOT EXISTS (SELECT 1 FROM chn_accounts a WHERE a.tenant_id = seed.tid AND a.kind = 'chat');

INSERT INTO chn_customers (tenant_id, id, display_name) SELECT tid, cust, 'Pat Erase ' || tag FROM seed;
INSERT INTO chn_customers (tenant_id, id, display_name, merged_into) SELECT tid, cust_merged, 'P. Erase ' || tag, cust FROM seed;
INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value) SELECT tid, cust, 'phone', e164 FROM seed;
INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value) SELECT tid, cust_merged, 'email', email FROM seed;
INSERT INTO chn_conversations (tenant_id, id, account_id, channel, customer_id, status, subject)
SELECT tid, conv, (SELECT id FROM chn_accounts a WHERE a.tenant_id = seed.tid AND a.kind = 'chat' ORDER BY created_at LIMIT 1),
       'chat', cust_merged, 'closed', 'Order question ' || tag FROM seed;
INSERT INTO chn_messages (tenant_id, id, conversation_id, account_id, direction, author, status, text)
SELECT s.tid, gen_random_uuid(), s.conv, c.account_id, 'in', 'customer', 'received',
       'Please call me back on ' || s.national || ' or write to ' || s.email
FROM seed s JOIN chn_conversations c ON c.tenant_id = s.tid AND c.id = s.conv;
INSERT INTO chn_surveys (tenant_id, channel, conversation_id, customer_id, handled_by, status)
SELECT tid, 'chat', conv::text, cust_merged, 'agent', 'sent' FROM seed;
INSERT INTO acd_contacts (id, tenant_id, priority, status, enqueued_at, queue_entered_at, channel, conversation_id, caller_number, caller_name, intent)
SELECT gen_random_uuid(), tid, 0, 'ended', now(), now(), 'chat', conv::text, e164, 'Pat Erase ' || tag, 'privacy-' || tag FROM seed;

-- An inbound call (national form) and an outbound one (00 form), with their reporting rows.
INSERT INTO cdrs (tenant_id, call_uuid, start_stamp, end_stamp, duration, billsec, direction, caller_id_number,
                  destination_number, recording_path, route_tag)
SELECT tid, call_in, now() - interval '1 hour', now() - interval '55 minutes', 300, 280, 'inbound', national, '8001',
       'privacy-test/' || tag || '.wav', 'privacy-' || tag FROM seed;
INSERT INTO cdrs (tenant_id, call_uuid, start_stamp, end_stamp, duration, billsec, direction, caller_id_number,
                  destination_number, dialed_e164, route_tag)
SELECT tid, call_out, now() - interval '30 minutes', now() - interval '28 minutes', 120, 100, 'outbound', '1001', intl, e164,
       'privacy-' || tag FROM seed;
INSERT INTO call_charges (cdr_id, tenant_id, call_uuid, start_stamp, dialed_e164, call_class, billsec, billed_seconds, currency)
SELECT d.id, s.tid, s.call_out, d.start_stamp, s.e164, 'international', 100, 120, 'USD'
FROM seed s JOIN cdrs d ON d.tenant_id = s.tid AND d.call_uuid = s.call_out
ON CONFLICT (cdr_id) DO UPDATE SET dialed_e164 = EXCLUDED.dialed_e164;   -- the pricing trigger may have rated it
INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, started_at)
SELECT tid, call_in::text, 'inbound', e164, 'PAT ERASE', '8001', now() - interval '1 hour' FROM seed
UNION ALL SELECT tid, call_out::text, 'outbound', '1001', NULL, e164, now() - interval '30 minutes' FROM seed;
INSERT INTO acd_contacts (id, tenant_id, priority, status, enqueued_at, queue_entered_at, channel, call_id, caller_number, caller_name, intent)
SELECT gen_random_uuid(), tid, 0, 'ended', now(), now(), 'voice', call_in::text, e164, 'PAT ERASE', 'privacy-' || tag FROM seed;
INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, customer_id, started_at, contact_key)
SELECT tid, gen_random_uuid(), call_in::text, 'voice', 'inbound', cust, now() - interval '1 hour', rpt_contact_key(tid, e164) FROM seed;
INSERT INTO csat_responses (tenant_id, flow_id, campaign_slug, call_id, status, started_at, caller_number)
SELECT tid, gen_random_uuid(), 'privacy-test', call_in, 'in_progress', now(), e164 FROM seed;

-- The transcript (the customer reads the number out) and what conv-intel derived.
WITH c AS (
  INSERT INTO insight_conversations (tenant_id, call_id, channel, status, direction, source)
  SELECT tid, call_in::text, 'voice', 'ended', 'inbound', 'recording' FROM seed RETURNING id, tenant_id)
INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
SELECT c.tenant_id, c.id, 1, 'customer', 'My number is ' || s.national || ', email ' || s.email, 0, 4000 FROM c, seed s;

-- Recording known to the recordings service.
INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction)
SELECT tid, call_in::text, 'privacy-test/' || tag || '.wav', 'ready', 'inbound' FROM seed;

-- A campaign record with an attempt, best-hour stats, and a do-not-call entry (kept on purpose).
INSERT INTO dialer_campaigns (tenant_id, id, name, mode, default_country, ai_agent_id)
SELECT tid, camp, 'privacy_' || tag, 'ai_agent', 'US', 'privacy-test' FROM seed;
WITH r AS (
  INSERT INTO dialer_records (tenant_id, campaign_id, phone_e164, fields)
  SELECT tid, camp, e164, jsonb_build_object('Name', 'Pat Erase', 'Email', email) FROM seed RETURNING id, tenant_id, campaign_id, phone_e164)
INSERT INTO dialer_attempts (id, tenant_id, campaign_id, record_id, mode, phone_e164, attempt_no, created_at, call_id)
SELECT gen_random_uuid(), r.tenant_id, r.campaign_id, r.id, 'ai_agent', r.phone_e164, 1, now(), s.call_out::text FROM r, seed s;
INSERT INTO dialer_contact_hours (tenant_id, phone_e164, hour_utc) SELECT tid, e164, 9 FROM seed;
INSERT INTO dialer_dnc (tenant_id, list, phone_e164, source) SELECT tid, 'privacy_' || tag, e164, 'customer_request' FROM seed;

-- Public API callback request, directory contact, an action result and a sent webhook that name the customer.
INSERT INTO api_callback_requests (tenant_id, phone, name, note) SELECT tid, e164, 'Pat Erase', 'privacy-' || tag FROM seed;
INSERT INTO chn_reminders (tenant_id, channel, to_address, customer_name, text, send_at, due_at, source)
  SELECT tid, 'sms', e164, 'Pat Erase', 'Pat Erase, your visit is tomorrow.', now() + interval '1 day', now() + interval '1 day', 'ai' FROM seed
  UNION ALL
  SELECT tid, 'email', email, 'Pat Erase', 'Your documents are ready.', now() + interval '1 day', now() + interval '1 day', 'person' FROM seed;
INSERT INTO contacts (tenant_id, display_name, phone_e164, email) SELECT tid, 'Pat Erase ' || tag, e164, email FROM seed;
INSERT INTO integration_action_runs (tenant_id, tool, idempotency_key, args_sha256, status, result, conversation_id, source)
SELECT tid, 'crm_lookup_contact', 'privacy-' || tag, repeat('0', 64), 'succeeded',
       jsonb_build_object('contact', jsonb_build_object('name', 'Pat Erase', 'phone', e164, 'email', email)), call_in::text, 'privacy-' || tag
FROM seed;
INSERT INTO integration_webhook_subscriptions (tenant_id, name, url, events, secret_key_id, secret_cipher, secret_hint)
SELECT tid, 'privacy-' || tag, 'https://hooks.example.test/privacy', ARRAY['call.ended'], 'test', '\x00'::bytea, 'whsec_test' FROM seed;
INSERT INTO integration_webhook_deliveries (tenant_id, subscription_id, event_id, event_type, status, payload)
SELECT s.tid, w.id, 'privacy-' || s.tag, 'call.ended', 'delivered', jsonb_build_object('caller', s.e164, 'call_id', s.call_in)
FROM seed s JOIN integration_webhook_subscriptions w ON w.tenant_id = s.tid AND w.name = 'privacy-' || s.tag;

SELECT 'seeded customer ' || cust || ' merged ' || cust_merged || ' calls ' || call_in || ',' || call_out FROM seed;
COMMIT;
