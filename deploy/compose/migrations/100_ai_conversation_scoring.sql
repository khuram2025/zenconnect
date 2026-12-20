-- 100: AI-handled conversations are scored too (build plan P2-13 follow-up).
-- conv-intel builds a conversation from each AI voice session's voice.utterance events (call id
-- "ai:<session id>", so a call handed to a person keeps its own conversation for the person's part) and
-- from chats answered by the messaging AI agent. Such conversations carry the registry's AI agent id and
-- the session's facts (outcome, disclosure, handover reason, tool problems), and are scored with
-- scorecards that apply to AI agents; people's scorecards, agent scores and coaching are unchanged.

ALTER TABLE insight_conversations
  ADD COLUMN IF NOT EXISTS ai_agent_id text CHECK (length(ai_agent_id) BETWEEN 1 AND 100),
  ADD COLUMN IF NOT EXISTS ai_facts jsonb CHECK (ai_facts IS NULL OR jsonb_typeof(ai_facts) = 'object');
CREATE INDEX IF NOT EXISTS insight_conversations_ai_agent_idx
  ON insight_conversations (tenant_id, ai_agent_id, ended_at) WHERE ai_agent_id IS NOT NULL;

-- A scorecard applies to people (agents) or to AI agents; each kind has its own default. An AI
-- scorecard may name the AI agents it is for (empty: the default decides).
ALTER TABLE insight_scorecards
  ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT 'agents' CHECK (applies_to IN ('agents', 'ai_agents')),
  ADD COLUMN IF NOT EXISTS ai_agent_ids text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(ai_agent_ids) <= 100);
DROP INDEX IF EXISTS insight_scorecards_one_default;
CREATE UNIQUE INDEX IF NOT EXISTS insight_scorecards_one_default_per_kind
  ON insight_scorecards (tenant_id, applies_to) WHERE is_default;

ALTER TABLE insight_evaluations
  ADD COLUMN IF NOT EXISTS ai_agent_id text CHECK (length(ai_agent_id) BETWEEN 1 AND 100);
CREATE INDEX IF NOT EXISTS insight_evaluations_ai_agent_idx
  ON insight_evaluations (tenant_id, ai_agent_id, evaluated_at) WHERE ai_agent_id IS NOT NULL;

-- Wrap-ups are the people's after-call work (P2-12): summaries of AI-only conversations stay out.
-- Same view as 080 with the filter; report readers need the column for it.
GRANT SELECT (ai_agent_id) ON insight_conversations TO zen_report_reader;
CREATE OR REPLACE VIEW rpt_wrapups WITH (security_invoker = true) AS
SELECT s.tenant_id, c.call_id, c.channel, c.agent_extension, c.queue_id, c.language, c.ended_at, s.generated_at,
       CASE WHEN s.generated_at IS NOT NULL AND c.ended_at IS NOT NULL
            THEN greatest(extract(epoch FROM s.generated_at - c.ended_at), 0)::double precision END AS ready_seconds,
       s.method, s.status, s.edited, s.reason, s.disposition, s.confirmed_at,
       coalesce(c.ended_at, s.generated_at, s.created_at) AS at
  FROM insight_summaries s
  JOIN insight_conversations c ON c.tenant_id = s.tenant_id AND c.id = s.conversation_id
 WHERE c.ai_agent_id IS NULL OR c.agent_id IS NOT NULL OR c.agent_extension IS NOT NULL;
