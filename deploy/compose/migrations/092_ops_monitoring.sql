-- System status, alerts and backup runs (build plan P6-03, P6-04). Owner: services/ops.
--
-- services/ops watches the appliance: every service's health, the data plane, disk, certificates,
-- trunks, queues, AI providers, connectors, backups, the licence and the audit chain. It keeps:
--   * ops_alerts: one row per alert episode (a rule firing for one subject until it resolves);
--   * ops_alert_events: what happened to an episode (fired, resolved, acknowledged, notified);
--   * ops_notify_channels: where alerts would go (email, Teams, SNMP trap, syslog). Notifications are
--     MOCKED in this release: ops_notifications records what would have been sent and nothing leaves
--     the appliance (status 'mocked');
--   * ops_backup_runs: scheduled backups and monthly restore drills, read from the status files that
--     `zenctl backup --scheduled` and `zenctl restore-test` write on the host.
--
-- Rows are either a company's (tenant_id set: a queue below target, a connector down) or the site's
-- (tenant_id NULL: a service down, disk, backups). Tenant rows: FORCE row-level security on
-- app_current_tenant() as everywhere. Site rows are visible only in a transaction that sets
-- app.ops_scope = 'site', which services/ops does for its own work and for site administrators
-- (pattern of 019's app.ai_scope). zen_report_reader gets nothing here.

CREATE FUNCTION ops_site_scope() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.ops_scope', true), '') = 'site' $$;
GRANT EXECUTE ON FUNCTION ops_site_scope() TO zen_app;

CREATE TABLE ops_alerts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid REFERENCES tenants (id) ON DELETE CASCADE,          -- NULL = the site
  rule          text NOT NULL CHECK (rule ~ '^[a-z][a-z0-9_]{1,63}$'),
  subject       text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),  -- service, disk path, queue id ...
  severity      text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  state         text NOT NULL CHECK (state IN ('firing', 'resolved')),
  summary       text NOT NULL CHECK (length(summary) <= 500),
  value         text CHECK (length(value) <= 200),
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  acked_by      uuid,
  acked_at      timestamptz,
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL))
);
-- At most one open episode per rule and subject.
CREATE UNIQUE INDEX ops_alerts_open_idx ON ops_alerts
  ((coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)), rule, subject) WHERE state = 'firing';
CREATE INDEX ops_alerts_recent_idx ON ops_alerts (tenant_id, started_at DESC);

CREATE TABLE ops_alert_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  alert_id   bigint NOT NULL REFERENCES ops_alerts (id) ON DELETE CASCADE,
  tenant_id  uuid REFERENCES tenants (id) ON DELETE CASCADE,
  at         timestamptz NOT NULL DEFAULT now(),
  kind       text NOT NULL CHECK (kind IN ('fired', 'resolved', 'acknowledged', 'notified')),
  actor      uuid,
  detail     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object' AND length(detail::text) <= 2000)
);
CREATE INDEX ops_alert_events_alert_idx ON ops_alert_events (alert_id, at);

CREATE TABLE ops_notify_channels (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid REFERENCES tenants (id) ON DELETE CASCADE,          -- NULL = site channel
  kind          text NOT NULL CHECK (kind IN ('email', 'teams', 'snmp', 'syslog')),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- e-mail address, SNMP manager host:port, syslog host:port. A Teams webhook URL holds a secret, so it
  -- goes in secret_target, which the API never returns (only target_hint) and config exports leave out.
  target        text CHECK (length(target) <= 300),
  secret_target text CHECK (length(secret_target) <= 1000),
  target_hint   text CHECK (length(target_hint) <= 80),
  min_severity  text NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('info', 'warning', 'critical')),
  enabled       boolean NOT NULL DEFAULT true,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Only Teams has a secret target. A Teams channel without one (e.g. just imported from another
  -- appliance) is kept but receives nothing until its webhook URL is entered.
  CHECK ((kind = 'teams' OR secret_target IS NULL) AND (kind = 'teams' OR target IS NOT NULL))
);

CREATE TABLE ops_notifications (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid REFERENCES tenants (id) ON DELETE CASCADE,
  alert_id    bigint NOT NULL REFERENCES ops_alerts (id) ON DELETE CASCADE,
  channel_id  uuid REFERENCES ops_notify_channels (id) ON DELETE SET NULL,
  kind        text NOT NULL CHECK (kind IN ('email', 'teams', 'snmp', 'syslog')),
  transition  text NOT NULL CHECK (transition IN ('fired', 'resolved')),
  -- 'mocked': recorded, not sent (this release sends nothing off the appliance).
  status      text NOT NULL DEFAULT 'mocked' CHECK (status IN ('mocked', 'sent', 'failed')),
  rendered    text NOT NULL CHECK (length(rendered) <= 4000),        -- the message as it would be sent
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_notifications_recent_idx ON ops_notifications (tenant_id, created_at DESC);

CREATE TABLE ops_backup_runs (
  id           uuid PRIMARY KEY,                       -- the run id zenctl writes in its status file
  tenant_id    uuid REFERENCES tenants (id) ON DELETE CASCADE CHECK (tenant_id IS NULL),  -- always the site
  kind         text NOT NULL CHECK (kind IN ('backup', 'restore_test')),
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,
  ok           boolean NOT NULL,
  error        text CHECK (length(error) <= 1000),
  file_name    text CHECK (length(file_name) <= 300),  -- base name only, never a passphrase or path to one
  size_bytes   bigint CHECK (size_bytes >= 0),
  sha256       text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  encrypted    boolean,
  duration_ms  bigint CHECK (duration_ms >= 0),
  report       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(report) = 'object' AND length(report::text) <= 20000),
  recorded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ops_backup_runs_recent_idx ON ops_backup_runs (kind, started_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ops_alerts', 'ops_alert_events', 'ops_notify_channels', 'ops_notifications', 'ops_backup_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('CREATE POLICY site_rows ON %I FOR ALL USING (tenant_id IS NULL AND ops_site_scope()) WITH CHECK (tenant_id IS NULL AND ops_site_scope())', t);
  END LOOP;
END $$;

-- services/ops connects as zen_app. History is append-only for it: alerts are updated (resolve, ack),
-- events and notifications only inserted; channels are managed by administrators.
GRANT SELECT, INSERT, UPDATE ON ops_alerts TO zen_app;
GRANT SELECT, INSERT ON ops_alert_events, ops_notifications TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops_notify_channels TO zen_app;
GRANT SELECT, INSERT ON ops_backup_runs TO zen_app;

-- Old resolved alerts, their events and notifications go after 400 days (services/ops calls it daily).
CREATE FUNCTION ops_purge(p_keep interval DEFAULT interval '400 days') RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM ops_alerts WHERE state = 'resolved' AND resolved_at < now() - p_keep;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
CREATE POLICY definer_purge ON ops_alerts FOR ALL TO zen_definer USING (true) WITH CHECK (true);
CREATE POLICY definer_purge ON ops_alert_events FOR ALL TO zen_definer USING (true) WITH CHECK (true);
CREATE POLICY definer_purge ON ops_notifications FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON ops_alerts, ops_alert_events, ops_notifications TO zen_definer;
ALTER FUNCTION ops_purge(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION ops_purge(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_purge(interval) TO zen_app;

-- The applied migrations (deploy/compose/migrate.sh keeps them in schema_migrations, which the app role
-- cannot read): for the support bundle and the version stamp of configuration exports.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    GRANT SELECT ON schema_migrations TO zen_definer;
  END IF;
END $$;
CREATE FUNCTION ops_schema_versions() RETURNS SETOF text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NULL OR NOT has_table_privilege('public.schema_migrations', 'SELECT') THEN
    RETURN;
  END IF;
  RETURN QUERY EXECUTE 'SELECT version::text FROM public.schema_migrations ORDER BY version';
END $$;
ALTER FUNCTION ops_schema_versions() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION ops_schema_versions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_schema_versions() TO zen_app;
