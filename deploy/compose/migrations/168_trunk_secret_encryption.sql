-- Trunk passwords can be stored encrypted (docs/adr/0167-encryption-at-rest.md).
-- web-admin seals a password before set_trunk_secret(); pbx-provisioner opens it to write FreeSWITCH's gateway
-- file, and seals (or, on the way back, unseals) the ones already stored. The keys never reach the database.
-- Nothing changes until TRUNK_SECRET_ENCRYPTION is switched on: a plain password stays valid.

ALTER TABLE sip_trunk_secrets DROP CONSTRAINT IF EXISTS sip_trunk_secrets_password_check;
ALTER TABLE sip_trunk_secrets ADD CONSTRAINT sip_trunk_secrets_password_check CHECK (
  length(password) BETWEEN 1 AND 256 OR (password LIKE 'zcsec1:%' AND length(password) <= 2048));

-- Replaces a stored password by the same password in its other form. Only when it is still the value the
-- provisioner read: a password an administrator saved in between wins.
CREATE FUNCTION reseal_trunk_secret(p_trunk_id uuid, p_old text, p_new text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_tenant uuid;
BEGIN
  IF (p_old LIKE 'zcsec1:%') IS NOT TRUE AND (p_new LIKE 'zcsec1:%') IS NOT TRUE THEN
    RAISE EXCEPTION 'one of the two values must be encrypted' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE sip_trunk_secrets SET password = p_new WHERE trunk_id = p_trunk_id AND password = p_old
    RETURNING tenant_id INTO v_tenant;
  IF v_tenant IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    VALUES (v_tenant, NULL, CASE WHEN p_new LIKE 'zcsec1:%' THEN 'trunk.secret_encrypted' ELSE 'trunk.secret_decrypted' END,
            'sip_trunk/' || p_trunk_id);
  RETURN true;
END $$;

-- How many of the caller's trunk passwords are encrypted (never a value), for the settings page.
CREATE FUNCTION sip_trunk_secrets_sealed(OUT total int, OUT encrypted int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT count(*)::int, count(*) FILTER (WHERE password LIKE 'zcsec1:%')::int
    FROM sip_trunk_secrets WHERE tenant_id = app_current_tenant()
$$;

ALTER FUNCTION reseal_trunk_secret(uuid, text, text) OWNER TO zen_definer;
ALTER FUNCTION sip_trunk_secrets_sealed() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION reseal_trunk_secret(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sip_trunk_secrets_sealed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reseal_trunk_secret(uuid, text, text) TO zen_pbx_provisioner;
GRANT EXECUTE ON FUNCTION sip_trunk_secrets_sealed() TO zen_app;
