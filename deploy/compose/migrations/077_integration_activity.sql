-- Integration activity per hour and approved action runs (build plan P3-11: the Integrations page).
--
-- One row per company, connection, hour, kind and actor, counting what ZenConnect did in a connected
-- system: reads (contact look-ups, record reads), writes (AI and console actions, logged calls),
-- screen pops, failed calls, and runs a person approved. integrations adds to it every few seconds
-- from memory, so a busy phone line is one upsert per hour bucket, not one per call. It feeds the
-- page's counts, its 12-hour activity line per system and its actions-per-hour chart. No content,
-- record ids or phone numbers are kept, only counts.
--
-- connection_id is the nil UUID for activity no single connection owns (a screen pop that asked
-- every CRM). Tenant table under FORCE RLS; rows older than the retention period are purged by a
-- SECURITY DEFINER function owned by zen_definer (pattern of 005 and 072).

CREATE TABLE integration_activity (
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL,
  hour           timestamptz NOT NULL CHECK (extract(epoch FROM hour)::numeric % 3600 = 0), -- a UTC hour
  kind           text NOT NULL CHECK (kind IN ('read', 'write', 'screen_pop', 'failed', 'approved')),
  actor          text NOT NULL CHECK (actor IN ('ai', 'person', 'system')),
  n              integer NOT NULL CHECK (n >= 0),
  PRIMARY KEY (tenant_id, hour, connection_id, kind, actor)
);

ALTER TABLE integration_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_activity FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON integration_activity TO zen_app;

CREATE POLICY definer_purge ON integration_activity FOR DELETE TO zen_definer USING (true);
CREATE POLICY definer_read ON integration_activity FOR SELECT TO zen_definer USING (true);
GRANT SELECT (hour) ON integration_activity TO zen_definer;
GRANT DELETE ON integration_activity TO zen_definer;

-- Retention: delete hours older than p_keep (at least 35 days, so a month compares with the last).
CREATE FUNCTION integrations_purge_activity(p_keep interval)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM public.integration_activity a WHERE a.hour < now() - greatest(p_keep, interval '35 days');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
ALTER FUNCTION integrations_purge_activity(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION integrations_purge_activity(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations_purge_activity(interval) TO zen_app;

-- The live feed on the Integrations page marks runs a person approved first (P3-04 grant approvals).
ALTER TABLE integration_action_runs ADD COLUMN approved boolean NOT NULL DEFAULT false;
