-- Delivery settings exposed to telephony are booleans only. SMTP credentials stay in web-admin.
CREATE TABLE zc_mail_policy(
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 flags jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE zc_mail_outbox(
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK (kind IN ('welcome','missed_call','voicemail','lost_call','sla_breach','callback_completed','callback_failed','trunk')),
 payload jsonb NOT NULL CHECK(octet_length(payload::text)<32768),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','accepted','failed','cancelled')),
 attempts smallint NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
 due_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 reason text,
 PRIMARY KEY(tenant_id,id)
);
CREATE INDEX zc_mail_due ON zc_mail_outbox(due_at,tenant_id) WHERE status IN ('pending','sending');
CREATE INDEX zc_mail_recent ON zc_mail_outbox(tenant_id,created_at DESC);
ALTER TABLE zc_mail_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE zc_mail_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE zc_mail_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE zc_mail_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY company_only ON zc_mail_policy FOR ALL TO zen_app USING(tenant_id=app_current_tenant()) WITH CHECK(tenant_id=app_current_tenant());
CREATE POLICY company_only ON zc_mail_outbox FOR ALL TO zen_app USING(tenant_id=app_current_tenant()) WITH CHECK(tenant_id=app_current_tenant());
GRANT SELECT,INSERT,UPDATE,DELETE ON zc_mail_policy,zc_mail_outbox TO zen_app;
CREATE POLICY pbx_mail_policy ON zc_mail_policy FOR SELECT TO zen_pbx_provisioner USING(true);
GRANT SELECT ON zc_mail_policy TO zen_pbx_provisioner;
CREATE POLICY pbx_mail_submit ON zc_mail_outbox FOR INSERT TO zen_pbx_provisioner WITH CHECK(kind<>'welcome' AND status='pending');
CREATE POLICY pbx_mail_check ON zc_mail_outbox FOR SELECT TO zen_pbx_provisioner USING(true);
GRANT INSERT (tenant_id,id,kind,payload) ON zc_mail_outbox TO zen_pbx_provisioner;
GRANT SELECT (tenant_id,id,status) ON zc_mail_outbox TO zen_pbx_provisioner;
CREATE POLICY definer_read ON zc_mail_outbox FOR SELECT TO zen_definer USING(true);
GRANT SELECT(tenant_id,status,due_at) ON zc_mail_outbox TO zen_definer;
CREATE FUNCTION zc_due_mail_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT DISTINCT tenant_id FROM public.zc_mail_outbox WHERE status IN ('pending','sending') AND due_at<=now()
$$;
ALTER FUNCTION zc_due_mail_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION zc_due_mail_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zc_due_mail_tenants() TO zen_app;

CREATE FUNCTION zc_mail_invite() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user='zen_app' AND NEW.tenant_id IS NOT NULL AND NOT NEW.disabled THEN
  INSERT INTO public.zc_mail_outbox(tenant_id,kind,payload)
  SELECT NEW.tenant_id,'welcome',jsonb_build_object('user_id',NEW.id,'email',NEW.email)
  FROM public.zc_mail_policy WHERE tenant_id=NEW.tenant_id AND flags->>'welcome'='true';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER zc_mail_invite AFTER INSERT ON web_users FOR EACH ROW EXECUTE FUNCTION zc_mail_invite();

CREATE FUNCTION zc_mail_trunk_transition() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.data->>'monitor'='true' AND NEW.data->>'state' IN ('up','down','degraded')
    AND EXISTS(SELECT 1 FROM public.zc_mail_policy WHERE tenant_id=NEW.tenant_id AND flags->>'trunk'='true') THEN
  IF (SELECT e.data->>'state' FROM public.trunk_events e WHERE e.trunk_id=NEW.trunk_id AND e.tenant_id=NEW.tenant_id
     AND e.id<NEW.id AND e.data->>'monitor'='true' ORDER BY id DESC LIMIT 1) IS DISTINCT FROM NEW.data->>'state' THEN
   INSERT INTO public.zc_mail_outbox(tenant_id,id,kind,payload)
   VALUES (NEW.tenant_id,gen_random_uuid(),'trunk',jsonb_build_object('trunk_id',NEW.trunk_id,'state',NEW.data->>'state','detail',NEW.detail));
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER zc_mail_trunk_transition AFTER INSERT ON trunk_events FOR EACH ROW
 WHEN (NEW.data->>'monitor'='true') EXECUTE FUNCTION zc_mail_trunk_transition();
