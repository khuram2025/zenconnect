-- 125: set up the ZenConnect phone app by scanning a QR code (clients/mobile, ADR 0036).
--
-- An administrator (or the person themselves) makes a one-time set-up code in the console. The QR code carries the
-- console address, that code and the fingerprint of the appliance's certificate authority; it never carries a
-- password or a SIP secret. The app sends the code to POST /api/v1/auth/mobile-setup and gets its own sign-in token,
-- exactly like a password sign-in from a phone app. The database keeps:
--   * mobile_setup_codes: only a SHA-256 hash of each code, who it is for, when it ends, and when it was used or
--     cancelled. A code works once, for one person, until it ends (10 minutes, or 24 hours for printed sheets).
--   * mobile_devices: every phone that signed in with the app (by code or password): its name, platform, app version,
--     last use, last call-quality test, and the hash of its session token so one phone can be signed out alone.
-- Redeeming a code happens before anyone is signed in, so it goes through mobile_setup_redeem() (SECURITY DEFINER),
-- which marks the code used and records the phone in one step: of two phones racing with one code only one wins.

CREATE TABLE mobile_devices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES web_users (id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  platform       text NOT NULL CHECK (platform IN ('android', 'ios')),
  app_version    text CHECK (length(app_version) <= 40),
  os_version     text CHECK (length(os_version) <= 60),
  set_up_by      text NOT NULL CHECK (set_up_by IN ('qr', 'code', 'password')),
  -- sha256 (hex) of the bearer token the phone holds now; NULL once signed out
  session_hash   text CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  signed_out_at  timestamptz,
  -- the phone's latest call-quality test (echo line): {score, rtt_ms, jitter_ms, loss_pct, codec, network}
  last_test      jsonb,
  last_test_at   timestamptz
);
CREATE INDEX mobile_devices_user_idx ON mobile_devices (tenant_id, user_id, created_at DESC);
CREATE INDEX mobile_devices_session_idx ON mobile_devices (session_hash) WHERE session_hash IS NOT NULL;
ALTER TABLE mobile_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mobile_devices FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON mobile_devices FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON mobile_devices TO zen_app;
GRANT SELECT, INSERT, UPDATE ON mobile_devices TO zen_definer;

CREATE TABLE mobile_setup_codes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES web_users (id) ON DELETE CASCADE,
  code_hash     text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_by    uuid REFERENCES web_users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  cancelled_at  timestamptz,
  device_id     uuid REFERENCES mobile_devices (id) ON DELETE SET NULL,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '25 hours')
);
CREATE INDEX mobile_setup_codes_user_idx ON mobile_setup_codes (tenant_id, user_id, created_at DESC);
ALTER TABLE mobile_setup_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_setup_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mobile_setup_codes FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON mobile_setup_codes FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON mobile_setup_codes TO zen_app;
GRANT SELECT, UPDATE ON mobile_setup_codes TO zen_definer;

-- Uses a set-up code: when it is unused, not cancelled, not past its end and its person can sign in, marks it used,
-- records the phone and answers who signed in. Otherwise answers no row (the caller says "code not accepted" whatever
-- the reason, so a guess learns nothing).
CREATE FUNCTION mobile_setup_redeem(p_hash text, p_name text, p_platform text, p_app_version text, p_os_version text, p_via text)
RETURNS TABLE (tenant_id uuid, user_id uuid, device_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_code uuid; v_tid uuid; v_uid uuid; v_dev uuid;
BEGIN
  UPDATE mobile_setup_codes c SET used_at = now()
   WHERE c.code_hash = p_hash AND c.used_at IS NULL AND c.cancelled_at IS NULL AND c.expires_at > now()
     AND EXISTS (SELECT 1 FROM web_users u WHERE u.id = c.user_id AND NOT u.disabled
                   AND (u.locked_until IS NULL OR u.locked_until <= now()))
  RETURNING c.id, c.tenant_id, c.user_id INTO v_code, v_tid, v_uid;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO mobile_devices (tenant_id, user_id, name, platform, app_version, os_version, set_up_by)
    VALUES (v_tid, v_uid, p_name, p_platform, p_app_version, p_os_version, p_via)
    RETURNING id INTO v_dev;
  UPDATE mobile_setup_codes SET device_id = v_dev WHERE id = v_code;
  UPDATE web_users SET last_login_at = now() WHERE id = v_uid;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (v_tid, v_uid, 'auth.mobile_setup_used', 'web_user/' || v_uid,
            jsonb_build_object('device', v_dev, 'name', p_name, 'platform', p_platform, 'via', p_via));
  tenant_id := v_tid; user_id := v_uid; device_id := v_dev;
  RETURN NEXT;
END $$;
ALTER FUNCTION mobile_setup_redeem(text, text, text, text, text, text) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION mobile_setup_redeem(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mobile_setup_redeem(text, text, text, text, text, text) TO zen_app;
