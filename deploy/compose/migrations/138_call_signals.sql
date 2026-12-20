CREATE TABLE IF NOT EXISTS zc_call_signals (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 call_uuid uuid NOT NULL, leg_uuid uuid NOT NULL, trunk_id uuid,
 at timestamptz NOT NULL DEFAULT now(),
 leg text NOT NULL CHECK (leg IN ('inbound','outbound','unknown')),
 method text NOT NULL CHECK(method IN ('INVITE','termination','hangup')),
 sip_status integer CHECK(sip_status BETWEEN 100 AND 699), phrase varchar(96),
 disposition varchar(48), q850 integer CHECK(q850 BETWEEN 1 AND 127),
 source text NOT NULL CHECK(source IN ('sip_invite_failure_status','sip_term_status','channel_hangup')),
 PRIMARY KEY (tenant_id,call_uuid,leg_uuid,method)
);
CREATE INDEX IF NOT EXISTS zc_call_signals_time ON zc_call_signals(at);
ALTER TABLE zc_call_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE zc_call_signals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON zc_call_signals FROM PUBLIC;
GRANT SELECT ON zc_call_signals TO zen_app;
GRANT INSERT, DELETE ON zc_call_signals TO zen_pbx_provisioner;
DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='zc_call_signals'::regclass AND polname='company_signals') THEN
 CREATE POLICY company_signals ON zc_call_signals FOR SELECT TO zen_app USING(tenant_id=app_current_tenant());
 CREATE POLICY collect_signals ON zc_call_signals FOR INSERT TO zen_pbx_provisioner WITH CHECK(true);
 CREATE POLICY purge_signals ON zc_call_signals FOR DELETE TO zen_pbx_provisioner USING(at<now()-interval '7 days');
 CREATE POLICY expired_signals ON zc_call_signals FOR SELECT TO zen_pbx_provisioner USING(at<now()-interval '7 days');
END IF;
END $$;
GRANT SELECT(at) ON zc_call_signals TO zen_pbx_provisioner;
