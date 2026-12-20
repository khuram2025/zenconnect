-- 112: single sign-on with a company's identity provider over OpenID Connect (build plan P6-05, second part;
-- ADR 0035 section 6). Microsoft Entra ID, Okta, Google Workspace, Keycloak and others all speak OIDC.
--
--   * auth_sso_providers: one row per provider of a company: issuer, client id, the groups claim and how its
--     groups map to ZenConnect roles, whether a first sign-in creates the person (only for the listed e-mail
--     domains). The client secret is write-only for the app role: it can set it but never read it back; only
--     auth_sso_client_secret() (zen_definer) returns it, to web-admin, at sign-in.
--   * auth_sso_identities: which provider subject is which person, so a renamed e-mail still finds them.
-- Before sign-in there is no company context, so the sign-in page and the callback reach providers through
-- SECURITY DEFINER functions that return only what they need. Every SSO sign-in, refusal and person created is
-- written to the audit log.

CREATE TABLE auth_sso_providers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  issuer           text NOT NULL CHECK (issuer ~ '^https?://[^[:space:]]+$' AND length(issuer) <= 400),
  client_id        text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 300),
  client_secret    text CHECK (length(client_secret) BETWEEN 1 AND 2000),   -- NULL: public client (PKCE only)
  scopes           text NOT NULL DEFAULT 'openid email profile' CHECK (scopes ~ '^openid( [A-Za-z0-9_.:/-]+){0,20}$'),
  groups_claim     text NOT NULL DEFAULT 'groups' CHECK (groups_claim ~ '^[A-Za-z0-9_.:/-]{1,100}$'),
  -- [{"group": "<group id or name>", "roles": ["supervisor", ...]}, ...]; a person gets the union of their groups' roles
  role_map         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(role_map) = 'array' AND jsonb_array_length(role_map) <= 200),
  -- roles for someone in none of the mapped groups; empty = such a person cannot sign in
  default_roles    text[] NOT NULL DEFAULT '{}' CHECK (default_roles <@ ARRAY['tenant_admin','supervisor','agent','developer']),
  create_users     boolean NOT NULL DEFAULT false,
  email_domains    text[] NOT NULL DEFAULT '{}'
                     CHECK (cardinality(email_domains) <= 20 AND array_to_string(email_domains, ',') ~ '^([a-z0-9.-]+(,[a-z0-9.-]+)*)?$'),
  enabled          boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, issuer, client_id)
);
ALTER TABLE auth_sso_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sso_providers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON auth_sso_providers FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_read ON auth_sso_providers FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, name, issuer, client_id, scopes, groups_claim, role_map, default_roles, create_users,
              email_domains, enabled, created_at, updated_at) ON auth_sso_providers TO zen_app;
GRANT INSERT, UPDATE, DELETE ON auth_sso_providers TO zen_app;
GRANT SELECT ON auth_sso_providers TO zen_definer;

CREATE TABLE auth_sso_identities (
  provider_id  uuid NOT NULL,
  tenant_id    uuid NOT NULL,
  subject      text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id      uuid NOT NULL REFERENCES web_users (id) ON DELETE CASCADE,
  email        text,
  groups       text[] NOT NULL DEFAULT '{}',
  last_login_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, subject),
  UNIQUE (provider_id, user_id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES auth_sso_providers (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX auth_sso_identities_user_idx ON auth_sso_identities (user_id);
CREATE INDEX auth_sso_identities_tenant_idx ON auth_sso_identities (tenant_id);
ALTER TABLE auth_sso_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sso_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON auth_sso_identities FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON auth_sso_identities FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON auth_sso_identities TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_sso_identities TO zen_definer;

-- Enabled providers for the sign-in page: of one company (by short name or phone domain), or of every company
-- when p_company is NULL (an appliance has one).
CREATE FUNCTION auth_sso_list(p_company text)
RETURNS TABLE (id uuid, name text, company text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p.id, p.name, t.slug FROM auth_sso_providers p JOIN tenants t ON t.id = p.tenant_id
   WHERE p.enabled AND (p_company IS NULL OR t.slug = lower(p_company) OR lower(t.sip_domain) = lower(p_company))
   ORDER BY t.slug, p.name
   LIMIT 20
$$;

-- What the sign-in needs about one provider (never the secret).
CREATE FUNCTION auth_sso_provider(p_id uuid)
RETURNS TABLE (id uuid, tenant_id uuid, name text, issuer text, client_id text, has_secret boolean, scopes text,
               groups_claim text, role_map jsonb, default_roles text[], create_users boolean, email_domains text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p.id, p.tenant_id, p.name, p.issuer, p.client_id, p.client_secret IS NOT NULL, p.scopes, p.groups_claim,
         p.role_map, p.default_roles, p.create_users, p.email_domains
    FROM auth_sso_providers p WHERE p.id = p_id AND p.enabled
$$;

-- Whether a secret is stored (for the settings page, which may not read it).
CREATE FUNCTION auth_sso_has_secret(p_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT client_secret IS NOT NULL FROM auth_sso_providers WHERE id = p_id AND tenant_id = app_current_tenant() $$;

CREATE FUNCTION auth_sso_client_secret(p_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT client_secret FROM auth_sso_providers WHERE id = p_id AND enabled $$;

-- Signs in one verified identity: the person linked to (provider, subject); else the company's person with that
-- e-mail (then linked); else a new person when the provider may create them and the e-mail's domain is listed.
-- Roles come from the provider's group mapping on every sign-in (p_roles, computed by web-admin from the
-- verified token); an empty set refuses. Returns (user_id, outcome) where outcome is signed_in, created,
-- refused_no_role, refused_disabled, refused_no_account, refused_domain or refused_other_company.
CREATE FUNCTION auth_sso_sign_in(p_provider uuid, p_subject text, p_email text, p_name text, p_groups text[],
                                 p_roles text[], p_password_hash text)
RETURNS TABLE (user_id uuid, outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  pr auth_sso_providers%ROWTYPE;
  u web_users%ROWTYPE;
  v_email text := lower(nullif(trim(p_email), ''));
  v_out text;
BEGIN
  SELECT * INTO pr FROM auth_sso_providers WHERE id = p_provider AND enabled;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'provider not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT w.* INTO u FROM auth_sso_identities i JOIN web_users w ON w.id = i.user_id
   WHERE i.provider_id = p_provider AND i.subject = p_subject;
  IF NOT FOUND AND v_email IS NOT NULL THEN
    SELECT w.* INTO u FROM web_users w WHERE w.email = v_email;
    IF FOUND AND u.tenant_id IS DISTINCT FROM pr.tenant_id THEN
      v_out := 'refused_other_company';
      u := NULL;
    END IF;
  END IF;

  IF v_out IS NULL AND u.id IS NULL THEN
    IF NOT pr.create_users THEN
      v_out := 'refused_no_account';
    ELSIF v_email IS NULL OR NOT (split_part(v_email, '@', 2) = ANY (pr.email_domains)) THEN
      v_out := 'refused_domain';
    ELSIF cardinality(p_roles) = 0 THEN
      v_out := 'refused_no_role';
    ELSE
      INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles)
        VALUES (pr.tenant_id, v_email, left(coalesce(nullif(trim(p_name), ''), split_part(v_email, '@', 1)), 120), p_password_hash, p_roles)
        RETURNING * INTO u;
      v_out := 'created';
    END IF;
  ELSIF v_out IS NULL AND u.disabled THEN
    v_out := 'refused_disabled';
  ELSIF v_out IS NULL AND cardinality(p_roles) = 0 THEN
    v_out := 'refused_no_role';
  END IF;

  IF v_out IS NULL OR v_out = 'created' THEN
    IF v_out IS NULL THEN
      v_out := 'signed_in';
      IF u.roles IS DISTINCT FROM p_roles THEN
        UPDATE web_users SET roles = p_roles, updated_at = now() WHERE id = u.id;
        INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
          VALUES (pr.tenant_id, u.id, 'auth.sso_roles_changed', 'web_user/' || u.id,
                  jsonb_build_object('provider', pr.name, 'before', u.roles, 'after', p_roles));
      END IF;
    END IF;
    INSERT INTO auth_sso_identities (provider_id, tenant_id, subject, user_id, email, groups, last_login_at)
      VALUES (p_provider, pr.tenant_id, p_subject, u.id, v_email, coalesce(p_groups, '{}'), now())
    ON CONFLICT (provider_id, subject) DO UPDATE SET email = EXCLUDED.email, groups = EXCLUDED.groups, last_login_at = now();
    UPDATE web_users SET last_login_at = now() WHERE id = u.id;
  END IF;

  INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
    VALUES (pr.tenant_id, u.id,
            CASE v_out WHEN 'signed_in' THEN 'auth.sso_login' WHEN 'created' THEN 'auth.sso_user_created' ELSE 'auth.sso_refused' END,
            CASE WHEN u.id IS NULL THEN 'sso_provider/' || pr.id ELSE 'web_user/' || u.id END,
            jsonb_build_object('provider', pr.name, 'outcome', v_out, 'groups', cardinality(coalesce(p_groups, '{}'))));
  RETURN QUERY SELECT u.id, v_out;
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'auth\_sso\_%'
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO zen_app', f);
  END LOOP;
END $$;
