CREATE TABLE IF NOT EXISTS zc_company_mail (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 settings jsonb NOT NULL, protected_password text, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS zc_mail_reset (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,
 digest text NOT NULL, email text NOT NULL, epoch bigint NOT NULL,
 issued timestamptz NOT NULL DEFAULT now(), expires timestamptz NOT NULL, PRIMARY KEY(tenant_id,user_id)
);
CREATE INDEX IF NOT EXISTS zc_mail_reset_tenant_id_digest_idx ON zc_mail_reset(tenant_id,digest);
DO $$ DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['zc_company_mail','zc_mail_reset'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_app',t);
  EXECUTE format('DROP POLICY IF EXISTS company_only ON %I',t);
  EXECUTE format('CREATE POLICY company_only ON %I TO zen_app USING(tenant_id=app_current_tenant()) WITH CHECK(tenant_id=app_current_tenant())',t);
 END LOOP;
END $$;
