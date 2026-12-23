-- 175: AI tools that sign in with OAuth, such as ChatGPT (improvement plan Phase 6, ADR 0175).
-- Owner: services/web-admin (server/src/public/oauth.ts and Integrations > API & webhooks).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- 174 gives each approved AI tool a key that somebody pastes into it. Tools that take no key send the
-- administrator to the console instead, who approves there, and the tool collects short-lived tokens. This is
-- off until a company switches it on, and only for the makers it lists.
--
--   ai_tool_sign_in   the company's switch and the web addresses whose AI tools may ask
--   ai_tool_codes     one approval on its way back to the tool: two minutes, used once
--   ai_tool_tokens    access tokens (an hour) and refresh tokens (30 days, replaced at each use)
--   ai_tool_connections gains client_id, resource and person_id for connections made this way
--
-- A connection still has its row in api_keys (085), for its name, end, limit and last use; the key itself was
-- never shown to anybody. Codes and tokens are 32 random bytes and only their SHA-256 is kept.
--
-- Tenant tables under FORCE RLS on app_current_tenant(). Codes and tokens arrive before the company is known, so
-- they are found by SECURITY DEFINER functions owned by zen_definer. zen_report_reader gets nothing.

CREATE TABLE ai_tool_sign_in (
  tenant_id     uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  client_hosts  text[] NOT NULL DEFAULT '{}' CHECK (cardinality(client_hosts) <= 20
                  AND array_to_string(client_hosts, ',') ~ '^([a-z0-9.-]{4,253}(,[a-z0-9.-]{4,253})*)?$'),
  updated_by    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE ai_tool_connections
  ADD COLUMN client_id  text CHECK (client_id ~ '^https://[a-z0-9.-]+/' AND length(client_id) <= 500),
  ADD COLUMN resource   text CHECK (length(resource) <= 500),
  ADD COLUMN person_id  uuid,
  ADD CONSTRAINT ai_tool_connections_sign_in CHECK (num_nonnulls(client_id, resource, person_id) IN (0, 3));

CREATE TABLE ai_tool_codes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  code_sha256      text NOT NULL UNIQUE CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  -- The id the connection gets when the tool collects its tokens.
  connection_id    uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id        text NOT NULL CHECK (client_id ~ '^https://[a-z0-9.-]+/' AND length(client_id) <= 500),
  redirect_uri     text NOT NULL CHECK (length(redirect_uri) <= 1000),
  code_challenge   text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  resource         text NOT NULL CHECK (length(resource) <= 500),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  allowed          text[] NOT NULL CHECK (cardinality(allowed) BETWEEN 1 AND 40),
  expires_in_days  integer CHECK (expires_in_days BETWEEN 1 AND 730),
  person_id        uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz
);
CREATE INDEX ai_tool_codes_tenant_idx ON ai_tool_codes (tenant_id, expires_at);

CREATE TABLE ai_tool_tokens (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES ai_tool_connections (id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('access', 'refresh')),
  token_sha256   text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  -- Refresh tokens: when it was exchanged for the next one.
  used_at        timestamptz
);
CREATE INDEX ai_tool_tokens_connection_idx ON ai_tool_tokens (connection_id, expires_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_tool_sign_in', 'ai_tool_codes', 'ai_tool_tokens'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('CREATE POLICY definer_read ON %I FOR SELECT TO zen_definer USING (true)', t);
  END LOOP;
END $$;
CREATE POLICY definer_read ON ai_tool_connections FOR SELECT TO zen_definer USING (true);

GRANT SELECT, INSERT, UPDATE ON ai_tool_sign_in TO zen_app;
GRANT SELECT, INSERT, DELETE ON ai_tool_codes, ai_tool_tokens TO zen_app;
GRANT UPDATE (used_at) ON ai_tool_codes, ai_tool_tokens TO zen_app;
GRANT SELECT ON ai_tool_sign_in TO zen_definer;
GRANT SELECT (id, tenant_id, api_key_id, client_id, resource, person_id) ON ai_tool_connections TO zen_definer;
GRANT SELECT (tenant_id, code_sha256) ON ai_tool_codes TO zen_definer;
GRANT SELECT (tenant_id, connection_id, kind, token_sha256, expires_at) ON ai_tool_tokens TO zen_definer;

-- True when any company uses this. While none does, the server shows no sign of it.
CREATE FUNCTION ai_tool_sign_in_used()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.ai_tool_sign_in WHERE enabled)
$$;

-- May this tool still act for this person: the switch is on, its maker is listed, and the person who approved it
-- is still an administrator who can sign in.
CREATE FUNCTION ai_tool_sign_in_ok(p_tenant uuid, p_client_id text, p_person uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.ai_tool_sign_in s
                  WHERE s.tenant_id = p_tenant AND s.enabled
                    AND substring(p_client_id FROM '^https://([a-z0-9.-]+)/') = ANY (s.client_hosts))
     AND EXISTS (SELECT 1 FROM public.web_users u
                  WHERE u.id = p_person AND NOT u.disabled
                    AND ((u.tenant_id = p_tenant AND 'tenant_admin' = ANY (u.roles))
                      OR (u.tenant_id IS NULL AND 'platform_admin' = ANY (u.roles))))
$$;

-- The company of a code; everything else about it is read as that company.
CREATE FUNCTION ai_tool_code_tenant(p_sha256 text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT c.tenant_id FROM public.ai_tool_codes c WHERE c.code_sha256 = p_sha256
$$;

-- One token by its hash, with what decides whether it still opens anything.
CREATE FUNCTION ai_tool_token_lookup(p_sha256 text)
RETURNS TABLE (tenant_id uuid, connection_id uuid, kind text, token_expires_at timestamptz, resource text, ok boolean,
               key_id uuid, scopes text[], rate_per_minute integer, key_expires_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT t.tenant_id, t.connection_id, t.kind, t.expires_at, a.resource, public.ai_tool_sign_in_ok(a.tenant_id, a.client_id, a.person_id),
         k.id, k.scopes, k.rate_per_minute, k.expires_at, k.revoked_at
    FROM public.ai_tool_tokens t
    JOIN public.ai_tool_connections a ON a.id = t.connection_id
    JOIN public.api_keys k ON k.id = a.api_key_id
   WHERE t.token_sha256 = p_sha256
$$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('ai_tool_sign_in_used', 'ai_tool_sign_in_ok', 'ai_tool_code_tenant', 'ai_tool_token_lookup')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO zen_app', f);
  END LOOP;
END $$;
