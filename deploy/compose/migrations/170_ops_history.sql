-- 170: history of the appliance's own figures, the public status page, takeovers of a standby server
-- (improvement plan, phase 5; ADR 0170). Everything here is about the site, never about one company:
-- visible only in a transaction that sets app.ops_scope = 'site' (092).

-- One row per minute (kept 2 days), per 10 minutes (15 days) and per hour (400 days). services/ops
-- writes the minutes and makes the longer steps from them. data = {"<metric>": [average, highest]}.
CREATE TABLE ops_metrics (
  step  integer NOT NULL CHECK (step IN (60, 600, 3600)),       -- seconds
  at    timestamptz NOT NULL,                                    -- start of the step
  n     integer NOT NULL CHECK (n > 0),                          -- checks in it
  data  jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND length(data::text) <= 20000),
  PRIMARY KEY (step, at)
);

-- The public status page (off until an administrator turns it on). One row.
CREATE TABLE ops_status_page (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled     boolean NOT NULL DEFAULT false,
  name_en     text NOT NULL DEFAULT '' CHECK (length(name_en) <= 120),
  name_ar     text NOT NULL DEFAULT '' CHECK (length(name_ar) <= 120),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ops_status_page DEFAULT VALUES;

-- What administrators write on it: planned work, or an incident in their own words.
CREATE TABLE ops_status_notices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('maintenance', 'incident', 'info')),
  title_en    text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160),
  title_ar    text NOT NULL DEFAULT '' CHECK (length(title_ar) <= 160),
  body_en     text NOT NULL DEFAULT '' CHECK (length(body_en) <= 2000),
  body_ar     text NOT NULL DEFAULT '' CHECK (length(body_ar) <= 2000),
  starts_at   timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz CHECK (ends_at IS NULL OR ends_at >= starts_at),   -- NULL = until somebody ends it
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_status_notices_recent_idx ON ops_status_notices (starts_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ops_metrics', 'ops_status_page', 'ops_status_notices'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY site_rows ON %I FOR ALL USING (ops_site_scope()) WITH CHECK (ops_site_scope())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops_metrics, ops_status_notices TO zen_app;
GRANT SELECT, UPDATE ON ops_status_page TO zen_app;

-- A standby server that took over is a recovery like a restore drill: same list, with its time.
ALTER TABLE ops_backup_runs DROP CONSTRAINT ops_backup_runs_kind_check;
ALTER TABLE ops_backup_runs ADD CONSTRAINT ops_backup_runs_kind_check CHECK (kind IN ('backup', 'restore_test', 'takeover'));
