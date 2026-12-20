-- 049: what feature codes (048) change at call time.
--   * status code (*3<digit>): pbx_feature_set_status() sets extension_settings.manual_status (023) for the
--     calling extension, as zen_definer, so the phone system gets no general write access to settings.
--   * hot desking (*77*<ext>): pbx_hotdesk_sessions, one row per desk phone (an extension registered on
--     a shared phone) with the person (extension) logged in on it. Written by pbx-control
--     (zen_pbx_provisioner) after the voicemail PIN check; web-admin may read it.
--   * billing code (<number>**<code>): cdrs.billing_code, filled by FreeSWITCH (cdr_pg_csv, zc_billing_code).
-- Contract: services/pbx-provisioner/docs/feature-codes.md. Applied by deploy/compose/migrate.sh inside a
-- transaction. Depends on 002, 003, 005 (zen_definer), 008, 023, 048.

ALTER TABLE cdrs ADD COLUMN IF NOT EXISTS billing_code text;
COMMENT ON COLUMN cdrs.billing_code IS 'digits dialled after the billing-code separator (048 billing_code), NULL = none';

-- ------------------------------------------------------------------------------------ status
CREATE FUNCTION pbx_feature_set_status(p_tenant uuid, p_ext text, p_status text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  sid bigint;
  v integer;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('auto', 'available', 'away', 'dnd', 'out_of_office') THEN
    RAISE EXCEPTION 'unknown status %', p_status USING ERRCODE = '22023';
  END IF;
  SELECT id INTO sid FROM sip_subscribers WHERE tenant_id = p_tenant AND username = p_ext;
  IF sid IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO extension_settings AS x (subscriber_id, tenant_id, manual_status, status_until)
  VALUES (sid, p_tenant, p_status, NULL)
  ON CONFLICT (subscriber_id) DO UPDATE
    SET manual_status = EXCLUDED.manual_status, status_until = NULL, version = x.version + 1, updated_at = now()
  RETURNING x.version INTO v;
  RETURN v;
END;
$$;
CREATE POLICY definer_status_read   ON extension_settings FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_status_insert ON extension_settings FOR INSERT TO zen_definer WITH CHECK (true);
CREATE POLICY definer_status_update ON extension_settings FOR UPDATE TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT (subscriber_id, tenant_id, manual_status, status_until, version) ON extension_settings TO zen_definer;
GRANT INSERT (subscriber_id, tenant_id, manual_status, status_until) ON extension_settings TO zen_definer;
GRANT UPDATE (manual_status, status_until, version, updated_at) ON extension_settings TO zen_definer;
ALTER FUNCTION pbx_feature_set_status(uuid, text, text) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION pbx_feature_set_status(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pbx_feature_set_status(uuid, text, text) TO zen_pbx_provisioner;

-- ------------------------------------------------------------------------------------ hot desking
CREATE TABLE pbx_hotdesk_sessions (
  tenant_id          uuid NOT NULL,
  -- the shared phone's own extension (what it registers as)
  desk_subscriber_id bigint NOT NULL,
  -- the person logged in on it: calls to this extension also ring the desk phone, and calls from the
  -- desk phone show this extension's number and name
  user_subscriber_id bigint NOT NULL,
  started_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (desk_subscriber_id),
  UNIQUE (user_subscriber_id),
  CHECK (desk_subscriber_id <> user_subscriber_id),
  FOREIGN KEY (desk_subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX pbx_hotdesk_sessions_tenant_idx ON pbx_hotdesk_sessions (tenant_id);
ALTER TABLE pbx_hotdesk_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_hotdesk_sessions FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_hotdesk_sessions FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY pbx_provisioner_all ON pbx_hotdesk_sessions FOR ALL TO zen_pbx_provisioner USING (true) WITH CHECK (true);
-- web-admin shows and ends sessions (an admin logging a desk out); it never creates one (PIN check is on the phone)
GRANT SELECT, DELETE ON pbx_hotdesk_sessions TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pbx_hotdesk_sessions TO zen_pbx_provisioner;
