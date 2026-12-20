-- Offline licence (build plan P6-09). Owner: services/ops.
--
-- A licence is a signed JSON file (Ed25519; format zenconnect-licence/v1, services/ops/README.md) that
-- names the customer, the validity window, optionally the appliance it is bound to, and limits for
-- agents, AI agents and messaging channels. It is checked offline against public keys built into
-- services/ops (plus OPS_LICENCE_TRUST_DIR on test systems); nothing calls home.
--
-- ops_licences keeps every licence installed on this appliance (newest active one wins), with the
-- signed document as uploaded so it can be checked again at any time. ops_licence_breaches tracks
-- when a limit or the expiry date was first crossed: the console warns for 30 days from then (grace)
-- and only after that refuses to ADD more of what is over the limit. Calls, chats and AI sessions in
-- progress, and the lines and agents already configured, are never cut by the licence.
--
-- Licences belong to the site (the appliance), not to one company: tenant_id is always NULL and the
-- rows are visible only with app.ops_scope = 'site' (092). FORCE row-level security as everywhere.

CREATE TABLE ops_licences (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid REFERENCES tenants (id) ON DELETE CASCADE CHECK (tenant_id IS NULL),
  licence_id    text NOT NULL CHECK (licence_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  customer      text NOT NULL CHECK (length(customer) BETWEEN 1 AND 200),
  key_id        text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  not_before    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL CHECK (expires_at > not_before),
  appliance_id  text CHECK (appliance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),       -- NULL = any appliance
  limits        jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  features      text[] NOT NULL DEFAULT '{}' CHECK (cardinality(features) <= 50),
  document      jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND length(document::text) <= 20000),
  installed_by  uuid,
  installed_at  timestamptz NOT NULL DEFAULT now(),
  removed_at    timestamptz,
  removed_by    uuid
);
CREATE INDEX ops_licences_active_idx ON ops_licences (installed_at DESC) WHERE removed_at IS NULL;

CREATE TABLE ops_licence_breaches (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid REFERENCES tenants (id) ON DELETE CASCADE CHECK (tenant_id IS NULL),
  licence_id    uuid REFERENCES ops_licences (id) ON DELETE CASCADE,          -- NULL: no licence installed
  resource      text NOT NULL CHECK (resource IN ('expiry', 'agents', 'ai_agents', 'channels', 'appliance')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  limit_value   integer,
  used_value    integer,
  cleared_at    timestamptz
);
CREATE UNIQUE INDEX ops_licence_breaches_open_idx ON ops_licence_breaches
  ((coalesce(licence_id, '00000000-0000-0000-0000-000000000000'::uuid)), resource) WHERE cleared_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ops_licences', 'ops_licence_breaches'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('CREATE POLICY site_rows ON %I FOR ALL USING (tenant_id IS NULL AND ops_site_scope()) WITH CHECK (tenant_id IS NULL AND ops_site_scope())', t);
  END LOOP;
END $$;

-- Licences are never deleted by the app, only marked removed; breaches are opened and cleared.
GRANT SELECT, INSERT ON ops_licences TO zen_app;
GRANT UPDATE (removed_at, removed_by) ON ops_licences TO zen_app;
GRANT SELECT, INSERT ON ops_licence_breaches TO zen_app;
GRANT UPDATE (last_seen_at, used_value, limit_value, cleared_at) ON ops_licence_breaches TO zen_app;

-- Usage across every company on the appliance, for the licence check. Counts only: no names or ids
-- leave the function. SECURITY DEFINER owned by zen_definer (no BYPASSRLS), which reads the three
-- tables through their existing definer_read policies (006, 071, 010) and the column grants below.
--   agents     contact-centre agents (acd_agents)
--   ai_agents  AI agents that are not archived (ai_agents, 071)
--   channels   messaging channel accounts that are enabled (chn_accounts)
GRANT SELECT (id) ON acd_agents TO zen_definer;
GRANT SELECT (agent_id, status) ON ai_agents TO zen_definer;
GRANT SELECT (id, enabled) ON chn_accounts TO zen_definer;

CREATE FUNCTION ops_licence_usage()
RETURNS TABLE (agents integer, ai_agents integer, channels integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT (SELECT count(*)::int FROM acd_agents),
         (SELECT count(*)::int FROM ai_agents WHERE status <> 'archived'),
         (SELECT count(*)::int FROM chn_accounts WHERE enabled)
$$;
ALTER FUNCTION ops_licence_usage() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION ops_licence_usage() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_licence_usage() TO zen_app;
