CREATE TABLE IF NOT EXISTS zc_sip_trace (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 at timestamptz NOT NULL, trunk_id uuid, cid varchar(256) NOT NULL, seq varchar(12) NOT NULL,
 method varchar(20) NOT NULL, status int, direction text NOT NULL CHECK(direction IN ('sent','received')),
 transport varchar(12) NOT NULL, src varchar(90) NOT NULL, dst varchar(90) NOT NULL,
 hop varchar(10) NOT NULL, line varchar(512) NOT NULL, message text NOT NULL CHECK(octet_length(message)<=64000)
);
CREATE INDEX IF NOT EXISTS zc_sip_trace_tenant_id_id_idx ON zc_sip_trace(tenant_id,id DESC);
CREATE INDEX IF NOT EXISTS zc_sip_trace_tenant_id_cid_id_idx ON zc_sip_trace(tenant_id,cid,id);
CREATE INDEX IF NOT EXISTS zc_sip_trace_tenant_id_trunk_id_id_idx ON zc_sip_trace(tenant_id,trunk_id,id);
CREATE INDEX IF NOT EXISTS zc_sip_trace_at_idx ON zc_sip_trace(at);
CREATE TABLE IF NOT EXISTS zc_sip_leg (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, call_uuid uuid NOT NULL, cid varchar(256) NOT NULL,
 at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,call_uuid,cid)
);
CREATE INDEX IF NOT EXISTS zc_sip_leg_at_idx ON zc_sip_leg(at);
DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['zc_sip_trace','zc_sip_leg'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
  EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',rel);
  EXECUTE format('GRANT SELECT ON %I TO zen_app',rel);
  EXECUTE format('GRANT INSERT, DELETE, SELECT(at) ON %I TO zen_pbx_provisioner',rel);
  EXECUTE format('DROP POLICY IF EXISTS company_trace ON %I',rel);
  EXECUTE format('CREATE POLICY company_trace ON %I FOR SELECT TO zen_app USING(tenant_id=app_current_tenant() AND at>now()-interval ''24 hours'')',rel);
  EXECUTE format('DROP POLICY IF EXISTS write_trace ON %I',rel);
  EXECUTE format('CREATE POLICY write_trace ON %I FOR INSERT TO zen_pbx_provisioner WITH CHECK(true)',rel);
  EXECUTE format('DROP POLICY IF EXISTS expire_trace ON %I',rel);
  EXECUTE format('CREATE POLICY expire_trace ON %I FOR DELETE TO zen_pbx_provisioner USING(at<now()-interval ''24 hours'')',rel);
  EXECUTE format('DROP POLICY IF EXISTS old_trace ON %I',rel);
  EXECUTE format('CREATE POLICY old_trace ON %I FOR SELECT TO zen_pbx_provisioner USING(at<now()-interval ''24 hours'')',rel);
 END LOOP;
END $$;
