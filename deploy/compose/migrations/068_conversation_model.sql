-- 068: one conversation per customer interaction (ADR 0022, build plan P0-06 / P1-01).
-- Replaces docs/migrations-draft/064_conversation_model.sql (064 is taken elsewhere).
--
-- A conversation has ordered segments (ai, queue, agent, ivr, voicemail, callback) and one fact row.
-- reporting is the only writer: it calls rpt_conversation_refresh() after each call, queue or AI event,
-- so facts are always recomputed from the per-call facts it already keeps (order and duplicates do not
-- matter). Version 1 covers voice calls with an outside party; internal calls are not conversations.

CREATE TABLE rpt_conversations (
  tenant_id                 uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id           uuid NOT NULL,
  call_id                   text,
  channel                   text NOT NULL CHECK (channel IN ('voice', 'chat', 'whatsapp', 'email', 'sms', 'messenger',
                                                             'instagram', 'telegram')),
  direction                 text CHECK (direction IN ('inbound', 'outbound')),
  customer_id               uuid,
  language                  text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  started_at                timestamptz NOT NULL,
  ended_at                  timestamptz,
  handled_by                text CHECK (handled_by IN ('ai', 'agent', 'ai_then_agent', 'self_service', 'none')),
  resolved_by               text CHECK (resolved_by IN ('ai', 'agent', 'none')),
  outcome                   text CHECK (outcome IN ('resolved', 'handed_over', 'abandoned', 'callback', 'voicemail',
                                                    'failed')),
  reason                    text CHECK (length(reason) <= 200),
  topics                    text[] NOT NULL DEFAULT '{}',
  sentiment_start           double precision CHECK (sentiment_start BETWEEN -1 AND 1),
  sentiment_end             double precision CHECK (sentiment_end BETWEEN -1 AND 1),
  csat                      smallint CHECK (csat BETWEEN 1 AND 5),
  first_contact_resolution  boolean,
  wait_seconds              double precision,
  talk_seconds              double precision,
  ai_seconds                double precision,
  transfers                 integer NOT NULL DEFAULT 0,
  last_event_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id)
);
CREATE INDEX rpt_conversations_time_idx ON rpt_conversations (tenant_id, started_at);
CREATE UNIQUE INDEX rpt_conversations_call_idx ON rpt_conversations (tenant_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX rpt_conversations_customer_idx ON rpt_conversations (tenant_id, customer_id, started_at)
  WHERE customer_id IS NOT NULL;
CREATE INDEX rpt_conversations_open_idx ON rpt_conversations (last_event_at) WHERE ended_at IS NULL;

CREATE TABLE rpt_conversation_segments (
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('ai', 'queue', 'agent', 'ivr', 'voicemail', 'callback')),
  source_id        text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 100), -- session, queue visit or call id
  seq              integer NOT NULL,
  handler          text CHECK (length(handler) <= 100),                       -- AI agent, agent id/extension or queue id
  started_at       timestamptz NOT NULL,
  ended_at         timestamptz,
  outcome          text CHECK (length(outcome) <= 40),
  PRIMARY KEY (tenant_id, conversation_id, kind, source_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES rpt_conversations (tenant_id, conversation_id) ON DELETE CASCADE
);

-- The refresh looks up a call's AI sessions; without this every refresh scans the tenant's sessions.
CREATE INDEX IF NOT EXISTS rpt_ai_sessions_call_idx ON rpt_ai_sessions (tenant_id, call_id) WHERE call_id IS NOT NULL;

ALTER TABLE rpt_settings ADD COLUMN IF NOT EXISTS fcr_days smallint NOT NULL DEFAULT 7 CHECK (fcr_days BETWEEN 1 AND 90);

-- One customer table for the company: channels keeps writing chn_customers; voice identities come through its API.
ALTER TABLE chn_customer_identities DROP CONSTRAINT chn_customer_identities_kind_check;
ALTER TABLE chn_customer_identities ADD CONSTRAINT chn_customer_identities_kind_check
  CHECK (kind IN ('phone', 'email', 'web_visitor', 'messenger', 'instagram', 'telegram', 'whatsapp', 'crm'));
CREATE VIEW customers WITH (security_invoker = true) AS
  SELECT id, tenant_id, display_name, language, merged_into, created_at, updated_at FROM chn_customers;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rpt_conversations', 'rpt_conversation_segments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- The conversation id of a call: the call id itself when it is a UUID (FreeSWITCH uuids are), otherwise a
-- stable UUID derived from tenant and call id.
CREATE FUNCTION rpt_conversation_id(p_tid uuid, p_call text) RETURNS uuid
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p_call ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p_call::uuid
              ELSE md5(p_tid::text || '/' || p_call)::uuid END
$$;

-- Rebuild one call's conversation from rpt_calls, rpt_queue_legs and rpt_ai_sessions. Idempotent; runs with
-- the caller's RLS (SECURITY INVOKER), so it only ever sees and writes the current tenant's rows.
-- Returns the conversation id, or NULL when the call is not a conversation (internal or unknown call).
CREATE FUNCTION rpt_conversation_refresh(p_tid uuid, p_call text) RETURNS uuid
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
  RETURN conv;
END $$;

-- Conversations whose call never ended (lost events) are closed as failed after 24 hours.
CREATE FUNCTION rpt_conversation_close_stale(p_tid uuid) RETURNS integer
LANGUAGE sql SECURITY INVOKER AS $$
  WITH closed AS (
    UPDATE public.rpt_conversations SET ended_at = last_event_at, outcome = 'failed'
    WHERE tenant_id = p_tid AND ended_at IS NULL AND last_event_at < now() - interval '24 hours'
    RETURNING 1)
  SELECT count(*)::integer FROM closed
$$;

REVOKE ALL ON FUNCTION rpt_conversation_refresh(uuid, text), rpt_conversation_close_stale(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_conversation_refresh(uuid, text), rpt_conversation_close_stale(uuid) TO zen_app;
GRANT EXECUTE ON FUNCTION rpt_conversation_id(uuid, text) TO zen_app, zen_report_reader;

GRANT SELECT, INSERT, UPDATE, DELETE ON rpt_conversations, rpt_conversation_segments TO zen_app;
GRANT SELECT ON customers TO zen_app;
-- Report queries see the facts but not who the customer is.
GRANT SELECT (tenant_id, conversation_id, channel, direction, language, started_at, ended_at, handled_by, resolved_by,
              outcome, reason, topics, sentiment_start, sentiment_end, csat, first_contact_resolution, wait_seconds,
              talk_seconds, ai_seconds, transfers)
  ON rpt_conversations TO zen_report_reader;
GRANT SELECT ON rpt_conversation_segments TO zen_report_reader;
