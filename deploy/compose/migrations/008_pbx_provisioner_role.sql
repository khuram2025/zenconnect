-- 008 (owner: telephony / services/pbx-provisioner)
-- Read-only role for the PBX provisioner: it renders FreeSWITCH config for every tenant, so it
-- reads tenants and subscribers across tenants, but never HA1 hashes (column-level grants).
-- Idempotent: early dev builds shipped this as 003_/005_pbx_provisioner_role (renumbered to stay
-- clear of web-admin 003, ivr-studio 004, integrations 005, acd 006, device provisioning 007).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_pbx_provisioner') THEN
    CREATE ROLE zen_pbx_provisioner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO zen_pbx_provisioner', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO zen_pbx_provisioner;

GRANT SELECT (id, slug, name, sip_domain) ON tenants TO zen_pbx_provisioner;
GRANT SELECT (tenant_id, username, domain, display_name, record_calls) ON sip_subscribers TO zen_pbx_provisioner;

DROP POLICY IF EXISTS pbx_provisioner_read ON tenants;
CREATE POLICY pbx_provisioner_read ON tenants
  FOR SELECT TO zen_pbx_provisioner
  USING (true);
DROP POLICY IF EXISTS pbx_provisioner_read ON sip_subscribers;
CREATE POLICY pbx_provisioner_read ON sip_subscribers
  FOR SELECT TO zen_pbx_provisioner
  USING (true);

-- Forget the early dev numbers. schema_migrations exists only when migrate.sh applies this file;
-- service tests that load migrations directly don't have it.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    DELETE FROM schema_migrations WHERE version IN ('003_pbx_provisioner_role', '005_pbx_provisioner_role');
  END IF;
END $$;
