-- Copilot action approvals (build plan P2-11 follow-up to P3-04). Owner: services/conv-intel.
--
-- When an agent runs a copilot action that the company's policy reserves for a supervisor (the AI gateway
-- answers needs_approval), conv-intel files a request here instead of dropping it. Supervisors see it next
-- to the voice agent's approvals (wallboard, Integrations); one of them approves or refuses, and on approval
-- conv-intel authorizes again with that person's approval and runs the action for the agent. A request that
-- nobody answers in time expires and nothing runs.
--
-- The arguments are kept only while the request waits (the approver must see what will run); they are
-- cleared when it is decided or expires, leaving the hash, as in insight_copilot_actions. Decided rows are
-- final: a trigger refuses any change once the status is no longer pending, except linking the run made on
-- approval (copilot_action_id, once).

CREATE TABLE insight_copilot_approvals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  conversation_id    uuid NOT NULL,
  call_id            text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 200),
  agent_extension    text CHECK (length(agent_extension) <= 32),
  suggestion_id      uuid,
  tool               text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  arguments          jsonb CHECK (arguments IS NULL OR (jsonb_typeof(arguments) = 'object' AND length(arguments::text) <= 4000)),
  args_sha256        text NOT NULL CHECK (args_sha256 ~ '^[0-9a-f]{64}$'),
  reasons            text[] NOT NULL DEFAULT '{}',
  approver_roles     text[] NOT NULL CHECK (cardinality(approver_roles) BETWEEN 1 AND 8),
  tool_call_id       text NOT NULL CHECK (length(tool_call_id) <= 100),
  customer_confirmed boolean NOT NULL DEFAULT false,
  requested_by       text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 200),
  requested_roles    text[] NOT NULL DEFAULT '{}',
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'refused', 'expired')),
  decided_by         text CHECK (length(decided_by) <= 200),
  decided_role       text CHECK (length(decided_role) <= 64),
  decided_at         timestamptz,
  note               text CHECK (length(note) <= 500),
  copilot_action_id  uuid,                                   -- the run made on approval
  expires_at         timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (arguments IS NOT NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (status NOT IN ('approved', 'refused') OR (decided_by IS NOT NULL AND decided_role IS NOT NULL)),
  CHECK (expires_at > created_at),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_copilot_approvals_pending ON insight_copilot_approvals (tenant_id, created_at) WHERE status = 'pending';
CREATE INDEX insight_copilot_approvals_conv ON insight_copilot_approvals (tenant_id, conversation_id, created_at);

CREATE OR REPLACE FUNCTION insight_copilot_approvals_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' THEN
    -- The one change allowed afterwards: linking the run made on approval, once.
    IF OLD.copilot_action_id IS NULL AND NEW.copilot_action_id IS NOT NULL
       AND (to_jsonb(NEW) - 'copilot_action_id') = (to_jsonb(OLD) - 'copilot_action_id') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'copilot approval % is already %', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.conversation_id <> OLD.conversation_id OR NEW.tool <> OLD.tool
     OR NEW.args_sha256 <> OLD.args_sha256 OR NEW.requested_by <> OLD.requested_by OR NEW.tool_call_id <> OLD.tool_call_id
     OR NEW.approver_roles <> OLD.approver_roles OR NEW.expires_at <> OLD.expires_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'only the decision of copilot approval % can change', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER insight_copilot_approvals_final BEFORE UPDATE ON insight_copilot_approvals
  FOR EACH ROW EXECUTE FUNCTION insight_copilot_approvals_final();

ALTER TABLE insight_copilot_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE insight_copilot_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON insight_copilot_approvals FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON insight_copilot_approvals TO zen_app;

-- A run made on a supervisor's approval names the request and the approver.
ALTER TABLE insight_copilot_actions ADD COLUMN IF NOT EXISTS approval_id uuid;
ALTER TABLE insight_copilot_actions ADD COLUMN IF NOT EXISTS approved_by text CHECK (length(approved_by) <= 200);

-- Tenants with a waiting request past its time (conv-intel expires them per tenant under RLS).
CREATE POLICY definer_read ON insight_copilot_approvals FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, status, expires_at) ON insight_copilot_approvals TO zen_definer;
CREATE FUNCTION insight_copilot_approvals_due() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT a.tenant_id FROM public.insight_copilot_approvals a
   WHERE a.status = 'pending' AND a.expires_at <= now()
$$;
ALTER FUNCTION insight_copilot_approvals_due() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION insight_copilot_approvals_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION insight_copilot_approvals_due() TO zen_app;
