-- Wrap-up at hang-up (build plan P2-12): the summary conv-intel drafts when a call ends now carries a contact
-- reason from the company's own list (conv-intel settings "reasons") next to the outcome (the disposition list),
-- remembers what it proposed so an agent's changes can be measured, and when it was ready.
--
--   reason                  the reason code the summary holds (the agent's choice once confirmed)
--   generated_disposition   outcome the draft proposed
--   generated_reason        reason the draft proposed
--   generated_at            when the draft was written (ready time = generated_at - conversation ended_at)
--   edited                  set when the agent confirms: true if the text, outcome or reason differs from the
--                           draft, false if accepted as is, null when there was no draft (written by hand)
--
-- The reason is copied to the conversation facts (068 rpt_conversations.reason, by call id) whenever a summary
-- is written or confirmed, and filled in when the facts row is created after the summary.
-- rpt_wrapups (security_invoker) is reporting's "wrapups" source: ready time, confirmed, edited share.
-- Tenant tables under FORCE RLS; both services connect as zen_app.

ALTER TABLE insight_summaries
  ADD COLUMN reason                text CHECK (length(reason) BETWEEN 1 AND 60),
  ADD COLUMN generated_disposition text CHECK (length(generated_disposition) <= 60),
  ADD COLUMN generated_reason      text CHECK (length(generated_reason) <= 60),
  ADD COLUMN generated_at          timestamptz,
  ADD COLUMN edited                boolean,
  ADD CONSTRAINT insight_summaries_edited_when_confirmed CHECK (edited IS NULL OR status = 'confirmed');

CREATE INDEX insight_summaries_generated_idx ON insight_summaries (tenant_id, generated_at) WHERE generated_at IS NOT NULL;

-- Summary -> conversation facts. Runs as the writer (zen_app, company set), so RLS keeps it in the company.
CREATE FUNCTION insight_summary_reason_to_facts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE public.rpt_conversations r SET reason = NEW.reason
    FROM public.insight_conversations c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.conversation_id
     AND r.tenant_id = c.tenant_id AND r.call_id = c.call_id
     AND r.reason IS DISTINCT FROM NEW.reason;
  RETURN NULL;
END $$;
CREATE TRIGGER insight_summaries_reason AFTER INSERT OR UPDATE OF reason ON insight_summaries
  FOR EACH ROW EXECUTE FUNCTION insight_summary_reason_to_facts();

-- Facts row created after the summary (reporting refreshes on call events): take the summary's reason.
CREATE FUNCTION rpt_conversation_reason_from_summary() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.reason IS NULL AND NEW.call_id IS NOT NULL THEN
    SELECT s.reason INTO NEW.reason
      FROM public.insight_conversations c
      JOIN public.insight_summaries s ON s.tenant_id = c.tenant_id AND s.conversation_id = c.id
     WHERE c.tenant_id = NEW.tenant_id AND c.call_id = NEW.call_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rpt_conversations_reason BEFORE INSERT ON rpt_conversations
  FOR EACH ROW EXECUTE FUNCTION rpt_conversation_reason_from_summary();

CREATE VIEW rpt_wrapups WITH (security_invoker = true) AS
SELECT s.tenant_id, c.call_id, c.channel, c.agent_extension, c.queue_id, c.language, c.ended_at, s.generated_at,
       CASE WHEN s.generated_at IS NOT NULL AND c.ended_at IS NOT NULL
            THEN greatest(extract(epoch FROM s.generated_at - c.ended_at), 0)::double precision END AS ready_seconds,
       s.method, s.status, s.edited, s.reason, s.disposition, s.confirmed_at,
       coalesce(c.ended_at, s.generated_at, s.created_at) AS at
  FROM insight_summaries s
  JOIN insight_conversations c ON c.tenant_id = s.tenant_id AND c.id = s.conversation_id;
GRANT SELECT ON rpt_wrapups TO zen_app;

-- Report queries (013 zen_report_reader): no summary text, no agent user ids.
GRANT SELECT (tenant_id, conversation_id, method, status, edited, reason, disposition, generated_at, confirmed_at,
              created_at)
  ON insight_summaries TO zen_report_reader;
GRANT SELECT (tenant_id, id, call_id, channel, agent_extension, queue_id, language, ended_at)
  ON insight_conversations TO zen_report_reader;
GRANT SELECT ON rpt_wrapups TO zen_report_reader;
