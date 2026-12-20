-- 069: CSAT and first-contact resolution on conversations (ADR 0022, build plan P1-01).
--
-- rpt_conversation_refresh() now also fills csat (the post-call survey's 1-5 answer to a question tagged csat,
-- rating, satisfaction or score) and first_contact_resolution (resolved, and no other conversation from the same
-- customer number within rpt_settings.fcr_days). The number itself is not stored: contact_key is a per-company
-- hash of its last nine digits, and report readers cannot see it. A finished survey refreshes its conversation
-- straight away (the survey is written by the phone system, not through an event reporting reads).

ALTER TABLE rpt_conversations ADD COLUMN contact_key text;
-- Version of the rules a row was built with: reporting's builder rebuilds rows older than its current version
-- (this migration's rules are version 2), so a change to the rules reaches existing conversations.
ALTER TABLE rpt_conversations ADD COLUMN model_version smallint NOT NULL DEFAULT 1;
CREATE INDEX rpt_conversations_contact_idx ON rpt_conversations (tenant_id, contact_key, started_at)
  WHERE contact_key IS NOT NULL;

-- Per-company key of a customer number: national and international forms of one number give the same key;
-- extensions and short codes give none.
CREATE FUNCTION rpt_contact_key(p_tid uuid, p_number text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN length(d) >= 7 THEN md5(p_tid::text || ':' || right(d, 9)) END
  FROM (SELECT ltrim(regexp_replace(coalesce(p_number, ''), '[^0-9]', '', 'g'), '0') AS d) x
$$;
GRANT EXECUTE ON FUNCTION rpt_contact_key(uuid, text) TO zen_app;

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
  UPDATE public.rpt_conversations v SET csat = v_csat, contact_key = v_key, model_version = 2,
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


-- A survey that finishes after the call refreshes the call's conversation (CSAT, and nothing else changes).
CREATE FUNCTION rpt_conversation_csat_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status <> 'in_progress' THEN
    UPDATE public.rpt_conversations v SET csat = (
      SELECT (a ->> 'value')::smallint FROM jsonb_array_elements(NEW.answers) a
      WHERE a ->> 'tag' IN ('csat', 'rating', 'satisfaction', 'score') AND a ->> 'value' ~ '^[1-5]$' LIMIT 1)
    WHERE v.tenant_id = NEW.tenant_id AND v.conversation_id = NEW.call_id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION rpt_conversation_csat_trigger() FROM PUBLIC;
CREATE TRIGGER rpt_conversation_csat AFTER INSERT OR UPDATE OF status, answers ON csat_responses
  FOR EACH ROW EXECUTE FUNCTION rpt_conversation_csat_trigger();
