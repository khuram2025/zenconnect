-- 105: reminders and scheduled messages (build plan P4-06, ADR 0009 section 12).
--
-- A reminder is one message to one customer at a set time over SMS, a WhatsApp template or email. People
-- (console), the public API and AI agents (integrations action schedule_reminder, ADR 0023) schedule them;
-- channels sends them through its normal outbox, so delivery, retries and the conversation history stay in one
-- place. A reminder can point at a business record (ref_object/ref_id, e.g. a booking): integrations cancels the
-- reminders of a booking when the booking changes (reschedule, cancel, undo).
--   - Quiet hours per company (chn_reminder_settings, local time zone): a reminder that falls inside them waits
--     for their end, or is skipped when that is after its not_after (e.g. the booking itself).
--   - Opt-out per customer across channels: chn_customers.messages_opted_out_at (set by STOP over SMS or
--     WhatsApp, or by staff). A number on the company's internal do-not-call list gets no reminder either.
-- chn_due_reminders() (zen_definer) lists due reminders across companies for the sender loop.
-- The customer erasure function (104) now also deletes reminders to the customer's numbers and addresses.

ALTER TABLE chn_customers ADD COLUMN messages_opted_out_at timestamptz;
ALTER TABLE chn_customers ADD COLUMN messages_opt_out_channel text
  CHECK (messages_opt_out_channel IN ('sms', 'whatsapp', 'email', 'staff', 'api'));

-- A reminder is sent as a conversation that is closed from the start.
ALTER TABLE chn_conversations DROP CONSTRAINT chn_conversations_close_reason_check;
ALTER TABLE chn_conversations ADD CONSTRAINT chn_conversations_close_reason_check CHECK (close_reason IN
  ('closed_by_agent', 'closed_by_customer', 'expired', 'bot_resolved', 'overflow', 'reminder'));

CREATE TABLE chn_reminder_settings (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  enabled             boolean NOT NULL DEFAULT true,
  time_zone           text NOT NULL DEFAULT 'UTC' CHECK (length(time_zone) BETWEEN 1 AND 64),
  quiet_start         time NOT NULL DEFAULT '21:00',
  quiet_end           time NOT NULL DEFAULT '08:00',
  sms_account_id      uuid,
  whatsapp_account_id uuid,
  email_account_id    uuid,
  whatsapp_template   text CHECK (whatsapp_template ~ '^[a-z0-9_]+$' AND length(whatsapp_template) <= 512),
  whatsapp_language   text CHECK (whatsapp_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  updated_by          text CHECK (length(updated_by) <= 100),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chn_reminder_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_reminder_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_reminder_settings
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON chn_reminder_settings TO zen_app;

CREATE TABLE chn_reminders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel          text NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'email')),
  to_address       text NOT NULL CHECK (length(to_address) BETWEEN 3 AND 320),
  customer_name    text CHECK (length(customer_name) <= 200),
  subject          text CHECK (length(subject) <= 200),
  text             text NOT NULL CHECK (length(text) BETWEEN 1 AND 1000 AND text !~ '[0-9]{13,19}'),
  send_at          timestamptz NOT NULL,
  due_at           timestamptz NOT NULL,          -- send_at, moved past quiet hours when it falls inside them
  not_after        timestamptz,                   -- skip rather than send later than this
  ref_object       text CHECK (ref_object ~ '^[a-z_]{1,40}$'),
  ref_id           text CHECK (length(ref_id) BETWEEN 1 AND 100),
  status           text NOT NULL DEFAULT 'scheduled'
                   CHECK (status IN ('scheduled', 'sent', 'cancelled', 'skipped', 'failed')),
  reason           text CHECK (length(reason) <= 300),
  conversation_id  uuid,
  message_id       uuid,
  source           text NOT NULL CHECK (source IN ('ai', 'person', 'api')),
  created_by       text CHECK (length(created_by) <= 100),
  idempotency_key  text CHECK (length(idempotency_key) <= 100),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK ((ref_object IS NULL) = (ref_id IS NULL))
);
CREATE INDEX chn_reminders_due_idx ON chn_reminders (due_at) WHERE status = 'scheduled';
CREATE INDEX chn_reminders_ref_idx ON chn_reminders (tenant_id, ref_object, ref_id) WHERE ref_object IS NOT NULL;
CREATE INDEX chn_reminders_tenant_idx ON chn_reminders (tenant_id, send_at DESC, id);
ALTER TABLE chn_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_reminders
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON chn_reminders TO zen_app;

-- When a reminder for p_at may go out in the current company: p_at, or the end of its quiet hours when p_at falls
-- inside them (local time zone; quiet_start = quiet_end means none). Used by channels (schedule and send) and by
-- integrations (schedule_reminder), so both apply the same rule. SECURITY INVOKER: RLS picks the company.
CREATE FUNCTION chn_reminder_due(p_at timestamptz) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  WITH s AS (
    SELECT coalesce((SELECT time_zone FROM chn_reminder_settings LIMIT 1), 'UTC') AS tz,
           coalesce((SELECT quiet_start FROM chn_reminder_settings LIMIT 1), time '21:00') AS qs,
           coalesce((SELECT quiet_end FROM chn_reminder_settings LIMIT 1), time '08:00') AS qe),
  l AS (SELECT (p_at AT TIME ZONE s.tz) AS lt, s.tz, s.qs, s.qe FROM s)
  SELECT CASE
    WHEN l.qs = l.qe THEN p_at
    WHEN l.qs < l.qe AND l.lt::time >= l.qs AND l.lt::time < l.qe THEN (l.lt::date + l.qe) AT TIME ZONE l.tz
    WHEN l.qs > l.qe AND l.lt::time >= l.qs THEN (l.lt::date + 1 + l.qe) AT TIME ZONE l.tz
    WHEN l.qs > l.qe AND l.lt::time < l.qe THEN (l.lt::date + l.qe) AT TIME ZONE l.tz
    ELSE p_at END
  FROM l
$$;
GRANT EXECUTE ON FUNCTION chn_reminder_due(timestamptz) TO zen_app;

-- The sender loop: due reminders across companies (ids only).
CREATE POLICY definer_read ON chn_reminders FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, status, due_at) ON chn_reminders TO zen_definer;
CREATE FUNCTION chn_due_reminders(p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT r.tenant_id, r.id FROM public.chn_reminders r
   WHERE r.status = 'scheduled' AND r.due_at <= now()
   ORDER BY r.due_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;
ALTER FUNCTION chn_due_reminders(integer) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION chn_due_reminders(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chn_due_reminders(integer) TO zen_app;

-- Customer erasure (104) covers reminders too.
CREATE POLICY privacy_erase ON chn_reminders FOR ALL TO zen_definer
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT DELETE, SELECT (channel, to_address) ON chn_reminders TO zen_definer;

CREATE OR REPLACE FUNCTION privacy_erase_customer(p_phones text[], p_emails text[], p_customer_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  tid     uuid := app_current_tenant();
  tails   text[];
  emails  text[];
  keys    text[];
  cust    uuid[];
  more    uuid[];
  calls   text[];
  chats   text[];
  convs   text[];
  n       integer;
  res     jsonb := '{}';
  kept    jsonb := '{}';
BEGIN
  IF tid IS NULL THEN
    RAISE EXCEPTION 'privacy_erase_customer needs app.tenant_id' USING ERRCODE = '42501';
  END IF;
  tails := ARRAY(SELECT DISTINCT privacy_phone_tail(x) FROM unnest(coalesce(p_phones, '{}')) x
                 WHERE privacy_phone_tail(x) IS NOT NULL);
  emails := ARRAY(SELECT DISTINCT lower(btrim(x)) FROM unnest(coalesce(p_emails, '{}')) x WHERE x ~ '.@.');

  -- The customer records: named ones, ones holding the number or address, and everything merged into them.
  cust := ARRAY(
    SELECT c.id FROM chn_customers c
    WHERE c.tenant_id = tid AND (c.id = ANY (coalesce(p_customer_ids, '{}'))
      OR EXISTS (SELECT 1 FROM chn_customer_identities i
                 WHERE i.tenant_id = tid AND i.customer_id = c.id
                   AND ((i.kind = 'phone' AND privacy_phone_tail(i.value) = ANY (tails))
                     OR (i.kind = 'email' AND lower(i.value) = ANY (emails))))));
  LOOP
    more := ARRAY(SELECT c.id FROM chn_customers c
                  WHERE c.tenant_id = tid AND c.merged_into = ANY (cust) AND NOT c.id = ANY (cust));
    EXIT WHEN cardinality(more) = 0;
    cust := cust || more;
  END LOOP;
  -- Every number and address on those records counts as the customer's too.
  tails := ARRAY(SELECT DISTINCT x FROM unnest(tails || ARRAY(
             SELECT privacy_phone_tail(i.value) FROM chn_customer_identities i
             WHERE i.tenant_id = tid AND i.customer_id = ANY (cust) AND i.kind = 'phone'
               AND privacy_phone_tail(i.value) IS NOT NULL)) x);
  emails := ARRAY(SELECT DISTINCT x FROM unnest(emails || ARRAY(
             SELECT lower(i.value) FROM chn_customer_identities i
             WHERE i.tenant_id = tid AND i.customer_id = ANY (cust) AND i.kind = 'email')) x);
  IF cardinality(tails) = 0 AND cardinality(emails) = 0 AND cardinality(cust) = 0 THEN
    RAISE EXCEPTION 'nothing identifies a customer' USING ERRCODE = '22023';
  END IF;
  keys := ARRAY(SELECT md5(tid::text || ':' || x) FROM unnest(tails) x);   -- = rpt_contact_key()

  -- Their calls and chats.
  calls := ARRAY(SELECT DISTINCT x FROM (
      SELECT d.call_uuid::text AS x FROM cdrs d
      WHERE d.tenant_id = tid AND d.call_uuid IS NOT NULL
        AND (privacy_phone_tail(d.caller_id_number) = ANY (tails) OR privacy_phone_tail(d.destination_number) = ANY (tails)
          OR privacy_phone_tail(d.dialed_e164) = ANY (tails))
      UNION SELECT r.call_id FROM rpt_calls r
      WHERE r.tenant_id = tid AND (privacy_phone_tail(r.caller_id_number) = ANY (tails)
                                OR privacy_phone_tail(r.destination_number) = ANY (tails))
      UNION SELECT a.call_id FROM acd_contacts a
      WHERE a.tenant_id = tid AND a.call_id IS NOT NULL AND privacy_phone_tail(a.caller_number) = ANY (tails)
      UNION SELECT s.call_id::text FROM csat_responses s
      WHERE s.tenant_id = tid AND s.call_id IS NOT NULL AND privacy_phone_tail(s.caller_number) = ANY (tails)
      UNION SELECT t.call_id FROM dialer_attempts t
      WHERE t.tenant_id = tid AND t.call_id IS NOT NULL AND privacy_phone_tail(t.phone_e164) = ANY (tails)
      UNION SELECT v.call_id FROM rpt_conversations v
      WHERE v.tenant_id = tid AND v.call_id IS NOT NULL AND (v.customer_id = ANY (cust) OR v.contact_key = ANY (keys))
    ) q WHERE x IS NOT NULL AND x <> '');
  chats := ARRAY(SELECT c.id::text FROM chn_conversations c WHERE c.tenant_id = tid AND c.customer_id = ANY (cust));
  -- Conversation ids conv-intel and the action log use: calls, chats and AI-agent sessions on those calls.
  convs := calls || chats || ARRAY(SELECT 'ai:' || s.session_id FROM rpt_ai_sessions s
                                   WHERE s.tenant_id = tid AND s.call_id = ANY (calls) AND s.session_id IS NOT NULL);

  -- Recordings: the recordings service deletes the files (legal hold wins); web-admin asks it with these ids.
  res := res || jsonb_build_object('recordings', coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', r.id, 'legal_hold', r.legal_hold, 'status', r.status) ORDER BY r.created_at)
    FROM rec_recordings r WHERE r.tenant_id = tid AND r.call_id = ANY (calls) AND r.status <> 'deleted'), '[]'));
  SELECT count(*) INTO n FROM cdrs d
  WHERE d.tenant_id = tid AND d.call_uuid::text = ANY (calls) AND d.recording_path IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM rec_recordings r WHERE r.tenant_id = tid AND r.call_id = d.call_uuid::text);
  kept := kept || jsonb_build_object('recording_files_outside_service', n);

  -- Content about the customer: delete.
  DELETE FROM insight_conversations c WHERE c.tenant_id = tid AND c.call_id = ANY (convs);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('transcripts', n);
  DELETE FROM chn_surveys s WHERE s.tenant_id = tid AND (s.customer_id = ANY (cust) OR s.conversation_id = ANY (chats));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('surveys', n);
  UPDATE acd_contacts a SET caller_number = NULL, caller_name = NULL
  WHERE a.tenant_id = tid AND a.conversation_id = ANY (chats) AND (a.caller_number IS NOT NULL OR a.caller_name IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('chat_queue_contacts', n);
  res := res || jsonb_build_object('chats', cardinality(chats));
  DELETE FROM chn_customers c WHERE c.tenant_id = tid AND c.id = ANY (cust);   -- identities, chats, messages cascade
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('customers', n);
  DELETE FROM dialer_records r WHERE r.tenant_id = tid AND privacy_phone_tail(r.phone_e164) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('campaign_records', n);
  DELETE FROM dialer_contact_hours h WHERE h.tenant_id = tid AND privacy_phone_tail(h.phone_e164) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('campaign_best_hours', n);
  DELETE FROM api_callback_requests r WHERE r.tenant_id = tid AND privacy_phone_tail(r.phone) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('callback_requests', n);
  DELETE FROM contacts c WHERE c.tenant_id = tid
    AND (privacy_phone_tail(c.phone_e164) = ANY (tails) OR lower(c.email) = ANY (emails));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('directory_contacts', n);
  DELETE FROM phone_favorites f WHERE f.tenant_id = tid AND f.kind = 'number' AND privacy_phone_tail(f.value) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('favourites', n);

  DELETE FROM chn_reminders r WHERE r.tenant_id = tid
    AND ((r.channel IN ('sms', 'whatsapp') AND privacy_phone_tail(r.to_address) = ANY (tails))
      OR (r.channel = 'email' AND lower(r.to_address) = ANY (emails)));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('reminders', n);

  -- Records the business keeps: mask the number, drop the name.
  UPDATE cdrs d SET
    caller_id_number   = CASE WHEN privacy_phone_tail(d.caller_id_number) = ANY (tails) THEN privacy_mask_number(d.caller_id_number) ELSE d.caller_id_number END,
    destination_number = CASE WHEN privacy_phone_tail(d.destination_number) = ANY (tails) THEN privacy_mask_number(d.destination_number) ELSE d.destination_number END,
    dialed_e164        = CASE WHEN privacy_phone_tail(d.dialed_e164) = ANY (tails) THEN privacy_mask_number(d.dialed_e164) ELSE d.dialed_e164 END
  WHERE d.tenant_id = tid AND (privacy_phone_tail(d.caller_id_number) = ANY (tails)
    OR privacy_phone_tail(d.destination_number) = ANY (tails) OR privacy_phone_tail(d.dialed_e164) = ANY (tails));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('call_records', n);
  UPDATE rpt_calls r SET
    caller_id_name     = CASE WHEN privacy_phone_tail(r.caller_id_number) = ANY (tails) THEN NULL ELSE r.caller_id_name END,
    caller_id_number   = CASE WHEN privacy_phone_tail(r.caller_id_number) = ANY (tails) THEN privacy_mask_number(r.caller_id_number) ELSE r.caller_id_number END,
    destination_number = CASE WHEN privacy_phone_tail(r.destination_number) = ANY (tails) THEN privacy_mask_number(r.destination_number) ELSE r.destination_number END
  WHERE r.tenant_id = tid AND (privacy_phone_tail(r.caller_id_number) = ANY (tails) OR privacy_phone_tail(r.destination_number) = ANY (tails));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('report_calls', n);
  UPDATE call_charges c SET dialed_e164 = privacy_mask_number(c.dialed_e164)
  WHERE c.tenant_id = tid AND privacy_phone_tail(c.dialed_e164) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('billing_rows', n);
  UPDATE acd_contacts a SET caller_number = privacy_mask_number(a.caller_number), caller_name = NULL
  WHERE a.tenant_id = tid AND privacy_phone_tail(a.caller_number) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('queue_contacts', n);
  UPDATE csat_responses s SET caller_number = privacy_mask_number(s.caller_number)
  WHERE s.tenant_id = tid AND privacy_phone_tail(s.caller_number) = ANY (tails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('call_surveys', n);
  UPDATE rpt_conversations v SET customer_id = NULL, contact_key = NULL
  WHERE v.tenant_id = tid AND (v.customer_id = ANY (cust) OR v.contact_key = ANY (keys) OR v.call_id = ANY (calls))
    AND (v.customer_id IS NOT NULL OR v.contact_key IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('report_conversations', n);

  -- What connectors returned about them, and webhook payloads that name them.
  UPDATE integration_action_runs a SET result = NULL, undo = NULL, undo_until = NULL
  WHERE a.tenant_id = tid AND (a.result IS NOT NULL OR a.undo IS NOT NULL)
    AND (a.conversation_id = ANY (convs) OR privacy_text_mentions(a.result::text, tails, emails)
      OR privacy_text_mentions(a.undo::text, tails, emails));
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('action_results', n);
  DELETE FROM integration_webhook_deliveries w WHERE w.tenant_id = tid AND w.status IN ('pending', 'sending')
    AND privacy_text_mentions(w.payload::text, tails, emails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('webhooks_dropped', n);
  UPDATE integration_webhook_deliveries w SET payload = NULL WHERE w.tenant_id = tid AND w.payload IS NOT NULL
    AND w.status NOT IN ('pending', 'sending') AND privacy_text_mentions(w.payload::text, tails, emails);
  GET DIAGNOSTICS n = ROW_COUNT; res := res || jsonb_build_object('webhook_payloads', n);

  -- Kept on purpose.
  SELECT count(*) INTO n FROM dialer_dnc d WHERE d.tenant_id = tid AND privacy_phone_tail(d.phone_e164) = ANY (tails);
  kept := kept || jsonb_build_object('do_not_call', n);
  SELECT count(*) INTO n FROM call_number_lists l WHERE l.tenant_id = tid AND privacy_phone_tail(l.pattern) = ANY (tails);
  kept := kept || jsonb_build_object('call_block_lists', n);

  RETURN res || jsonb_build_object('calls', cardinality(calls), 'kept', kept);
END $$;
