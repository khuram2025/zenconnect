-- 103: report readers can read wrap-ups again (fixes 100).
-- 100 filtered rpt_wrapups on insight_conversations.agent_id, which zen_report_reader may not read (080 keeps
-- agent user ids out of reports), so every "wrapups" report failed with permission denied for that role
-- (found by phase2s: "How many wrap-ups were edited by agents this month?"). The test is now a stored column,
-- ai_only (an AI agent handled it and no person did), which report readers may read; agent ids stay hidden.

ALTER TABLE insight_conversations
  ADD COLUMN ai_only boolean GENERATED ALWAYS AS
    (ai_agent_id IS NOT NULL AND agent_id IS NULL AND agent_extension IS NULL) STORED;
GRANT SELECT (ai_only) ON insight_conversations TO zen_report_reader;

CREATE OR REPLACE VIEW rpt_wrapups WITH (security_invoker = true) AS
SELECT s.tenant_id, c.call_id, c.channel, c.agent_extension, c.queue_id, c.language, c.ended_at, s.generated_at,
       CASE WHEN s.generated_at IS NOT NULL AND c.ended_at IS NOT NULL
            THEN greatest(extract(epoch FROM s.generated_at - c.ended_at), 0)::double precision END AS ready_seconds,
       s.method, s.status, s.edited, s.reason, s.disposition, s.confirmed_at,
       coalesce(c.ended_at, s.generated_at, s.created_at) AS at
  FROM insight_summaries s
  JOIN insight_conversations c ON c.tenant_id = s.tenant_id AND c.id = s.conversation_id
 WHERE NOT c.ai_only;
