-- 005: CRM and third-party integrations: connections, user links and the call-log outbox.
-- Owner: services/integrations (see docs/adr/0006-integrations-connector-framework.md).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * Every table carries tenant_id with ENABLE + FORCE row-level security on
--     app_current_tenant(); the service connects as zen_app.
--   * Connection secrets are stored only as AES-256-GCM ciphertext (the key lives in the
--     service's .env, never in the database); secret_fields lists which are set.
--   * Background work that must see every tenant (due call logs, enabled connections,
--     retention purge) goes through SECURITY DEFINER functions owned by the NOLOGIN,
--     non-superuser role zen_definer (pattern from 003), which return ids only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_definer') THEN
    CREATE ROLE zen_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_definer;

CREATE TABLE integration_connections (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  connector          text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9_]{1,39}$'),
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  enabled            boolean NOT NULL DEFAULT true,
  config             jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'),
  secret_key_id      text,
  secret_ciphertext  bytea,
  secret_fields      text[] NOT NULL DEFAULT '{}',
  status             text NOT NULL DEFAULT 'unchecked'
                       CHECK (status IN ('unchecked', 'ok', 'unreachable', 'auth_failed', 'error')),
  status_detail      text,
  last_checked_at    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id),
  CHECK ((secret_ciphertext IS NULL) = (secret_key_id IS NULL))
);
CREATE INDEX integration_connections_tenant_idx ON integration_connections (tenant_id, created_at, id);

-- Extension -> remote user (Salesforce user id, HubSpot owner id, Entra object id).
CREATE TABLE integration_user_links (
  tenant_id         uuid NOT NULL,
  connection_id     uuid NOT NULL,
  extension         text NOT NULL CHECK (extension ~ '^[0-9]{2,8}$'),
  web_user_id       uuid,
  external_user_id  text NOT NULL CHECK (length(external_user_id) BETWEEN 1 AND 255),
  display_name      text CHECK (length(display_name) <= 200),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, extension),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connections (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX integration_user_links_tenant_idx ON integration_user_links (tenant_id);

-- Outbox: one row per (connection, call) to write to the remote system. Retried with
-- backoff while the remote is unreachable (offline appliance), so no call is lost.
-- record holds caller numbers (personal data); finished rows are purged after 30 days.
CREATE TABLE integration_call_logs (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL,
  connection_id    uuid NOT NULL,
  call_id          text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'in_flight', 'done', 'failed', 'skipped')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text,
  external_id      text,
  record           jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, call_id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connections (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX integration_call_logs_due_idx ON integration_call_logs (next_attempt_at)
  WHERE status IN ('pending', 'in_flight');
CREATE INDEX integration_call_logs_tenant_idx ON integration_call_logs (tenant_id, id DESC);

ALTER TABLE integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_connections FORCE  ROW LEVEL SECURITY;
ALTER TABLE integration_user_links  ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_user_links  FORCE  ROW LEVEL SECURITY;
ALTER TABLE integration_call_logs   ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_call_logs   FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON integration_connections
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON integration_user_links
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON integration_call_logs
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

-- zen_definer: read ids for the scans below, delete for the retention purge.
CREATE POLICY definer_read ON integration_connections FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_read ON integration_call_logs   FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_purge ON integration_call_logs  FOR DELETE TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, enabled) ON integration_connections TO zen_definer;
GRANT SELECT (id, tenant_id, status, next_attempt_at, updated_at) ON integration_call_logs TO zen_definer;
GRANT DELETE ON integration_call_logs TO zen_definer;

GRANT SELECT, INSERT, UPDATE, DELETE ON integration_connections, integration_user_links TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_call_logs TO zen_app;

-- Due outbox jobs across tenants (ids only; the worker then opens a tenant transaction).
CREATE FUNCTION integrations_due_call_logs(p_limit integer)
RETURNS TABLE (tenant_id uuid, id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT l.tenant_id, l.id FROM public.integration_call_logs l
   WHERE l.status IN ('pending', 'in_flight') AND l.next_attempt_at <= now()
   ORDER BY l.next_attempt_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;

-- Enabled connections across tenants (ids only), for presence sync and health probes.
CREATE FUNCTION integrations_active_connections()
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT c.tenant_id, c.id FROM public.integration_connections c WHERE c.enabled
$$;

-- Retention: delete finished outbox rows older than p_keep (at least one day).
CREATE FUNCTION integrations_purge_call_logs(p_keep interval)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM public.integration_call_logs l
   WHERE l.status IN ('done', 'failed', 'skipped')
     AND l.updated_at < now() - greatest(p_keep, interval '1 day');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

ALTER FUNCTION integrations_due_call_logs(integer) OWNER TO zen_definer;
ALTER FUNCTION integrations_active_connections() OWNER TO zen_definer;
ALTER FUNCTION integrations_purge_call_logs(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION integrations_due_call_logs(integer), integrations_active_connections(),
  integrations_purge_call_logs(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations_due_call_logs(integer), integrations_active_connections(),
  integrations_purge_call_logs(interval) TO zen_app;
