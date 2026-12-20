-- Makes the rows that privacy_seed.sql made for :tag 400 days old and finished, so retention (P6-06, migration
-- 108) has something to find (web-admin retention.test.ts and phase6e).
-- psql -v tid=<company uuid> -v tag=<the seed's tag>. Runs as the database owner (bypasses RLS).
-- Left on purpose so a run must keep them: the scheduled SMS reminder, a campaign record still pending, and a
-- call from today with the same number.
\set ON_ERROR_STOP on
BEGIN;
UPDATE chn_conversations SET closed_at = now() - interval '400 days', updated_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND subject = 'Order question ' || :'tag';
UPDATE chn_reminders SET status = 'sent', updated_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND channel = 'email' AND status = 'scheduled';
UPDATE chn_reminders SET updated_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND channel = 'sms' AND status = 'scheduled';
UPDATE cdrs SET start_stamp = start_stamp - interval '400 days', end_stamp = end_stamp - interval '400 days'
 WHERE tenant_id = :'tid' AND route_tag = 'privacy-' || :'tag';
UPDATE call_charges c SET start_stamp = d.start_stamp FROM cdrs d
 WHERE c.tenant_id = :'tid' AND d.id = c.cdr_id AND d.route_tag = 'privacy-' || :'tag';
INSERT INTO cdrs (tenant_id, call_uuid, start_stamp, end_stamp, duration, billsec, direction, caller_id_number,
                  destination_number, route_tag)
SELECT :'tid', gen_random_uuid(), now() - interval '2 hours', now() - interval '119 minutes', 60, 50, 'inbound',
       caller_id_number, '8001', 'privacy-' || :'tag' || '-today'
  FROM cdrs WHERE tenant_id = :'tid' AND route_tag = 'privacy-' || :'tag' AND direction = 'inbound' LIMIT 1;
-- The copied number is the national form; give today's call the E.164 form instead.
UPDATE cdrs SET caller_id_number = '+1' || regexp_replace(caller_id_number, '[^0-9]', '', 'g')
 WHERE tenant_id = :'tid' AND route_tag = 'privacy-' || :'tag' || '-today';
UPDATE acd_contacts SET enqueued_at = now() - interval '400 days', queue_entered_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND intent = 'privacy-' || :'tag';
UPDATE csat_responses SET started_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND campaign_slug = 'privacy-test';
UPDATE dialer_records r SET status = 'done', updated_at = now() - interval '400 days'
  FROM dialer_campaigns c WHERE c.id = r.campaign_id AND r.tenant_id = :'tid' AND c.name = 'privacy_' || :'tag';
INSERT INTO dialer_records (tenant_id, campaign_id, phone_e164, fields, updated_at)
SELECT tenant_id, id, '+15550100999', '{}'::jsonb, now() - interval '400 days'
  FROM dialer_campaigns WHERE tenant_id = :'tid' AND name = 'privacy_' || :'tag';
UPDATE api_callback_requests SET status = 'completed', updated_at = now() - interval '400 days'
 WHERE tenant_id = :'tid' AND note = 'privacy-' || :'tag';
COMMIT;
