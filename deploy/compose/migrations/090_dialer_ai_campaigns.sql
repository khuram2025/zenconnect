-- 090: outbound campaigns run by a named AI agent, per-call AI results, best-time groups and the write-back
-- of each attempt to the company's CRM (build plan P4-08, P4-11, P4-14; ADR 0012 sections 10-12).
--
-- * dialer_campaigns: mode 'ai_agent' (the dialer hands every live answer to the AI agent in ai_agent_id
--   instead of an ACD queue). Such a campaign needs no queue of its own: the AI agent hands callers who ask for a
--   person to its own handover queue. People campaigns still need queue_id and queue_number.
-- * dialer_attempts: what the AI did on the call (from voice.ended), the best-time group the record was in when
--   it was dialled (P4-11: connect rate with and without best time), and the state of the CRM write
--   (P4-14: one record in the source system per completed attempt, idempotent on the attempt id).
--
-- Owner: services/dialer. Tables keep FORCE RLS from 012; zen_app keeps its grants. zen_report_reader gets the new
-- columns except the AI summary, the CRM record id and the CRM error text (personal or outside-system data).
-- The CRM writer runs for every tenant from one process: it finds the tenants with writes due through a
-- SECURITY DEFINER function that returns tenant ids only (pattern of 012's dialer_active_tenants).

ALTER TABLE dialer_campaigns DROP CONSTRAINT IF EXISTS dialer_campaigns_mode_check;
ALTER TABLE dialer_campaigns ADD CONSTRAINT dialer_campaigns_mode_check
  CHECK (mode IN ('preview', 'progressive', 'predictive', 'power', 'ai_agent'));
ALTER TABLE dialer_campaigns ALTER COLUMN queue_id DROP NOT NULL;
ALTER TABLE dialer_campaigns ALTER COLUMN queue_number DROP NOT NULL;
ALTER TABLE dialer_campaigns ADD COLUMN ai_agent_id text CHECK (ai_agent_id ~ '^[a-z][a-z0-9_-]{1,39}$');
ALTER TABLE dialer_campaigns ADD CONSTRAINT dialer_campaigns_queue_or_ai_check
  CHECK ((mode = 'ai_agent' AND ai_agent_id IS NOT NULL)
         OR (mode <> 'ai_agent' AND queue_id IS NOT NULL AND queue_number IS NOT NULL));

ALTER TABLE dialer_attempts
  ADD COLUMN ai_agent_id       text,
  ADD COLUMN ai_session_id     text CHECK (length(ai_session_id) <= 64),
  ADD COLUMN ai_started_at     timestamptz,
  ADD COLUMN ai_ended_at       timestamptz,
  ADD COLUMN ai_outcome        text CHECK (ai_outcome IN ('contained', 'handoff', 'abandoned', 'error')),
  ADD COLUMN ai_flow_outcome   text CHECK (length(ai_flow_outcome) <= 64),
  ADD COLUMN ai_handoff_reason text CHECK (length(ai_handoff_reason) <= 64),
  ADD COLUMN ai_disclosed      boolean,
  -- the AI's written summary of the call: personal data, left out of reporting
  ADD COLUMN ai_summary        text CHECK (length(ai_summary) <= 2000),
  ADD COLUMN best_time_group   text CHECK (best_time_group IN ('best_time', 'control', 'no_history')),
  ADD COLUMN best_hour         smallint CHECK (best_hour BETWEEN 0 AND 23),
  ADD COLUMN crm_status        text CHECK (crm_status IN ('pending', 'written', 'failed', 'skipped')),
  ADD COLUMN crm_attempts      integer NOT NULL DEFAULT 0 CHECK (crm_attempts >= 0),
  ADD COLUMN crm_next_at       timestamptz,
  ADD COLUMN crm_written_at    timestamptz,
  ADD COLUMN crm_ref           text CHECK (length(crm_ref) <= 200),
  ADD COLUMN crm_run_id        text CHECK (length(crm_run_id) <= 64),
  ADD COLUMN crm_error         text CHECK (length(crm_error) <= 300);

CREATE INDEX dialer_attempts_crm_due_idx ON dialer_attempts (tenant_id, crm_next_at) WHERE crm_status = 'pending';
CREATE INDEX dialer_attempts_call_idx ON dialer_attempts (tenant_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX dialer_attempts_ended_idx ON dialer_attempts (tenant_id, ended_at);

-- Tenants with CRM writes due (ids only; nothing else crosses tenants).
CREATE FUNCTION dialer_crm_due_tenants(due timestamptz) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT DISTINCT tenant_id FROM dialer_attempts WHERE crm_status = 'pending' AND crm_next_at <= due $$;
ALTER FUNCTION dialer_crm_due_tenants(timestamptz) OWNER TO zen_definer;
CREATE POLICY definer_read ON dialer_attempts FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, crm_status, crm_next_at) ON dialer_attempts TO zen_definer;
REVOKE ALL ON FUNCTION dialer_crm_due_tenants(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dialer_crm_due_tenants(timestamptz) TO zen_app;

-- Reporting: the new columns without the summary, the CRM record id or the CRM error.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_report_reader') THEN
    GRANT SELECT (ai_agent_id, ai_session_id, ai_started_at, ai_ended_at, ai_outcome, ai_flow_outcome, ai_handoff_reason,
                  ai_disclosed, best_time_group, best_hour, crm_status, crm_attempts, crm_written_at)
      ON dialer_attempts TO zen_report_reader;
  END IF;
END $$;
