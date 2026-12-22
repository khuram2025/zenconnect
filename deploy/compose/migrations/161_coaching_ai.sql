-- 161: AI coaching moments and written feedback (ADR 0060). Owners: services/conv-intel (insight_coaching),
-- services/web-admin (the coach_* tables).
--
--   * coach_settings: whether the AI reads each finished call for moments worth talking about. No row = OFF: it is
--     one more AI request for every call, and it is about people's work, so an administrator decides.
--   * insight_coaching: what the AI found in one conversation. Every quote was checked against the transcript before
--     it is stored. Deleted with the conversation (retention, data erasure).
--   * coach_moments: 'improve' and 'praise' moments from the AI next to those from scoring. A moment now belongs to
--     its conversation, so its quote goes when the conversation is erased.
--   * coach_feedback: what a supervisor sent to an agent, in the supervisor's words, and the agent's answer.
--     The AI only drafts; nothing is stored here until a person presses Send.

CREATE TABLE coach_settings (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  ai_moments  boolean NOT NULL DEFAULT false,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE insight_coaching (
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  moments          jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(moments) = 'array' AND jsonb_array_length(moments) <= 5),
  model            text CHECK (length(model) <= 200),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE coach_moments
  ADD COLUMN conversation_id uuid,
  ADD COLUMN quote text CHECK (length(quote) <= 300 AND quote !~ '[0-9]{13,19}'),
  ADD COLUMN suggestion text CHECK (length(suggestion) <= 500),
  DROP CONSTRAINT coach_moments_source_check,
  DROP CONSTRAINT coach_moments_kind_check,
  DROP CONSTRAINT coach_moments_status_check;
ALTER TABLE coach_moments
  ADD CONSTRAINT coach_moments_source_check CHECK (source IN ('evaluation', 'manual', 'ai')),
  ADD CONSTRAINT coach_moments_kind_check CHECK (kind IN ('auto_fail', 'missed', 'manual', 'improve', 'praise')),
  ADD CONSTRAINT coach_moments_status_check CHECK (status IN ('open', 'clipped', 'dismissed', 'sent'));
UPDATE coach_moments m SET conversation_id = e.conversation_id
  FROM insight_evaluations e WHERE e.id = m.evaluation_id AND e.tenant_id = m.tenant_id;
ALTER TABLE coach_moments
  ADD FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE;
CREATE INDEX coach_moments_conversation ON coach_moments (tenant_id, conversation_id) WHERE conversation_id IS NOT NULL;
-- An AI moment is flagged once: criterion_id is its number within the conversation.
CREATE UNIQUE INDEX coach_moments_ai ON coach_moments (tenant_id, conversation_id, criterion_id) WHERE source = 'ai';

CREATE TABLE coach_feedback (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_user_id  uuid NOT NULL,
  body           text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  moment_ids     uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(moment_ids) <= 10),
  ai_drafted     boolean NOT NULL DEFAULT false,           -- the words started as an AI draft
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  read_at        timestamptz,
  reply          text CHECK (length(reply) BETWEEN 1 AND 1000),
  replied_at     timestamptz,
  CHECK ((reply IS NULL) = (replied_at IS NULL))
);
CREATE INDEX coach_feedback_agent ON coach_feedback (tenant_id, agent_user_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['coach_settings', 'insight_coaching', 'coach_feedback'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON coach_settings, insight_coaching, coach_feedback TO zen_app;

SELECT cfg_track_table('coach_settings', 'AI', 'Coaching moments');
