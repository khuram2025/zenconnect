-- 003: web sign-in accounts, audit log and platform-admin functions.
-- Owner: services/web-admin (see docs/adr/0003-service-contracts.md).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * web_users holds people who sign in to the web app. Tenant users have a tenant_id and are
--     isolated by RLS like every tenant table. Platform admins have tenant_id NULL, so no
--     tenant session (zen_app with app.tenant_id set) can ever see them.
--   * Lookups that must happen before a tenant is known (sign-in) and cross-tenant platform
--     work go through SECURITY DEFINER functions owned by the NOLOGIN role zen_definer.
--     zen_definer is not a superuser and has no BYPASSRLS: it reaches rows only through the
--     explicit policies below. Every platform_* function checks that p_actor is an enabled
--     platform admin and writes an audit row.
--   * EXECUTE on all functions is revoked from PUBLIC and granted to zen_app only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_definer') THEN
    CREATE ROLE zen_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_definer;

-- Lets web_users pin an agent's extension to the same tenant with a composite FK.
ALTER TABLE sip_subscribers ADD CONSTRAINT sip_subscribers_id_tenant_key UNIQUE (id, tenant_id);

CREATE TABLE web_users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid REFERENCES tenants (id) ON DELETE CASCADE,
  email              text NOT NULL UNIQUE
                       CHECK (email = lower(email) AND email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  display_name       text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  password_hash      text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  roles              text[] NOT NULL DEFAULT '{}'
                       CHECK (roles <@ ARRAY['platform_admin','tenant_admin','supervisor','agent','developer']),
  sip_subscriber_id  bigint,
  disabled           boolean NOT NULL DEFAULT false,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Platform admins belong to no tenant; tenant users can never hold platform_admin.
  CHECK ((tenant_id IS NULL AND roles = ARRAY['platform_admin'] AND sip_subscriber_id IS NULL)
      OR (tenant_id IS NOT NULL AND NOT ('platform_admin' = ANY (roles)))),
  FOREIGN KEY (sip_subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id)
    ON DELETE SET NULL (sip_subscriber_id)
);
CREATE INDEX web_users_tenant_idx ON web_users (tenant_id);
-- Per tenant, so probing another tenant's subscriber ids hits the FK, never this index.
CREATE UNIQUE INDEX web_users_subscriber_key ON web_users (tenant_id, sip_subscriber_id) WHERE sip_subscriber_id IS NOT NULL;

ALTER TABLE web_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_users FORCE  ROW LEVEL SECURITY;
-- tenant_id NULL never equals anything, so platform admins are invisible to tenant sessions.
CREATE POLICY tenant_isolation ON web_users
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON web_users
  FOR ALL TO zen_definer
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON web_users TO zen_app;
GRANT SELECT, INSERT, UPDATE ON web_users TO zen_definer;

-- Audit log for admin actions. tenant_id NULL = platform-level action.
CREATE TABLE audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid REFERENCES tenants (id) ON DELETE CASCADE,
  actor_user_id  uuid,
  action         text NOT NULL,
  target         text,
  detail         jsonb NOT NULL DEFAULT '{}',
  at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_at_idx ON audit_log (tenant_id, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_log
  FOR SELECT
  USING (tenant_id = app_current_tenant());
CREATE POLICY tenant_append ON audit_log
  FOR INSERT
  WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON audit_log
  FOR ALL TO zen_definer
  USING (true) WITH CHECK (true);
-- Append-only for the app: no UPDATE or DELETE.
GRANT SELECT, INSERT ON audit_log TO zen_app;
GRANT SELECT, INSERT ON audit_log TO zen_definer;

-- zen_definer reaches tenants and subscribers only for the platform functions below.
CREATE POLICY definer_all ON tenants
  FOR ALL TO zen_definer
  USING (true) WITH CHECK (true);
CREATE POLICY definer_read ON sip_subscribers
  FOR SELECT TO zen_definer
  USING (true);
GRANT SELECT, INSERT, UPDATE ON tenants TO zen_definer;
GRANT SELECT (id, tenant_id) ON sip_subscribers TO zen_definer;

-- ---------------------------------------------------------------------------
-- Sign-in helpers
-- ---------------------------------------------------------------------------

-- Pre-tenant lookup by e-mail for sign-in. Returns only what password verification needs.
CREATE FUNCTION auth_find_user(p_email text)
RETURNS TABLE (id uuid, tenant_id uuid, password_hash text, roles text[], disabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.password_hash, u.roles, u.disabled
    FROM web_users u WHERE u.email = lower(p_email)
$$;

-- Session load: profile of one user (no password hash).
CREATE FUNCTION auth_load_user(p_id uuid)
RETURNS TABLE (id uuid, tenant_id uuid, email text, display_name text, roles text[],
               disabled boolean, sip_subscriber_id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.email, u.display_name, u.roles, u.disabled, u.sip_subscriber_id
    FROM web_users u WHERE u.id = p_id
$$;

CREATE FUNCTION auth_record_login(p_id uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE web_users SET last_login_at = now() WHERE id = p_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.login', 'web_user/' || u.id FROM web_users u WHERE u.id = p_id;
$$;

-- A platform admin may change their own password hash (tenant users use the RLS path).
CREATE FUNCTION auth_set_own_password(p_id uuid, p_password_hash text)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE web_users SET password_hash = p_password_hash, updated_at = now() WHERE id = p_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    SELECT u.tenant_id, u.id, 'auth.password_changed', 'web_user/' || u.id FROM web_users u WHERE u.id = p_id;
$$;

-- First start only: creates the first platform admin if none exists. Returns true if created.
CREATE FUNCTION auth_bootstrap_admin(p_email text, p_display_name text, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zc.auth_bootstrap_admin'));
  IF EXISTS (SELECT 1 FROM web_users WHERE tenant_id IS NULL) THEN
    RETURN false;
  END IF;
  INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles)
    VALUES (NULL, lower(p_email), p_display_name, p_password_hash, ARRAY['platform_admin'])
    RETURNING id INTO v_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    VALUES (NULL, NULL, 'platform.admin_bootstrapped', 'web_user/' || v_id);
  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- Platform-admin functions (cross-tenant). Each checks the actor and writes an audit row.
-- ---------------------------------------------------------------------------

CREATE FUNCTION platform_assert_admin(p_actor uuid)
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM web_users
                  WHERE id = p_actor AND tenant_id IS NULL AND NOT disabled
                    AND 'platform_admin' = ANY (roles)) THEN
    RAISE EXCEPTION 'not a platform admin' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE FUNCTION platform_list_tenants(p_actor uuid)
RETURNS TABLE (id uuid, slug text, name text, sip_domain text, created_at timestamptz,
               extension_count bigint, user_count bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM platform_assert_admin(p_actor);
  RETURN QUERY
    SELECT t.id, t.slug, t.name, t.sip_domain, t.created_at,
           (SELECT count(*) FROM sip_subscribers s WHERE s.tenant_id = t.id),
           (SELECT count(*) FROM web_users u WHERE u.tenant_id = t.id)
      FROM tenants t ORDER BY t.name;
END $$;

CREATE FUNCTION platform_create_tenant(p_actor uuid, p_slug text, p_name text, p_sip_domain text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM platform_assert_admin(p_actor);
  IF p_slug !~ '^[a-z][a-z0-9-]{1,30}$' THEN
    RAISE EXCEPTION 'invalid slug' USING ERRCODE = '22023';
  END IF;
  INSERT INTO tenants (slug, name, sip_domain) VALUES (p_slug, p_name, lower(p_sip_domain))
    RETURNING id INTO v_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (NULL, p_actor, 'platform.tenant_created', 'tenant/' || v_id,
            jsonb_build_object('slug', p_slug, 'name', p_name, 'sip_domain', lower(p_sip_domain)));
  RETURN v_id;
END $$;

CREATE FUNCTION platform_rename_tenant(p_actor uuid, p_id uuid, p_name text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM platform_assert_admin(p_actor);
  UPDATE tenants SET name = p_name WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (NULL, p_actor, 'platform.tenant_renamed', 'tenant/' || p_id, jsonb_build_object('name', p_name));
END $$;

-- Used before a platform admin acts inside a tenant: confirms the tenant exists.
CREATE FUNCTION platform_get_tenant(p_actor uuid, p_id uuid)
RETURNS TABLE (id uuid, slug text, name text, sip_domain text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM platform_assert_admin(p_actor);
  RETURN QUERY SELECT t.id, t.slug, t.name, t.sip_domain, t.created_at FROM tenants t WHERE t.id = p_id;
END $$;

CREATE FUNCTION platform_list_admins(p_actor uuid)
RETURNS TABLE (id uuid, email text, display_name text, disabled boolean,
               last_login_at timestamptz, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM platform_assert_admin(p_actor);
  RETURN QUERY SELECT u.id, u.email, u.display_name, u.disabled, u.last_login_at, u.created_at
                 FROM web_users u WHERE u.tenant_id IS NULL ORDER BY u.email;
END $$;

CREATE FUNCTION platform_create_admin(p_actor uuid, p_email text, p_display_name text, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM platform_assert_admin(p_actor);
  INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles)
    VALUES (NULL, lower(p_email), p_display_name, p_password_hash, ARRAY['platform_admin'])
    RETURNING id INTO v_id;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (NULL, p_actor, 'platform.admin_created', 'web_user/' || v_id, jsonb_build_object('email', lower(p_email)));
  RETURN v_id;
END $$;

-- Ownership and EXECUTE: owned by zen_definer, callable only by zen_app.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND (p.proname LIKE 'auth\_%' OR p.proname LIKE 'platform\_%')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO zen_app', f);
  END LOOP;
END $$;
