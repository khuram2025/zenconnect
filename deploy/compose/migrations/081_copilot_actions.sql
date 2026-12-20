-- Copilot actions (build plan P2-11). Owner: services/conv-intel.
--
-- The copilot proposes actions from the action catalogue (services/integrations, ADR 0023) as suggestions
-- of kind 'action'; the proposal (tool and draft arguments) is in insight_suggestions.action. The agent
-- presses Run: conv-intel asks the AI gateway for the binding check under the agent's own permission and
-- the copilot's (company rows of both apply, ADR 0023 section 9), then invokes the action with the grant.
--
-- insight_copilot_actions records every attempt once it is decided, succeeded or not: who started it, the
-- tool, a hash of the arguments (the arguments themselves stay with the target system and the AI gateway's
-- redacted event), the outcome, the reason when it did not run, a short result for the transcript chip and
-- the integrations run id. Rows are written once and never changed (zen_app has SELECT and INSERT only).

ALTER TABLE insight_suggestions DROP CONSTRAINT IF EXISTS insight_suggestions_kind_check;
ALTER TABLE insight_suggestions ADD CONSTRAINT insight_suggestions_kind_check
  CHECK (kind IN ('reply', 'next_action', 'knowledge', 'compliance', 'action'));
ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS action jsonb;
ALTER TABLE insight_suggestions DROP CONSTRAINT IF EXISTS insight_suggestions_action_check;
ALTER TABLE insight_suggestions ADD CONSTRAINT insight_suggestions_action_check
  CHECK ((kind = 'action') = (action IS NOT NULL)
         AND (action IS NULL OR (jsonb_typeof(action) = 'object' AND jsonb_typeof(action -> 'tool') = 'string'
                                 AND jsonb_typeof(action -> 'arguments') = 'object' AND length(action::text) <= 4000)));
COMMENT ON COLUMN insight_suggestions.action IS
  'kind = action only: {"tool": catalogue action name, "arguments": draft arguments the agent can change before Run}.';

CREATE TABLE insight_copilot_actions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  suggestion_id    uuid,                                   -- the proposal it came from, if any
  tool             text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  args_sha256      text NOT NULL CHECK (args_sha256 ~ '^[0-9a-f]{64}$'),
  status           text NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused', 'needs_approval', 'needs_confirmation')),
  reason           text CHECK (length(reason) <= 500),
  summary          text NOT NULL CHECK (length(summary) BETWEEN 1 AND 200),
  result           jsonb CHECK (result IS NULL OR length(result::text) <= 8000),
  run_id           text CHECK (length(run_id) <= 64),          -- services/integrations action run (writes)
  grant_id         text CHECK (length(grant_id) <= 64),
  tool_call_id     text NOT NULL CHECK (length(tool_call_id) <= 100),
  by_user          text NOT NULL CHECK (length(by_user) BETWEEN 1 AND 200),
  by_roles         text[] NOT NULL DEFAULT '{}',
  customer_confirmed boolean NOT NULL DEFAULT false,
  duration_ms      integer CHECK (duration_ms >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'succeeded') = (reason IS NULL)),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_copilot_actions_conv ON insight_copilot_actions (tenant_id, conversation_id, created_at);
CREATE INDEX insight_copilot_actions_recent ON insight_copilot_actions (tenant_id, created_at DESC);

ALTER TABLE insight_copilot_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE insight_copilot_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON insight_copilot_actions FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON insight_copilot_actions TO zen_app;
