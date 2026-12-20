-- Satisfaction surveys after chats, WhatsApp and other messaging conversations, and after calls an AI agent
-- handled (build plan P1-03). The post-call IVR survey for calls with a person stays in 054 (csat_responses).
--
-- One row per surveyed conversation: channels writes it when it sends the question (a messaging conversation
-- closed, the company's account has survey.enabled) or when the voice agent reports a call's answer. The row
-- keeps who handled the conversation (a person, an AI agent or the chat bot), the agent, AI agent and queue, so
-- reporting can show the score by each. No message text is kept here, only the 1-5 score.
--
-- Opt-out: a customer who answers STOP (or توقف) is never asked again on any channel; the time is kept on
-- chn_customers. Tenant tables under FORCE RLS; the service connects as zen_app.

CREATE TABLE chn_surveys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel          text NOT NULL CHECK (channel IN ('chat', 'whatsapp', 'email', 'sms', 'messenger', 'instagram', 'telegram', 'voice')),
  -- a channels conversation id, or the call id for voice
  conversation_id  text NOT NULL CHECK (length(conversation_id) BETWEEN 1 AND 100),
  customer_id      uuid,
  handled_by       text NOT NULL CHECK (handled_by IN ('agent', 'ai_agent', 'chat_bot')),
  agent_id         text CHECK (length(agent_id) <= 100),   -- ACD agent id
  user_id          uuid,                                   -- the agent's web user
  ai_agent_id      text CHECK (length(ai_agent_id) <= 100),
  queue_id         text CHECK (length(queue_id) <= 100),
  queue_name       text CHECK (length(queue_name) <= 200),
  language         text CHECK (length(language) <= 20),
  status           text NOT NULL CHECK (status IN ('sent', 'answered', 'expired', 'declined')),
  score            smallint CHECK (score BETWEEN 1 AND 5),
  sent_at          timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  answered_at      timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel, conversation_id),
  CHECK ((status = 'answered') = (score IS NOT NULL)),
  CHECK ((status = 'answered') = (answered_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES chn_customers (tenant_id, id) ON DELETE SET NULL (customer_id)
);
CREATE INDEX chn_surveys_answered_idx ON chn_surveys (tenant_id, answered_at) WHERE status = 'answered';
CREATE INDEX chn_surveys_open_idx ON chn_surveys (tenant_id, conversation_id) WHERE status = 'sent';

ALTER TABLE chn_surveys ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_surveys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_surveys
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON chn_surveys TO zen_app;

-- Never ask this customer again (any channel). Cleared only by an admin.
ALTER TABLE chn_customers ADD COLUMN surveys_opted_out_at timestamptz;

-- ----------------------------------------------------------------------------------- reporting view
-- Every satisfaction answer in one place for reporting's "surveys" source: the rows above (asked = true, so
-- the response rate counts only them) and the post-call IVR survey scores already on rpt_conversations (054,
-- 069; asked = false, answered only). A call with an answer here is not counted twice. handled_by uses the
-- conversation model's words (agent, ai); agent and queue for an IVR answer come from the call's last agent and
-- queue segments, the AI agent from its AI segment. security_invoker keeps every table's RLS in force.
CREATE INDEX chn_surveys_sent_idx ON chn_surveys (tenant_id, sent_at);

CREATE VIEW rpt_surveys WITH (security_invoker = true) AS
  SELECT s.tenant_id, s.channel, s.conversation_id, true AS asked, s.status, s.score,
         CASE WHEN s.handled_by = 'agent' THEN 'agent' ELSE 'ai' END AS handled_by,
         s.agent_id, s.queue_id, coalesce(a.name, s.ai_agent_id) AS ai_agent, s.language, s.sent_at, s.answered_at
  FROM chn_surveys s
  LEFT JOIN ai_agents a ON a.tenant_id = s.tenant_id AND a.agent_id = s.ai_agent_id
  UNION ALL
  SELECT v.tenant_id, v.channel, v.call_id, false, 'answered', v.csat, v.handled_by,
         (SELECT g.handler FROM rpt_conversation_segments g WHERE g.tenant_id = v.tenant_id
            AND g.conversation_id = v.conversation_id AND g.kind = 'agent' ORDER BY g.seq DESC LIMIT 1),
         (SELECT g.handler FROM rpt_conversation_segments g WHERE g.tenant_id = v.tenant_id
            AND g.conversation_id = v.conversation_id AND g.kind = 'queue' ORDER BY g.seq DESC LIMIT 1),
         (SELECT g.handler FROM rpt_conversation_segments g WHERE g.tenant_id = v.tenant_id
            AND g.conversation_id = v.conversation_id AND g.kind = 'ai' ORDER BY g.seq DESC LIMIT 1),
         v.language, v.started_at, coalesce(v.ended_at, v.started_at)
  FROM rpt_conversations v
  WHERE v.csat IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM chn_surveys x WHERE x.tenant_id = v.tenant_id AND x.channel = 'voice'
                    AND x.conversation_id = v.call_id AND x.status = 'answered');
GRANT SELECT ON rpt_surveys TO zen_app;
-- Report queries (013 zen_report_reader) read scores without the customer or the agent's web user. The call id
-- is already readable on rpt_calls; it links a conversation to the AI agent's survey answer.
GRANT SELECT (tenant_id, channel, conversation_id, handled_by, agent_id, ai_agent_id, queue_id, language, status, score,
              sent_at, answered_at)
  ON chn_surveys TO zen_report_reader;
GRANT SELECT (tenant_id, agent_id, name) ON ai_agents TO zen_report_reader;
GRANT SELECT (call_id) ON rpt_conversations TO zen_report_reader;
GRANT SELECT ON rpt_surveys TO zen_report_reader;
