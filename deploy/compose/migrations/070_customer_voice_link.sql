-- 070: voice callers on the customer profile (ADR 0022 section 4, build plan P1-02).
--
-- Phone numbers are channels' "phone" identities (E.164). chn_resolve_phone_customer() holds channels' rules for a
-- phone identity (the same as FindOrCreateCustomer in services/channels: one customer per number, merges followed)
-- so that reporting can link a call to its customer in the same transaction that builds the conversation.
-- rpt_conversation_refresh() now sets customer_id (rules version 3; the builder relinks older rows).

-- channels' phone normalisation: digits, 00 -> +, always international (+ and 7-15 digits, no leading 0).
CREATE FUNCTION chn_phone_e164(p_number text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN d ~ '^[1-9][0-9]{6,14}$' THEN '+' || d END
  FROM (SELECT CASE WHEN x LIKE '00%' THEN substr(x, 3) ELSE x END AS d
        FROM (SELECT regexp_replace(coalesce(p_number, ''), '[^0-9]', '', 'g') AS x) a) b
$$;

-- The customer holding a phone number (following merges); with p_create, a new customer when there is none.
-- Runs with the caller's RLS: only the current company's customers.
CREATE FUNCTION chn_resolve_phone_customer(p_tid uuid, p_number text, p_create boolean, p_name text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_e164 text := public.chn_phone_e164(p_number);
  v_id   uuid;
  v_next uuid;
  v_new  uuid;
  i      integer := 0;
BEGIN
  IF v_e164 IS NULL THEN RETURN NULL; END IF;
  SELECT customer_id INTO v_id FROM public.chn_customer_identities
   WHERE tenant_id = p_tid AND kind = 'phone' AND value = v_e164;
  IF v_id IS NULL THEN
    IF NOT p_create THEN RETURN NULL; END IF;
    v_new := gen_random_uuid();
    INSERT INTO public.chn_customers (id, tenant_id, display_name)
    VALUES (v_new, p_tid, nullif(left(btrim(coalesce(p_name, '')), 200), ''));
    INSERT INTO public.chn_customer_identities (tenant_id, customer_id, kind, value)
    VALUES (p_tid, v_new, 'phone', v_e164)
    ON CONFLICT (tenant_id, kind, value) DO UPDATE SET kind = EXCLUDED.kind
    RETURNING customer_id INTO v_id;
    IF v_id <> v_new THEN  -- a concurrent insert of the same number won
      DELETE FROM public.chn_customers WHERE id = v_new;
    END IF;
  END IF;
  LOOP  -- follow merges
    SELECT merged_into INTO v_next FROM public.chn_customers WHERE id = v_id;
    EXIT WHEN v_next IS NULL OR i >= 10;
    v_id := v_next; i := i + 1;
  END LOOP;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION chn_resolve_phone_customer(uuid, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chn_resolve_phone_customer(uuid, text, boolean, text) TO zen_app;
GRANT EXECUTE ON FUNCTION chn_phone_e164(text) TO zen_app;

CREATE OR REPLACE FUNCTION rpt_conversation_refresh(p_tid uuid, p_call text) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  c          public.rpt_calls%ROWTYPE;
  o          record;
  conv       uuid;
  n_ai       integer;
  n_agent    integer;
  ai_done    boolean;
  ai_handoff boolean;
  abandoned  boolean;
  lang       text;
  v_handled  text;
  v_resolved text;
  v_outcome  text;
  v_key      text;
  v_number   text;
  v_customer uuid;
  v_csat     smallint;
  v_days     integer;
BEGIN
  IF p_call IS NULL OR p_call = '' THEN RETURN NULL; END IF;
  SELECT * INTO c FROM public.rpt_calls WHERE tenant_id = p_tid AND call_id = p_call;
  conv := public.rpt_conversation_id(p_tid, p_call);
  IF NOT FOUND OR c.direction IS NULL OR c.direction NOT IN ('inbound', 'outbound') THEN
    DELETE FROM public.rpt_conversations WHERE tenant_id = p_tid AND conversation_id = conv;
    RETURN NULL;
  END IF;

  INSERT INTO public.rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, started_at)
  VALUES (p_tid, conv, p_call, 'voice', c.direction, c.started_at)
  ON CONFLICT (tenant_id, conversation_id) DO NOTHING;

  -- Segments are rebuilt as a whole: sources can change (a queue visit gains its answer time later).
  DELETE FROM public.rpt_conversation_segments WHERE tenant_id = p_tid AND conversation_id = conv;
  INSERT INTO public.rpt_conversation_segments (tenant_id, conversation_id, kind, source_id, seq, handler,
                                                started_at, ended_at, outcome)
  SELECT p_tid, conv, s.kind, s.source_id, row_number() OVER (ORDER BY s.started_at, s.ord, s.source_id),
         s.handler, s.started_at, s.ended_at, s.outcome
  FROM (
    SELECT 'ai'::text AS kind, 'ai:' || a.session_id AS source_id, 1 AS ord, left(a.agent_name, 100) AS handler,
           a.started_at, coalesce(a.ended_at, a.started_at + make_interval(secs => coalesce(a.duration_sec, 0))) AS ended_at,
           a.outcome
    FROM public.rpt_ai_sessions a WHERE a.tenant_id = p_tid AND a.call_id = p_call
    UNION ALL
    SELECT 'queue', 'queue:' || l.id, 2, l.queue_id::text, l.leg_started_at, coalesce(l.answered_at, l.ended_at),
           CASE WHEN l.answered_at IS NOT NULL THEN 'answered' ELSE coalesce(l.outcome, 'waiting') END
    FROM public.rpt_queue_legs l WHERE l.tenant_id = p_tid AND l.call_id = p_call
    UNION ALL
    SELECT 'agent', 'agent:' || l.id, 3, coalesce(l.agent_id::text, l.extension), l.answered_at, l.ended_at, 'completed'
    FROM public.rpt_queue_legs l WHERE l.tenant_id = p_tid AND l.call_id = p_call AND l.answered_at IS NOT NULL
  ) s;

  SELECT count(*) FILTER (WHERE kind = 'ai'), count(*) FILTER (WHERE kind = 'agent'),
         bool_or(kind = 'ai' AND outcome = 'contained'), bool_or(kind = 'ai' AND outcome = 'handoff'),
         bool_or(kind = 'queue' AND outcome = 'abandoned')
    INTO n_ai, n_agent, ai_done, ai_handoff, abandoned
  FROM public.rpt_conversation_segments WHERE tenant_id = p_tid AND conversation_id = conv;

  -- A call answered by a person without a queue (direct DID, ring group, outbound) is one agent segment.
  SELECT * INTO o FROM public.rpt_call_outcome(p_tid, p_call, c.destination_number, c.caller_id_number,
                                                c.answered_at, c.ended_at, c.billsec);
  IF n_agent = 0 AND o.answered AND o.extension IS NOT NULL AND n_ai = 0 THEN
    INSERT INTO public.rpt_conversation_segments (tenant_id, conversation_id, kind, source_id, seq, handler,
                                                  started_at, ended_at, outcome)
    VALUES (p_tid, conv, 'agent', 'call:' || left(p_call, 90), 1, left(o.extension, 100),
            coalesce(o.answered_at, c.answered_at, c.started_at), c.ended_at, 'completed');
    n_agent := 1;
  END IF;

  SELECT coalesce((SELECT a.language FROM public.rpt_ai_sessions a
                    WHERE a.tenant_id = p_tid AND a.call_id = p_call AND a.language IS NOT NULL
                    ORDER BY a.started_at LIMIT 1),
                  (SELECT l.language FROM public.rpt_queue_legs l
                    WHERE l.tenant_id = p_tid AND l.call_id = p_call AND l.language IS NOT NULL
                    ORDER BY l.leg_started_at LIMIT 1))
    INTO lang;
  lang := lower(split_part(replace(lang, '_', '-'), '-', 1));
  IF lang !~ '^[a-z]{2,3}$' THEN lang := NULL; END IF;

  v_handled := CASE WHEN n_ai > 0 AND n_agent > 0 THEN 'ai_then_agent'
                    WHEN n_ai > 0 THEN 'ai' WHEN n_agent > 0 THEN 'agent' ELSE 'none' END;
  v_resolved := CASE WHEN n_agent > 0 THEN 'agent' WHEN coalesce(ai_done, false) THEN 'ai' ELSE 'none' END;
  v_outcome := CASE
    WHEN c.ended_at IS NULL THEN NULL
    WHEN v_resolved <> 'none' THEN 'resolved'
    WHEN coalesce(abandoned, false) THEN 'abandoned'
    WHEN coalesce(ai_handoff, false) THEN 'handed_over'
    WHEN c.direction = 'inbound' AND c.answered_at IS NULL THEN 'abandoned'
    WHEN c.direction = 'inbound' AND n_ai > 0 THEN 'abandoned'
    ELSE 'failed' END;

  UPDATE public.rpt_conversations v SET
    direction = c.direction, started_at = c.started_at, ended_at = c.ended_at, language = lang,
    handled_by = v_handled, resolved_by = v_resolved, outcome = v_outcome,
    wait_seconds = (SELECT sum(l.wait_seconds) FROM public.rpt_queue_legs l WHERE l.tenant_id = p_tid AND l.call_id = p_call),
    talk_seconds = CASE WHEN n_agent > 0 THEN coalesce(
      (SELECT sum(l.talk_seconds) FROM public.rpt_queue_legs l
        WHERE l.tenant_id = p_tid AND l.call_id = p_call AND l.answered_at IS NOT NULL), o.talk_seconds) END,
    ai_seconds = (SELECT sum(extract(epoch FROM s.ended_at - s.started_at)) FROM public.rpt_conversation_segments s
                   WHERE s.tenant_id = p_tid AND s.conversation_id = conv AND s.kind = 'ai'),
    transfers = greatest(n_agent - 1, 0),
    last_event_at = now()
  WHERE v.tenant_id = p_tid AND v.conversation_id = conv;

  -- CSAT: the post-call survey's 1-5 answer to a rating question (054), when the caller gave one.
  SELECT (a ->> 'value')::smallint INTO v_csat
  FROM public.csat_responses r, jsonb_array_elements(r.answers) a
  WHERE r.tenant_id = p_tid AND r.call_id = conv AND a ->> 'tag' IN ('csat', 'rating', 'satisfaction', 'score')
    AND a ->> 'value' ~ '^[1-5]$'
  ORDER BY r.started_at DESC LIMIT 1;

  -- First-contact resolution: resolved, and the same customer number did not get in touch again within
  -- rpt_settings.fcr_days. Provisional (true) until a repeat contact turns it false.
  v_key := public.rpt_contact_key(p_tid, CASE WHEN c.direction = 'outbound' THEN c.destination_number ELSE c.caller_id_number END);
  SELECT coalesce((SELECT s.fcr_days FROM public.rpt_settings s WHERE s.tenant_id = p_tid), 7) INTO v_days;
  -- The customer (P1-02): the caller's number links the conversation to the company's customer profile.
  -- A profile is created only for a call someone handled (a person or an AI agent), never for robocalls.
  v_number := CASE WHEN c.direction = 'outbound' THEN c.destination_number ELSE c.caller_id_number END;
  v_customer := public.chn_resolve_phone_customer(p_tid, v_number, v_handled <> 'none',
                                                  CASE WHEN c.direction = 'inbound' THEN c.caller_id_name END);
  UPDATE public.rpt_conversations v SET csat = v_csat, contact_key = v_key, model_version = 3, customer_id = v_customer,
    first_contact_resolution = CASE
      WHEN v_key IS NULL OR v.outcome IS NULL THEN NULL
      WHEN v.outcome <> 'resolved' THEN false
      ELSE NOT EXISTS (SELECT 1 FROM public.rpt_conversations n
                        WHERE n.tenant_id = p_tid AND n.contact_key = v_key AND n.conversation_id <> conv
                          AND n.started_at > v.started_at AND n.started_at <= v.started_at + make_interval(days => v_days)) END
  WHERE v.tenant_id = p_tid AND v.conversation_id = conv;
  -- This contact makes earlier resolved conversations of the same customer within the window not first-contact.
  IF v_key IS NOT NULL THEN
    UPDATE public.rpt_conversations p SET first_contact_resolution = false
    WHERE p.tenant_id = p_tid AND p.contact_key = v_key AND p.conversation_id <> conv
      AND p.first_contact_resolution AND p.started_at < c.started_at
      AND p.started_at >= c.started_at - make_interval(days => v_days);
  END IF;
  RETURN conv;
END $$;
