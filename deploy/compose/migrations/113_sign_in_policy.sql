-- 113: password and session rules per company (build plan P6-05, third part; ADR 0035 s7).
--
-- A company's administrator sets how strong a password must be, whether old ones may come back, when an account
-- locks after wrong passwords, and how long a console session lasts. Every rule defaults to what the console did
-- before this migration (5 characters, nothing else, sessions from SESSION_TTL_HOURS), so nothing changes until an
-- administrator turns a rule on. web-admin checks the password text (it never reaches the database); the database
-- keeps:
--   * auth_sign_in_policy: the company's rules, an ordinary company table.
--   * web_users.failed_logins / locked_until: wrong passwords in a row and the lock they lead to.
--   * web_users.session_epoch: each session remembers the number it started under; raising it signs out every
--     session ("sign out everywhere"). A password change raises it, so a new password also ends every session made
--     with the old one. A counter, not a time, so web-admin's and the database's clocks never need to agree.
--   * auth_password_history: earlier password hashes, readable only through auth_password_hashes(), so the app
--     can refuse a recent one. Kept by a trigger on web_users, whatever path changed the password.

CREATE TABLE auth_sign_in_policy (
  tenant_id          uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  min_length         integer NOT NULL DEFAULT 5 CHECK (min_length BETWEEN 5 AND 64),
  -- at least three of: lower case, upper case, digit, symbol
  require_mix        boolean NOT NULL DEFAULT false,
  -- refuse well-known passwords and ones built from the person's own e-mail, name or the company's name
  block_common       boolean NOT NULL DEFAULT false,
  -- the current and this many earlier passwords may not be used again (0 = any)
  history_count      integer NOT NULL DEFAULT 0 CHECK (history_count BETWEEN 0 AND 24),
  -- wrong passwords in a row before the account locks (0 = never), and for how long
  lockout_attempts   integer NOT NULL DEFAULT 0 CHECK (lockout_attempts = 0 OR lockout_attempts BETWEEN 3 AND 50),
  lockout_minutes    integer NOT NULL DEFAULT 15 CHECK (lockout_minutes BETWEEN 1 AND 1440),
  -- console session ends after this long without use (NULL = the appliance default) ...
  idle_minutes       integer CHECK (idle_minutes BETWEEN 5 AND 10080),
  -- ... and this long after signing in, however busy (NULL = no limit). Phone apps keep their own lifetime.
  max_session_hours  integer CHECK (max_session_hours BETWEEN 1 AND 720),
  updated_by         uuid,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE auth_sign_in_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sign_in_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON auth_sign_in_policy FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_read ON auth_sign_in_policy FOR SELECT TO zen_definer USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_sign_in_policy TO zen_app;
GRANT SELECT ON auth_sign_in_policy TO zen_definer;

ALTER TABLE web_users
  ADD COLUMN failed_logins        integer NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  ADD COLUMN locked_until         timestamptz,
  ADD COLUMN session_epoch        integer NOT NULL DEFAULT 0,
  ADD COLUMN password_changed_at  timestamptz;

CREATE TABLE auth_password_history (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES web_users (id) ON DELETE CASCADE,
  tenant_id      uuid REFERENCES tenants (id) ON DELETE CASCADE,          -- NULL for platform admins
  password_hash  text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  replaced_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_password_history_user_idx ON auth_password_history (user_id, id DESC);
CREATE INDEX auth_password_history_tenant_idx ON auth_password_history (tenant_id);
ALTER TABLE auth_password_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_password_history FORCE ROW LEVEL SECURITY;
-- No zen_app policy or grant: only the definer functions below read or write it.
CREATE POLICY definer_all ON auth_password_history FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON auth_password_history TO zen_definer;

-- A new password: keep the old hash (24 newest per person), clear any lock, and sign out every session.
CREATE FUNCTION auth_password_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO auth_password_history (user_id, tenant_id, password_hash) VALUES (OLD.id, OLD.tenant_id, OLD.password_hash);
  DELETE FROM auth_password_history h
   WHERE h.user_id = OLD.id
     AND h.id NOT IN (SELECT x.id FROM auth_password_history x WHERE x.user_id = OLD.id ORDER BY x.id DESC LIMIT 24);
  NEW.password_changed_at := now();
  NEW.session_epoch := OLD.session_epoch + 1;
  NEW.failed_logins := 0;
  NEW.locked_until := NULL;
  RETURN NEW;
END $$;
ALTER FUNCTION auth_password_changed() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION auth_password_changed() FROM PUBLIC;
CREATE TRIGGER web_users_password_changed BEFORE UPDATE OF password_hash ON web_users
  FOR EACH ROW WHEN (OLD.password_hash IS DISTINCT FROM NEW.password_hash) EXECUTE FUNCTION auth_password_changed();

-- The rules that apply to one person (company rules, or the defaults for platform admins and companies without a
-- row), the seconds left on a lock, and the session number new sessions start under. Called before the password is checked, so it answers for an unknown id too.
CREATE FUNCTION auth_sign_in_rules(p_user uuid)
RETURNS TABLE (min_length integer, require_mix boolean, block_common boolean, history_count integer,
               lockout_attempts integer, lockout_minutes integer, idle_minutes integer, max_session_hours integer,
               locked_seconds integer, session_epoch integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(p.min_length, 5), coalesce(p.require_mix, false), coalesce(p.block_common, false),
         coalesce(p.history_count, 0), coalesce(p.lockout_attempts, 0), coalesce(p.lockout_minutes, 15),
         p.idle_minutes, p.max_session_hours,
         CASE WHEN u.locked_until > now() THEN ceil(extract(epoch FROM u.locked_until - now()))::integer END,
         coalesce(u.session_epoch, 0)
    FROM (SELECT p_user AS id) k
    LEFT JOIN web_users u ON u.id = k.id
    LEFT JOIN auth_sign_in_policy p ON p.tenant_id = u.tenant_id
$$;

-- A wrong password for a known account. Locks it when the company's limit is reached; returns the lock end.
CREATE FUNCTION auth_record_password_failure(p_user uuid)
RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_tid uuid; v_fails integer; v_attempts integer; v_minutes integer; v_until timestamptz;
BEGIN
  UPDATE web_users SET failed_logins = failed_logins + 1 WHERE id = p_user
    RETURNING tenant_id, failed_logins INTO v_tid, v_fails;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT p.lockout_attempts, p.lockout_minutes INTO v_attempts, v_minutes FROM auth_sign_in_policy p WHERE p.tenant_id = v_tid;
  IF coalesce(v_attempts, 0) > 0 AND v_fails >= v_attempts THEN
    v_until := now() + make_interval(mins => v_minutes);
    UPDATE web_users SET locked_until = v_until, failed_logins = 0 WHERE id = p_user;
    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
      VALUES (v_tid, NULL, 'auth.account_locked', 'web_user/' || p_user,
              jsonb_build_object('attempts', v_fails, 'minutes', v_minutes));
  END IF;
  RETURN v_until;
END $$;

-- A finished sign-in also clears the count of wrong passwords.
CREATE OR REPLACE FUNCTION auth_record_login(p_id uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE web_users SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = p_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.login', 'web_user/' || u.id FROM web_users u WHERE u.id = p_id;
$$;

-- The current and the p_count most recent earlier password hashes, newest first, for the reuse check.
CREATE FUNCTION auth_password_hashes(p_user uuid, p_count integer)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT password_hash FROM web_users WHERE id = p_user
  UNION ALL
  (SELECT h.password_hash FROM auth_password_history h WHERE h.user_id = p_user
    ORDER BY h.id DESC LIMIT greatest(least(p_count, 24) - 1, 0))
$$;

-- What the request hook needs for every signed-in request: the profile plus session limits.
CREATE FUNCTION auth_load_session(p_id uuid)
RETURNS TABLE (id uuid, tenant_id uuid, email text, display_name text, roles text[], disabled boolean,
               sip_subscriber_id bigint, session_epoch integer, max_session_hours integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.email, u.display_name, u.roles, u.disabled, u.sip_subscriber_id,
         u.session_epoch, p.max_session_hours
    FROM web_users u LEFT JOIN auth_sign_in_policy p ON p.tenant_id = u.tenant_id
   WHERE u.id = p_id
$$;

-- "Sign out everywhere" for oneself (platform admins have no company path); administrators use the company path.
CREATE FUNCTION auth_revoke_own_sessions(p_id uuid)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.signed_out_everywhere', 'web_user/' || u.id FROM web_users u WHERE u.id = p_id;
  UPDATE web_users SET session_epoch = session_epoch + 1 WHERE id = p_id RETURNING session_epoch;
$$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('auth_sign_in_rules', 'auth_record_password_failure', 'auth_password_hashes',
                         'auth_load_session', 'auth_revoke_own_sessions')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO zen_app', f);
  END LOOP;
END $$;

-- zen_definer updates the new columns from the functions above (it already has UPDATE on web_users).
