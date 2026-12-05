-- 019: AI provider keys and per-task model choices.
-- Owner: services/ai-gateway (see docs/adr/0016-ai-provider-settings.md).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * ai_credentials holds provider API keys. tenant_id NULL = a platform (site admin) key.
--     The key itself is only ever stored encrypted by the AI gateway (AES-256-GCM with a
--     master key that lives in the gateway's environment, never in the database), bound
--     to the row id and owner as associated data, so a ciphertext copied to another row or
--     tenant does not decrypt. Only a short hint (last 4 characters) is kept in clear.
--   * Tenant rows: ENABLE + FORCE row-level security on app_current_tenant() as usual.
--     Platform rows (tenant_id NULL) and the cross-tenant views are visible only in a
--     transaction that sets app.ai_scope = 'platform'; the gateway does that only for
--     platform-admin requests and to read the platform defaults a tenant falls back to.
--   * ai_tenant_settings: who manages a tenant's AI (the tenant or the site admin), whether
--     the tenant may add its own keys, which platform keys it may use, and its per-task
--     model picks. ai_platform_settings: the platform's default per-task picks.

CREATE TABLE ai_credentials (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid REFERENCES tenants (id) ON DELETE CASCADE,
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  provider           text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  base_url           text CHECK (base_url IS NULL OR (length(base_url) <= 500 AND base_url ~ '^https?://[^\s]+$')),
  options            jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(options) = 'object'),
  secret_ciphertext  bytea CHECK (secret_ciphertext IS NULL OR length(secret_ciphertext) BETWEEN 29 AND 8192),
  secret_key_id      text CHECK (secret_key_id IS NULL OR secret_key_id ~ '^[A-Za-z0-9_.-]{1,32}$'),
  secret_hint        text CHECK (secret_hint IS NULL OR length(secret_hint) <= 8),
  -- Platform keys only: every tenant may use it (otherwise only tenants granted it).
  shared             boolean NOT NULL DEFAULT false CHECK (NOT shared OR tenant_id IS NULL),
  status             text NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'ok', 'failed')),
  status_detail      text CHECK (length(status_detail) <= 500),
  tested_at          timestamptz,
  -- Model ids the provider listed at the last successful test (for the model picker).
  models             jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(models) = 'array'),
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((secret_ciphertext IS NULL) = (secret_key_id IS NULL))
);
CREATE UNIQUE INDEX ai_credentials_tenant_name ON ai_credentials (tenant_id, lower(name)) WHERE tenant_id IS NOT NULL;
CREATE UNIQUE INDEX ai_credentials_platform_name ON ai_credentials (lower(name)) WHERE tenant_id IS NULL;

CREATE TABLE ai_tenant_settings (
  tenant_id             uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  -- Set by the site admin only.
  managed_by            text NOT NULL DEFAULT 'tenant' CHECK (managed_by IN ('tenant', 'platform')),
  allow_own_keys        boolean NOT NULL DEFAULT true,
  granted_credentials   uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(granted_credentials) <= 50),
  -- Set by whoever manages the tenant's AI.
  -- tasks: {"<task>": {"targets": [{"credential_id": "<uuid>", "model": "...", "options": {...}}]}}
  tasks                 jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(tasks) = 'object'),
  -- After the tenant's own picks fail, try the platform's defaults and built-in chain.
  fallback_to_platform  boolean NOT NULL DEFAULT true,
  updated_by            uuid,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_platform_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  tasks       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(tasks) = 'object'),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION ai_platform_scope() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.ai_scope', true), '') = 'platform' $$;

ALTER TABLE ai_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_credentials FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY platform_rows ON ai_credentials FOR ALL
  USING (tenant_id IS NULL AND ai_platform_scope())
  WITH CHECK (tenant_id IS NULL AND ai_platform_scope());

ALTER TABLE ai_tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_tenant_settings FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
-- The site admin's tenant list (managed_by, keys allowed) across tenants.
CREATE POLICY platform_read ON ai_tenant_settings FOR SELECT
  USING (ai_platform_scope());

ALTER TABLE ai_platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_rows ON ai_platform_settings FOR ALL
  USING (ai_platform_scope())
  WITH CHECK (ai_platform_scope());

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_credentials, ai_tenant_settings, ai_platform_settings TO zen_app;
GRANT EXECUTE ON FUNCTION ai_platform_scope() TO zen_app;
