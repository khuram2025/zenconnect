-- 160: supervisors listen to, whisper on and barge into live calls (ADR 0060). Owner: services/web-admin.
--
--   * live_monitor_settings: the company's choice. No row = OFF. When a company turns it on without changing
--     anything else: supervisors and administrators, calls that came through a queue only, and the agent is
--     always told (a banner on their screen and a beep on their phone).
--     The three *_seconds columns say when the live team page marks an agent (long call, long away, long wrap-up).
--   * live_monitor_sessions: one row per time a supervisor joined a call: who, whose call, how, how long, whether
--     the agent was told and why it ended. The row is written before the phone system is asked, so there is no
--     listening without a record. No caller number or name is kept here. Rows cannot be deleted by the service.

CREATE TABLE live_monitor_settings (
  tenant_id             uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  enabled               boolean NOT NULL DEFAULT false,
  who                   text NOT NULL DEFAULT 'supervisors' CHECK (who IN ('supervisors', 'admins')),
  modes                 text[] NOT NULL DEFAULT '{listen,whisper,barge}'
                          CHECK (cardinality(modes) BETWEEN 1 AND 3 AND modes <@ ARRAY['listen', 'whisper', 'barge']),
  notify_agent          boolean NOT NULL DEFAULT true,
  include_direct_calls  boolean NOT NULL DEFAULT false,
  long_call_seconds     integer NOT NULL DEFAULT 600 CHECK (long_call_seconds BETWEEN 60 AND 14400),
  long_away_seconds     integer NOT NULL DEFAULT 900 CHECK (long_away_seconds BETWEEN 60 AND 14400),
  long_wrap_seconds     integer NOT NULL DEFAULT 180 CHECK (long_wrap_seconds BETWEEN 30 AND 14400),
  updated_by            uuid,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE live_monitor_sessions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id               uuid NOT NULL,
  supervisor_user_id    uuid NOT NULL,
  supervisor_name       text NOT NULL CHECK (length(supervisor_name) <= 200),
  supervisor_extension  text CHECK (length(supervisor_extension) <= 32),
  agent_extension       text NOT NULL CHECK (length(agent_extension) <= 32),
  agent_user_id         uuid,
  agent_name            text CHECK (length(agent_name) <= 200),
  queue_id              uuid,
  queue_name            text CHECK (length(queue_name) <= 200),
  mode                  text NOT NULL CHECK (mode IN ('listen', 'whisper', 'barge')),
  modes_used            text[] NOT NULL DEFAULT '{}',          -- in the order they were used, once each
  agent_notified        boolean NOT NULL,
  simulated             boolean NOT NULL DEFAULT false,        -- a demo company's simulated call
  state                 text NOT NULL DEFAULT 'ringing' CHECK (state IN ('ringing', 'active', 'paused', 'ended')),
  started_at            timestamptz NOT NULL DEFAULT now(),
  joined_at             timestamptz,                           -- the supervisor's phone answered; null = never heard anything
  ended_at              timestamptz,
  end_reason            text CHECK (length(end_reason) <= 40),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL))
);
CREATE INDEX live_monitor_sessions_recent ON live_monitor_sessions (tenant_id, started_at DESC);
CREATE INDEX live_monitor_sessions_open ON live_monitor_sessions (tenant_id) WHERE state <> 'ended';
-- A supervisor is on one call at a time.
CREATE UNIQUE INDEX live_monitor_sessions_one_each ON live_monitor_sessions (tenant_id, supervisor_user_id) WHERE state <> 'ended';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['live_monitor_settings', 'live_monitor_sessions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON live_monitor_settings, live_monitor_sessions TO zen_app;

-- Companies with a session still open, so web-admin can check them against the phone system after a restart.
CREATE FUNCTION live_monitor_open_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT DISTINCT s.tenant_id FROM public.live_monitor_sessions s WHERE s.state <> 'ended'
$$;
ALTER FUNCTION live_monitor_open_tenants() OWNER TO zen_definer;
CREATE POLICY open_tenants ON live_monitor_sessions FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, state) ON live_monitor_sessions TO zen_definer;
REVOKE ALL ON FUNCTION live_monitor_open_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION live_monitor_open_tenants() TO zen_app;

SELECT cfg_track_table('live_monitor_settings', 'Queues', 'Listening to live calls');
