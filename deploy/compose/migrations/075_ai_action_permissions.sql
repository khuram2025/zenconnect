-- Company AI action permissions (build plan P3-03, ADR 0023 section 8). Owner: services/ai-gateway.
--
-- One row per action (a tool in the AI gateway's policy) and actor: an AI agent (agent:<id>), all AI
-- agents (ai_agent), the copilot, the chat bot, people by role (role:<role>) or everyone (*). The row says
-- what the action needs for that actor (allow, confirm, approve, deny), who may approve, and an amount
-- limit (args.amount above it is refused). Rows only make the policy file stricter. A tool with no rows
-- follows the policy file; once it has rows, an actor that no row names is denied (default deny).
-- The gateway caches rows for 30 s, so a change applies within a minute. Changes are audited
-- (ai.permissions.changed) by the gateway in the same transaction.

CREATE TABLE ai_action_permissions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  tool            text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{1,63}$'),
  actor           text NOT NULL CHECK (actor ~ '^(\*|ai_agent|copilot|chat_bot|agent:[a-z0-9][a-z0-9_-]{0,63}|role:[a-z_]{1,40})$'),
  effect          text NOT NULL CHECK (effect IN ('allow', 'confirm', 'approve', 'deny')),
  max_amount      numeric(14, 2) CHECK (max_amount > 0),
  approver_roles  text[] NOT NULL DEFAULT '{}'
                  CHECK (cardinality(approver_roles) <= 5
                         AND array_to_string(approver_roles, ',') ~ '^([a-z_]{1,40}(,[a-z_]{1,40})*)?$'),
  note            text CHECK (length(note) <= 200),
  updated_by      uuid,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, tool, actor)
);

ALTER TABLE ai_action_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_action_permissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_action_permissions FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_action_permissions TO zen_app;
