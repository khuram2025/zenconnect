-- ZenConnect Phase 0 schema: tenants + contacts with row-level security.
-- Executed by 01-schema.sh with psql variables :app_user, :app_pass, :db_name.

-- Application role: login, NOT superuser, NO BYPASSRLS, cannot create objects.
CREATE ROLE :"app_user" LOGIN PASSWORD :'app_pass'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db_name" TO :"app_user";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"app_user";

-- Current tenant for this session/transaction. Unset or empty => NULL => no rows match.
-- An invalid value raises a cast error (fails closed).
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contacts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  display_name  text NOT NULL,
  phone_e164    text,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_tenant_id_idx ON contacts (tenant_id);

-- RLS: FORCE so that even the table owner is subject to the policies.
ALTER TABLE tenants  ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants  FORCE  ROW LEVEL SECURITY;
ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE  ROW LEVEL SECURITY;

-- A tenant can see only its own tenants row. Tenant provisioning is an admin task.
CREATE POLICY tenant_self ON tenants
  FOR SELECT
  USING (id = app_current_tenant());

CREATE POLICY tenant_isolation ON contacts
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT ON tenants TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON contacts TO :"app_user";
