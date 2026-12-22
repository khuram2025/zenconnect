-- 163: workforce management, step 1: planning rules, forecast changes, shift templates and shifts (ADR 0163).
--
-- Owner: services/web-admin (routes/workforce.ts). services/reporting reads wfm_settings and
-- wfm_forecast_adjustments for the workload forecast.
--
--   * wfm_shifts is the plan supervisors work on. Agents never see it: publishing copies it to
--     wfm_published_shifts (same ids), which is what agents see and what adherence is measured against.
--   * activities are the breaks and other planned time inside a shift:
--     [{"kind": "break|lunch|meeting|training", "offset": <minutes from the shift's start>, "minutes": <length>}].
--   * One agent never has two shifts at the same time, in the plan or as published.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE wfm_settings (
  tenant_id                uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  -- Calls to answer within the queue's own service level seconds.
  sla_target_pct           smallint NOT NULL DEFAULT 80 CHECK (sla_target_pct BETWEEN 50 AND 99),
  max_occupancy_pct        smallint NOT NULL DEFAULT 85 CHECK (max_occupancy_pct BETWEEN 50 AND 100),
  -- Unplanned absence. Breaks are planned inside the shifts, so they do not belong here.
  shrinkage_pct            smallint NOT NULL DEFAULT 10 CHECK (shrinkage_pct BETWEEN 0 AND 60),
  -- Being off schedule for no longer than this is not counted.
  adherence_grace_minutes  smallint NOT NULL DEFAULT 5 CHECK (adherence_grace_minutes BETWEEN 0 AND 60),
  trades_need_approval     boolean NOT NULL DEFAULT true,
  updated_by               uuid,
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- A supervisor's change to the forecast of one queue on one day (a holiday, a promotion).
CREATE TABLE wfm_forecast_adjustments (
  tenant_id   uuid NOT NULL,
  queue_id    uuid NOT NULL,
  day         date NOT NULL,
  percent     smallint NOT NULL CHECK (percent BETWEEN -100 AND 500 AND percent <> 0),
  note        text CHECK (length(note) <= 200),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, queue_id, day),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES acd_queues (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE wfm_shift_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  start_time  time NOT NULL,
  minutes     integer NOT NULL CHECK (minutes BETWEEN 15 AND 960),
  activities  jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(activities) = 'array'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE wfm_shifts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_id    uuid NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  activities  jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(activities) = 'array'),
  note        text CHECK (length(note) <= 200),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '16 hours'),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE,
  -- Checked per statement, so one UPDATE can exchange two agents' shifts.
  CONSTRAINT wfm_shifts_overlap EXCLUDE USING gist (agent_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX wfm_shifts_time_idx ON wfm_shifts (tenant_id, starts_at);

CREATE TABLE wfm_published_shifts (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_id      uuid NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  activities    jsonb NOT NULL DEFAULT '[]',
  note          text,
  published_by  uuid,
  published_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_published_shifts_overlap EXCLUDE USING gist (agent_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX wfm_published_shifts_time_idx ON wfm_published_shifts (tenant_id, starts_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['wfm_settings', 'wfm_forecast_adjustments', 'wfm_shift_templates', 'wfm_shifts', 'wfm_published_shifts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_app', t);
  END LOOP;
END $$;

SELECT cfg_track_table('wfm_settings', 'Workforce', 'Planning rules');
SELECT cfg_track_table('wfm_shift_templates', 'Workforce', 'Shift template');
