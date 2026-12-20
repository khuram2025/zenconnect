-- Digital AI agent on chat, WhatsApp and the other messaging channels (build plan P4-03, P4-07, ADR 0030).
--
-- The AI agents a company publishes in the console (071, ADR 0026) now also answer messaging conversations.
-- channels runs them with the same action framework as the voice agent (072, ADR 0023): every tool call is
-- checked by the AI gateway, write actions run in services/integrations with a single-use grant.
--
--   * chn_ai_sessions: one row per conversation an AI agent worked on: which agent and version, whether it is
--     answering, paused because a person is typing, taken over by a person or handed to a queue, the turns
--     and tool calls so far, and how it ended (outcome, the hand-over reason and the AI's own summary).
--   * chn_ai_steps: what the AI used and did in a conversation, in order: sources it read (CRM, business
--     records, knowledge, the customer's history) and actions it took (bookings, cases, hand-over). Each step
--     row is written in the same transaction as an audit_log row (ai.chat.source_used / ai.chat.action_taken /
--     ai.chat.control), and keeps that row's id, so every source and action the console shows is backed by
--     an audit row. The audit row holds ids and hashes only; the short result shown on the console's chip
--     (summary) stays in this tenant table, like the message text.
--   * chn_conversations.resolved_by: who resolved the conversation, set when it closes, by one written rule
--     (ADR 0030 section 4; core.ResolvedBy in services/channels). 'ai' means an AI agent answered, no person
--     wrote in the conversation or took it over, it was never handed to a queue, and it closed because the AI
--     ended it as resolved or the customer left or went quiet after the AI's last answer.
--
-- Tenant tables under FORCE RLS on app_current_tenant(); the service connects as zen_app. Report readers get
-- the columns reporting needs, never customer or user ids.

ALTER TABLE chn_conversations
  ADD COLUMN resolved_by text CHECK (resolved_by IN ('ai', 'agent', 'none'));
COMMENT ON COLUMN chn_conversations.resolved_by IS
  'Set at close by core.ResolvedBy (ADR 0030 s4): ai, agent or none. NULL while open and for conversations closed before 088.';

CREATE TABLE chn_ai_sessions (
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL,
  agent_id         text NOT NULL CHECK (agent_id ~ '^[a-z][a-z0-9_-]{1,39}$'),   -- registry AI agent, or 'chat_bot'
  agent_version    integer CHECK (agent_version > 0),
  agent_name       text NOT NULL CHECK (length(btrim(agent_name)) BETWEEN 1 AND 80),
  state            text NOT NULL DEFAULT 'active'
                     CHECK (state IN ('active', 'paused', 'taken_over', 'handed_over', 'ended')),
  paused_until     timestamptz,
  paused_by        uuid,                 -- the web user whose typing paused the AI
  taken_over_by    uuid,                 -- the web user who took the conversation from the AI
  taken_over_at    timestamptz,
  language         text CHECK (length(language) <= 20),
  turns            integer NOT NULL DEFAULT 0 CHECK (turns >= 0),
  tool_calls       integer NOT NULL DEFAULT 0 CHECK (tool_calls >= 0),
  outcome          text CHECK (outcome IN ('resolved', 'handed_over', 'taken_over', 'abandoned', 'failed')),
  handover_reason  text CHECK (length(handover_reason) <= 60),
  summary          text CHECK (length(summary) <= 1000),
  started_at       timestamptz NOT NULL DEFAULT now(),
  last_turn_at     timestamptz,
  ended_at         timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id),
  CHECK ((state = 'paused') = (paused_until IS NOT NULL)),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES chn_conversations (tenant_id, id) ON DELETE CASCADE
);
-- The timer loop resumes paused sessions whose pause ran out.
CREATE INDEX chn_ai_sessions_paused_idx ON chn_ai_sessions (paused_until) WHERE state = 'paused';
CREATE INDEX chn_ai_sessions_started_idx ON chn_ai_sessions (tenant_id, started_at);

CREATE TABLE chn_ai_steps (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  turn             integer NOT NULL CHECK (turn >= 0),
  -- source: the AI read something (CRM, records, knowledge, history); action: it changed something outside the
  -- conversation (or tried to); control: hand-over, end, pause, take-over and release.
  kind             text NOT NULL CHECK (kind IN ('source', 'action', 'control')),
  tool             text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  label            text NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  system           text CHECK (system IN ('crm', 'records', 'knowledge', 'history', 'test_data', 'zenconnect')),
  status           text NOT NULL CHECK (status IN ('done', 'failed', 'denied', 'declined', 'needs_confirmation',
                                                   'confirmed', 'needs_approval', 'simulated', 'discarded')),
  summary          text CHECK (length(summary) <= 500),
  tool_call_id     text CHECK (length(tool_call_id) <= 100),
  grant_id         text CHECK (length(grant_id) <= 100),
  run_id           text CHECK (length(run_id) <= 100),
  args_sha256      text CHECK (args_sha256 ~ '^[0-9a-f]{64}$'),
  -- A tool call waiting for the customer's yes (policy effect confirm): the gateway's canonical arguments.
  pending          jsonb CHECK (pending IS NULL OR (jsonb_typeof(pending) = 'object' AND octet_length(pending::text) <= 16384)),
  audit_id         bigint NOT NULL,      -- the audit_log row written with this step
  ms               integer CHECK (ms >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES chn_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_ai_steps_conversation_idx ON chn_ai_steps (tenant_id, conversation_id, created_at, id);
CREATE INDEX chn_ai_steps_pending_idx ON chn_ai_steps (tenant_id, conversation_id) WHERE status = 'needs_confirmation';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chn_ai_sessions', 'chn_ai_steps']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- Steps are a record: the service adds them and moves a pending confirmation on, never deletes one.
GRANT SELECT, INSERT, UPDATE ON chn_ai_sessions TO zen_app;
GRANT SELECT, INSERT ON chn_ai_steps TO zen_app;
GRANT UPDATE (status, pending) ON chn_ai_steps TO zen_app;

-- Paused sessions of every company whose pause ran out (ids only), for the timer loop. Same pattern as
-- chn_due_conversations (010): SECURITY DEFINER, owned by zen_definer, which reads only these columns.
CREATE POLICY definer_read ON chn_ai_sessions FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, conversation_id, state, paused_until) ON chn_ai_sessions TO zen_definer;

CREATE FUNCTION chn_due_ai_resumes(p_now timestamptz, p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, s.conversation_id FROM public.chn_ai_sessions s
   WHERE s.state = 'paused' AND s.paused_until <= p_now
   ORDER BY s.paused_until LIMIT least(greatest(p_limit, 1), 500)
$$;
ALTER FUNCTION chn_due_ai_resumes(timestamptz, integer) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION chn_due_ai_resumes(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chn_due_ai_resumes(timestamptz, integer) TO zen_app;

-- Reporting (013 zen_report_reader): sessions and steps without customers, users or result text.
GRANT SELECT (tenant_id, conversation_id, agent_id, agent_version, state, language, turns, tool_calls, outcome,
              handover_reason, started_at, ended_at)
  ON chn_ai_sessions TO zen_report_reader;
GRANT SELECT (tenant_id, conversation_id, kind, tool, system, status, created_at) ON chn_ai_steps TO zen_report_reader;
