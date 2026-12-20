-- 111: a second sign-in step for local accounts (build plan P6-05, first part; ADR 0035).
--
-- People with a password can add an authenticator app (TOTP, RFC 6238: 6 digits, 30-second steps) and get ten
-- one-time recovery codes. A company can require it for its administrators (tenant_admin); platform admins follow
-- the appliance setting MFA_REQUIRE_PLATFORM_ADMIN in web-admin. web-admin computes and checks the codes; the
-- database keeps the secret where only these functions reach it:
--   * auth_mfa: one row per person. The secret column is granted to nobody but zen_definer (the owner of the
--     auth_* functions below); zen_app may read only whether a person in its own company has set it up.
--   * auth_mfa_policy: the company's rule, an ordinary company table.
-- Every change and every failed code is written to the audit log. A code is accepted once: last_step keeps the
-- newest 30-second step used, so a code seen over someone's shoulder cannot be replayed.

CREATE TABLE auth_mfa (
  user_id          uuid PRIMARY KEY REFERENCES web_users (id) ON DELETE CASCADE,
  tenant_id        uuid REFERENCES tenants (id) ON DELETE CASCADE,       -- NULL for platform admins
  -- base32 secret, or "enc1:..." when web-admin has MFA_ENCRYPTION_KEY (AES-256-GCM)
  secret           text NOT NULL CHECK (length(secret) BETWEEN 16 AND 400),
  confirmed_at     timestamptz,                                          -- NULL while being set up
  last_step        bigint,
  recovery_hashes  text[] NOT NULL DEFAULT '{}',                         -- sha256 (hex) of unused codes
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_mfa_tenant_idx ON auth_mfa (tenant_id);
ALTER TABLE auth_mfa ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_mfa FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON auth_mfa FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON auth_mfa FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT (user_id, tenant_id, confirmed_at, updated_at) ON auth_mfa TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_mfa TO zen_definer;

CREATE TABLE auth_mfa_policy (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  require_for_admins  boolean NOT NULL DEFAULT false,
  updated_by          uuid,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE auth_mfa_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_mfa_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON auth_mfa_policy FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_read ON auth_mfa_policy FOR SELECT TO zen_definer USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_mfa_policy TO zen_app;
GRANT SELECT ON auth_mfa_policy TO zen_definer;

-- Whether a person has a confirmed second step, and whether they must have one.
CREATE FUNCTION auth_mfa_state(p_user uuid, p_platform_required boolean)
RETURNS TABLE (enrolled boolean, required boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM auth_mfa m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL),
         CASE WHEN u.tenant_id IS NULL THEN coalesce(p_platform_required, false)
              ELSE 'tenant_admin' = ANY (u.roles)
                   AND coalesce((SELECT p.require_for_admins FROM auth_mfa_policy p WHERE p.tenant_id = u.tenant_id), false)
         END
    FROM web_users u WHERE u.id = p_user
$$;

-- The stored secret (for web-admin to check a code) and the newest step already used.
CREATE FUNCTION auth_mfa_secret(p_user uuid)
RETURNS TABLE (secret text, confirmed boolean, last_step bigint, recovery_left integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT m.secret, m.confirmed_at IS NOT NULL, m.last_step, cardinality(m.recovery_hashes)
    FROM auth_mfa m WHERE m.user_id = p_user
$$;

-- Starts (or restarts) setting up: a new secret, not yet confirmed. Refused while a confirmed one exists.
CREATE FUNCTION auth_mfa_begin(p_user uuid, p_secret text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM auth_mfa WHERE user_id = p_user AND confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'two-step sign-in is already set up' USING ERRCODE = '23505', CONSTRAINT = 'auth_mfa_already_set_up';
  END IF;
  INSERT INTO auth_mfa (user_id, tenant_id, secret)
    SELECT u.id, u.tenant_id, p_secret FROM web_users u WHERE u.id = p_user AND NOT u.disabled
  ON CONFLICT (user_id) DO UPDATE SET secret = EXCLUDED.secret, last_step = NULL, recovery_hashes = '{}', updated_at = now();
END $$;

-- Takes a 30-second step once: true when it is newer than every step used before (and records it).
CREATE FUNCTION auth_mfa_take_step(p_user uuid, p_step bigint)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  WITH t AS (
    UPDATE auth_mfa SET last_step = p_step, updated_at = now()
     WHERE user_id = p_user AND (last_step IS NULL OR last_step < p_step)
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM t)
$$;

-- Confirms set-up with the first good code's step and stores the recovery codes' hashes.
CREATE FUNCTION auth_mfa_confirm(p_user uuid, p_step bigint, p_recovery_hashes text[])
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE auth_mfa SET confirmed_at = now(), last_step = p_step, recovery_hashes = p_recovery_hashes, updated_at = now()
   WHERE user_id = p_user AND confirmed_at IS NULL AND (last_step IS NULL OR last_step < p_step);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.mfa_enabled', 'web_user/' || u.id FROM web_users u WHERE u.id = p_user;
  RETURN true;
END $$;

-- New recovery codes (the old ones stop working).
CREATE FUNCTION auth_mfa_set_recovery(p_user uuid, p_recovery_hashes text[])
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE auth_mfa SET recovery_hashes = p_recovery_hashes, updated_at = now() WHERE user_id = p_user AND confirmed_at IS NOT NULL;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.mfa_recovery_codes_renewed', 'web_user/' || u.id FROM web_users u WHERE u.id = p_user;
$$;

-- Uses one recovery code (by its hash): true when it was unused, and it is gone afterwards.
CREATE FUNCTION auth_mfa_use_recovery(p_user uuid, p_hash text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE auth_mfa SET recovery_hashes = array_remove(recovery_hashes, p_hash), updated_at = now()
   WHERE user_id = p_user AND confirmed_at IS NOT NULL AND p_hash = ANY (recovery_hashes);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.mfa_recovery_code_used', 'web_user/' || u.id FROM web_users u WHERE u.id = p_user;
  RETURN true;
END $$;

-- A wrong code, for the audit log.
CREATE FUNCTION auth_mfa_record_failure(p_user uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.mfa_failed', 'web_user/' || u.id FROM web_users u WHERE u.id = p_user;
$$;

-- Removes a person's second step: themselves, an administrator of their company, or a platform admin.
CREATE FUNCTION auth_mfa_remove(p_user uuid, p_actor uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_tid uuid;
BEGIN
  SELECT tenant_id INTO v_tid FROM web_users WHERE id = p_user;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_actor IS DISTINCT FROM p_user AND NOT EXISTS (
       SELECT 1 FROM web_users a WHERE a.id = p_actor AND NOT a.disabled
          AND ((a.tenant_id IS NULL AND 'platform_admin' = ANY (a.roles))
               OR (v_tid IS NOT NULL AND a.tenant_id = v_tid AND 'tenant_admin' = ANY (a.roles)))) THEN
    RAISE EXCEPTION 'not allowed to remove this two-step sign-in' USING ERRCODE = '42501';
  END IF;
  DELETE FROM auth_mfa WHERE user_id = p_user;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (v_tid, p_actor, CASE WHEN p_actor = p_user THEN 'auth.mfa_disabled' ELSE 'auth.mfa_reset' END,
            'web_user/' || p_user, '{}');
  RETURN true;
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'auth\_mfa\_%'
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO zen_app', f);
  END LOOP;
END $$;
