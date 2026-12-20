-- 104: erase one customer's personal data from every store (build plan P6-06, ADR 0034).
--
-- A company admin names a customer by phone number, email address or customer record. privacy_erase_customer()
-- finds every row that belongs to that customer, inside the caller's company only, and
--   - deletes what is about the customer: the customer record and its identities, their chats and messages
--     (attachments, AI sessions and drafts go with them), conversation surveys, call transcripts and everything
--     conv-intel derived from them (summaries, scores, copilot actions), campaign records and their attempts,
--     best-hour statistics, callback requests, directory contacts and agents' saved favourites for the number;
--   - keeps the facts the business must keep but masks the number: call records (cdrs, rpt_calls), billing rows
--     (call_charges), queue contacts and post-call surveys keep the call but the number keeps only its country
--     and area digits (the last six digits become '*') and caller names are removed. Reporting conversations
--     lose their customer link and customer key, so totals stay right and nobody can be traced;
--   - clears connector results and undo data of actions run for those conversations, and webhook payloads that
--     carry the number or address (deliveries not yet sent are dropped);
--   - keeps the do-not-call list and call block lists (they exist to keep the customer from being contacted)
--     and the audit log (append-only by design); it reports how many such rows it kept.
-- Recording files are deleted by the recordings service (it owns the files and honours legal hold): the
-- function returns the recording ids for web-admin to delete there.
--
-- Matching a number uses the rule reporting already uses for a customer number (069 rpt_contact_key): the
-- last nine digits after leading zeros, numbers with fewer than seven digits (extensions, short codes) never
-- match. Email addresses match case-insensitively.
--
-- Runs as zen_definer (NOBYPASSRLS) with policies limited to the company in app.tenant_id, so one company can
-- never reach another's rows. web-admin records each request in privacy_requests with a salted hash of the
-- identifiers, never the identifiers themselves.

CREATE FUNCTION privacy_phone_tail(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN length(d) >= 7 THEN right(d, 9) END
  FROM (SELECT ltrim(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), '0') AS d) x
$$;

-- '+966 50 123 4567' -> '+96650******' : country and area stay, the subscriber digits go.
CREATE FUNCTION privacy_mask_number(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p IS NULL THEN NULL
              ELSE CASE WHEN btrim(p) LIKE '+%' THEN '+' ELSE '' END
                   || left(d, greatest(length(d) - 6, 0)) || repeat('*', least(6, length(d))) END
  FROM (SELECT regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') AS d) x
$$;

-- True when free text (a JSON payload) holds one of the numbers or addresses.
CREATE FUNCTION privacy_text_mentions(p_text text, p_tails text[], p_emails text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p_text IS NOT NULL AND (
    EXISTS (SELECT 1 FROM unnest(p_emails) e WHERE strpos(lower(p_text), e) > 0)
    OR EXISTS (SELECT 1 FROM regexp_matches(p_text, '(\+?[0-9][0-9 ()./-]{5,22}[0-9])', 'g') m
               WHERE privacy_phone_tail(m[1]) = ANY (p_tails)))
$$;
GRANT EXECUTE ON FUNCTION privacy_phone_tail(text), privacy_mask_number(text),
  privacy_text_mentions(text, text[], text[]) TO zen_app, zen_definer, zen_report_reader;

-- One row per erasure (and dry run). subject_hash = sha256(tenant id + sorted identifiers), so a repeat request
-- for the same customer can be recognised without keeping who it was.
CREATE TABLE privacy_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('erase', 'dry_run')),
  subject_hash  text NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  status        text NOT NULL CHECK (status IN ('done', 'partial', 'failed')),
  counts        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(counts) = 'object'),
  kept          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(kept) = 'object'),
  reference     text CHECK (length(reference) <= 120),
  requested_by  uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE INDEX privacy_requests_recent_idx ON privacy_requests (tenant_id, created_at DESC);
ALTER TABLE privacy_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_requests FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON privacy_requests TO zen_app;

-- zen_definer reaches the tables below only inside the company in app.tenant_id.
DO $$
DECLARE
  t text;
  g record;
BEGIN
  FOR g IN SELECT * FROM (VALUES
      ('chn_customers', 'SELECT, DELETE'),
      ('chn_customer_identities', 'SELECT'),
      ('chn_conversations', 'SELECT'),
      ('chn_surveys', 'SELECT, DELETE'),
      ('insight_conversations', 'SELECT, DELETE'),
      ('integration_action_runs', 'SELECT, UPDATE'),
      ('integration_webhook_deliveries', 'SELECT, UPDATE, DELETE'),
      ('rpt_conversations', 'SELECT, UPDATE'),
      ('rpt_calls', 'SELECT, UPDATE'),
      ('rpt_ai_sessions', 'SELECT'),
      ('cdrs', 'SELECT, UPDATE'),
      ('call_charges', 'SELECT, UPDATE'),
      ('acd_contacts', 'SELECT, UPDATE'),
      ('csat_responses', 'SELECT, UPDATE'),
      ('dialer_records', 'SELECT, DELETE'),
      ('dialer_attempts', 'SELECT'),
      ('dialer_contact_hours', 'SELECT, DELETE'),
      ('dialer_dnc', 'SELECT'),
      ('call_number_lists', 'SELECT'),
      ('api_callback_requests', 'SELECT, DELETE'),
      ('contacts', 'SELECT, DELETE'),
      ('phone_favorites', 'SELECT, DELETE'),
      ('rec_recordings', 'SELECT')
    ) v(tbl, privs)
  LOOP
    t := g.tbl;
    EXECUTE format('CREATE POLICY privacy_erase ON %I FOR ALL TO zen_definer '
                   'USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('GRANT %s ON %I TO zen_definer', g.privs, t);
  END LOOP;
END $$;

-- Erase one customer in the current company. Returns what it changed and what it kept:
--   {"customers":n, "conversations":n, ..., "recordings":[{"id","legal_hold","status"}], "kept":{...}}
-- The caller decides whether to commit (web-admin rolls a dry run back).
CREATE FUNCTION privacy_erase_customer(p_phones text[], p_emails text[], p_customer_ids uuid[])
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
ALTER FUNCTION privacy_erase_customer(text[], text[], uuid[]) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION privacy_erase_customer(text[], text[], uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_erase_customer(text[], text[], uuid[]) TO zen_app;
