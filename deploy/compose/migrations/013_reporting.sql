-- 013: reporting and analytics (services/reporting). See docs/adr/0013-reporting.md.
-- Owner: services/reporting. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 001 (tenants), 002 (cdrs), 003 (zen_definer), 006 (acd_queues, acd_agents).
--
-- Report facts (rpt_queue_legs ... rpt_qa_evaluations) are built by the reporting service from
-- JetStream events (ZC_QUEUE, ZC_AGENT, ZC_CALL, ZC_VOICE, ZC_INSIGHT). Report queries run in
-- READ ONLY transactions as zen_report_reader, a NOLOGIN role that can only read report
-- inputs; zen_app switches to it with SET LOCAL ROLE. Row-level security applies to it too.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_report_reader') THEN
    CREATE ROLE zen_report_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_report_reader;
-- zen_app may SET ROLE to the reader but does not inherit its privileges.
GRANT zen_report_reader TO zen_app WITH INHERIT FALSE, SET TRUE;

-- One row per queue visit of a contact (an internal overflow to another ACD queue starts a new leg).
CREATE TABLE rpt_queue_legs (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  contact_id           uuid NOT NULL,
  call_id              text,
  queue_id             uuid NOT NULL,
  channel              text NOT NULL DEFAULT 'voice',
  leg_started_at       timestamptz NOT NULL,
  contact_enqueued_at  timestamptz NOT NULL,
  priority             smallint,
  language             text,
  intent               text,
  answered_at          timestamptz,
  agent_id             uuid,
  extension            text,
  wait_seconds         double precision,   -- ACD definition: from first enqueue to answer or end
  within_sla           boolean,
  ended_at             timestamptz,
  outcome              text CHECK (outcome IN ('completed', 'abandoned', 'overflowed')),
  short_abandon        boolean NOT NULL DEFAULT false,
  overflow_reason      text,
  overflow_target      jsonb,
  talk_seconds         double precision,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, contact_id, leg_started_at)
);
CREATE INDEX rpt_queue_legs_time_idx ON rpt_queue_legs (tenant_id, leg_started_at);
CREATE INDEX rpt_queue_legs_contact_idx ON rpt_queue_legs (tenant_id, contact_id);
CREATE INDEX rpt_queue_legs_call_idx ON rpt_queue_legs (tenant_id, call_id);

-- One row per offer of a contact to an agent.
CREATE TABLE rpt_offers (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  contact_id    uuid NOT NULL,
  attempt       integer NOT NULL,
  queue_id      uuid,
  call_id       text,
  agent_id      uuid,
  extension     text,
  offered_at    timestamptz NOT NULL,
  result        text NOT NULL DEFAULT 'pending' CHECK (result IN ('pending', 'answered', 'failed', 'cancelled')),
  cause         text,
  wait_seconds  double precision,
  UNIQUE (tenant_id, contact_id, attempt)
);
CREATE INDEX rpt_offers_time_idx ON rpt_offers (tenant_id, offered_at);

-- Agent state intervals; ended_at is NULL for the agent's current state.
CREATE TABLE rpt_agent_states (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_id      uuid NOT NULL,
  extension     text,
  display_name  text,
  state         text NOT NULL,
  reason        text,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  contact_id    uuid,
  queue_id      uuid,
  UNIQUE (tenant_id, agent_id, started_at)
);
CREATE INDEX rpt_agent_states_time_idx ON rpt_agent_states (tenant_id, started_at);
CREATE INDEX rpt_agent_states_open_idx ON rpt_agent_states (tenant_id) WHERE ended_at IS NULL;
CREATE INDEX rpt_agent_states_contact_idx ON rpt_agent_states (tenant_id, contact_id) WHERE contact_id IS NOT NULL;

-- Call facts from pbx-control (ADR 0004): direction and who answered, which cdrs lacks.
-- Holds caller numbers (personal data); purged after the tenant's retention period.
CREATE TABLE rpt_calls (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id                text NOT NULL,
  sip_call_id            text,
  direction              text,
  caller_id_number       text,
  caller_id_name         text,
  destination_number     text,
  extensions             text[] NOT NULL DEFAULT '{}',
  answered_by_extension  text,
  contact_id             uuid,
  queue_id               uuid,
  origin                 jsonb,
  started_at             timestamptz NOT NULL,
  answered_at            timestamptz,
  ended_at               timestamptz,
  duration_sec           integer,
  billsec                integer,
  hangup_cause           text,
  recording              boolean,
  UNIQUE (tenant_id, call_id)
);
CREATE INDEX rpt_calls_time_idx ON rpt_calls (tenant_id, started_at);

-- AI agent sessions (zc.<tid>.voice.ended from services/voice-agent).
CREATE TABLE rpt_ai_sessions (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  session_id      text NOT NULL,
  call_id         text,
  channel         text NOT NULL DEFAULT 'voice',
  agent_name      text,
  flow_id         text,
  language        text,
  intent          text,
  started_at      timestamptz NOT NULL,
  ended_at        timestamptz,
  duration_sec    double precision,
  turns           integer,
  outcome         text NOT NULL,
  handoff_reason  text,
  handoff_queue   text,
  contact_id      uuid,
  agent_id        text,
  flow_outcome    text,
  languages_used  text[] NOT NULL DEFAULT '{}',
  tools_called    integer,
  barge_ins       integer,
  ai_profile      text,
  UNIQUE (tenant_id, session_id)
);
CREATE INDEX rpt_ai_sessions_time_idx ON rpt_ai_sessions (tenant_id, started_at);

-- Quality evaluations (zc.<tid>.insight.evaluation_completed); latest version per evaluation.
CREATE TABLE rpt_qa_evaluations (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  evaluation_id       text NOT NULL,
  call_id             text,
  contact_id          uuid,
  agent_id            uuid,
  extension           text,
  queue_id            uuid,
  scorecard_id        text,
  scorecard_name      text,
  scorecard_version   text,
  score_pct           double precision,
  passed              boolean,
  auto_fail           boolean,
  evaluator           text,
  status              text,
  evaluated_at        timestamptz NOT NULL,
  sections            jsonb,
  customer_sentiment  text,
  UNIQUE (tenant_id, evaluation_id)
);
CREATE INDEX rpt_qa_evaluations_time_idx ON rpt_qa_evaluations (tenant_id, evaluated_at);

-- Per-tenant report settings. time_zone moves to tenants when telephony adds one.
CREATE TABLE rpt_settings (
  tenant_id                  uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  time_zone                  text NOT NULL DEFAULT 'UTC' CHECK (length(time_zone) BETWEEN 1 AND 64),
  week_start                 smallint NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 0 AND 6),
  retention_days             integer NOT NULL DEFAULT 400 CHECK (retention_days BETWEEN 30 AND 3660),
  allowed_recipient_domains  text[] NOT NULL DEFAULT '{}',
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rpt_saved_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description  text CHECK (length(description) <= 1000),
  spec         jsonb NOT NULL,
  chart        jsonb,
  visibility   text NOT NULL DEFAULT 'tenant' CHECK (visibility IN ('private', 'tenant')),
  owner_id     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);

CREATE TABLE rpt_dashboards (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description  text CHECK (length(description) <= 1000),
  widgets      jsonb NOT NULL,
  visibility   text NOT NULL DEFAULT 'tenant' CHECK (visibility IN ('private', 'tenant')),
  owner_id     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE rpt_schedules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  report        jsonb NOT NULL,          -- {"standard": "<key>"} or {"saved_id": "<uuid>"}, plus filters
  period        text NOT NULL,
  format        text NOT NULL DEFAULT 'csv' CHECK (format IN ('csv', 'xlsx')),
  frequency     text NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  at_time       time NOT NULL DEFAULT '06:00',
  weekday       smallint CHECK (weekday BETWEEN 0 AND 6),
  month_day     smallint CHECK (month_day BETWEEN 1 AND 28),
  time_zone     text NOT NULL DEFAULT 'UTC',
  recipients    text[] NOT NULL DEFAULT '{}',
  enabled       boolean NOT NULL DEFAULT true,
  next_run_at   timestamptz,
  last_run_at   timestamptz,
  last_status   text,
  owner_id      text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rpt_schedules_due_idx ON rpt_schedules (next_run_at) WHERE enabled;

-- Generated report files (scheduled or on request), kept for download for 30 days.
CREATE TABLE rpt_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  schedule_id     uuid,
  title           text NOT NULL,
  report          jsonb NOT NULL,
  format          text NOT NULL,
  status          text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  period_from     timestamptz,
  period_to       timestamptz,
  row_count       integer,
  filename        text,
  content_type    text,
  content         bytea,
  size_bytes      integer,
  error           text,
  delivered_to    text[] NOT NULL DEFAULT '{}',
  delivery_error  text,
  requested_by    text NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES rpt_schedules (tenant_id, id) ON DELETE SET NULL (schedule_id)
);
CREATE INDEX rpt_runs_tenant_idx ON rpt_runs (tenant_id, started_at);

-- Plain-language questions and the query the model chose (audit and evaluation).
CREATE TABLE rpt_questions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id           text NOT NULL,
  question          text NOT NULL CHECK (length(question) <= 2000),
  status            text NOT NULL CHECK (status IN ('answered', 'clarify', 'rejected', 'failed')),
  spec              jsonb,
  explanation       text,
  row_count         integer,
  narrative         text,
  narrative_source  text,
  provider          text,
  model             text,
  error             text,
  latency_ms        integer,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rpt_questions_tenant_idx ON rpt_questions (tenant_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rpt_queue_legs', 'rpt_offers', 'rpt_agent_states', 'rpt_calls', 'rpt_ai_sessions',
                           'rpt_qa_evaluations', 'rpt_settings', 'rpt_saved_reports', 'rpt_dashboards',
                           'rpt_schedules', 'rpt_runs', 'rpt_questions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON rpt_queue_legs, rpt_offers, rpt_agent_states, rpt_calls, rpt_ai_sessions,
  rpt_qa_evaluations, rpt_settings, rpt_saved_reports, rpt_dashboards, rpt_schedules, rpt_runs TO zen_app;
GRANT SELECT, INSERT, DELETE ON rpt_questions TO zen_app;

-- What report queries may read. No caller numbers or names, no recording paths, no HA1s.
GRANT SELECT ON rpt_queue_legs, rpt_offers, rpt_agent_states, rpt_ai_sessions, rpt_qa_evaluations TO zen_report_reader;
GRANT SELECT (tenant_id, call_id, direction, destination_number, extensions, answered_by_extension, contact_id,
              queue_id, started_at, answered_at, ended_at, duration_sec, billsec, hangup_cause, recording)
  ON rpt_calls TO zen_report_reader;
GRANT SELECT (tenant_id, call_uuid, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec,
              hangup_cause, context)
  ON cdrs TO zen_report_reader;
GRANT SELECT (id, tenant_id, name, display_name, number, sla_seconds) ON acd_queues TO zen_report_reader;
GRANT SELECT (id, tenant_id, display_name) ON acd_agents TO zen_report_reader;

-- Outbound dialer history (services/dialer, migration 012, ADR 0012), when its tables exist; the
-- dialer's migration makes the same grants when the role already exists. Never phone numbers,
-- disposition notes, call lists' records or the do-not-call list.
DO $$
BEGIN
  IF to_regclass('public.dialer_campaigns') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON dialer_campaigns TO zen_report_reader';
  END IF;
  IF to_regclass('public.dialer_lists') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON dialer_lists TO zen_report_reader';
  END IF;
  IF to_regclass('public.dialer_attempts') IS NOT NULL THEN
    EXECUTE (SELECT 'GRANT SELECT (' || string_agg(quote_ident(attname), ', ') || ') ON dialer_attempts TO zen_report_reader'
               FROM pg_attribute
              WHERE attrelid = 'public.dialer_attempts'::regclass AND attnum > 0 AND NOT attisdropped
                AND attname NOT IN ('phone', 'phone_e164', 'disposition_note'));
  END IF;
END $$;

-- The service runs schedules and retention for every tenant from one process, so it needs
-- tenant ids first. These functions return ids only; nothing else crosses tenants.
CREATE POLICY definer_read ON rpt_schedules FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, id, enabled, next_run_at) ON rpt_schedules TO zen_definer;

CREATE FUNCTION rpt_due_schedules(max_rows integer) RETURNS TABLE (tenant_id uuid, schedule_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, s.id FROM rpt_schedules s
   WHERE s.enabled AND s.next_run_at <= now()
   ORDER BY s.next_run_at
   LIMIT least(greatest(max_rows, 1), 1000)
$$;

-- zen_definer already reads tenants (003, policy definer_all).
CREATE FUNCTION rpt_all_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT id FROM tenants $$;

ALTER FUNCTION rpt_due_schedules(integer) OWNER TO zen_definer;
ALTER FUNCTION rpt_all_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION rpt_due_schedules(integer), rpt_all_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_due_schedules(integer), rpt_all_tenants() TO zen_app;
