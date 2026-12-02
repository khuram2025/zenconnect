-- 005: desk phone provisioning. Owner: services/device-provisioning.
-- Applied by deploy/compose/migrate.sh inside a transaction; the zen_provision
-- password is set there from PROVISION_DB_PASSWORD.
--
-- Plaintext SIP passwords are never stored. Phones need them in their config,
-- so sip_device_secrets keeps each extension's password sealed with
-- AES-256-GCM (key PROVISION_SECRET_KEY in .env, never in the database):
--   nonce = 12 random bytes, AAD = 'zc-sip-secret/v1|<tenant_id>|<subscriber_id>|<key_id>'.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_provision') THEN
    -- Provisioning service: not superuser, no BYPASSRLS; sets app.tenant_id per transaction.
    CREATE ROLE zen_provision LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO zen_provision', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO zen_provision;

-- Read the tenant's SIP domain and its subscribers; rotating a password
-- rewrites only the HA1 columns (tenant_isolation policy still applies).
GRANT SELECT ON tenants TO zen_provision;
GRANT SELECT ON sip_subscribers TO zen_provision;
GRANT UPDATE (ha1, ha1b) ON sip_subscribers TO zen_provision;

-- A row's subscriber must belong to the row's tenant (RLS on the writer only
-- proves tenant_id is the writer's tenant, not that subscriber_id is).
CREATE FUNCTION prov_check_subscriber_tenant() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sip_subscribers s
                 WHERE s.id = NEW.subscriber_id AND s.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'subscriber % is not in tenant %', NEW.subscriber_id, NEW.tenant_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION prov_check_subscriber_tenant() FROM PUBLIC;

CREATE TABLE sip_device_secrets (
  subscriber_id      bigint PRIMARY KEY REFERENCES sip_subscribers (id) ON DELETE CASCADE,
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  secret_ciphertext  bytea NOT NULL,
  nonce              bytea NOT NULL CHECK (length(nonce) = 12),
  key_id             text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  rotated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sip_device_secrets_tenant_idx ON sip_device_secrets (tenant_id);
CREATE TRIGGER sip_device_secrets_tenant_check BEFORE INSERT OR UPDATE ON sip_device_secrets
  FOR EACH ROW EXECUTE FUNCTION prov_check_subscriber_tenant();

-- Provisioning profiles: site-wide phone settings (VLAN, codecs, firmware pins...).
CREATE TABLE prov_profiles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  is_default  boolean NOT NULL DEFAULT false,
  settings    jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX prov_profiles_one_default ON prov_profiles (tenant_id) WHERE is_default;

-- Phones. A MAC belongs to one tenant on this appliance. lines/keys are the
-- vendor-neutral layout (lines name extensions by number; no secrets).
-- bundle_* holds the phone's own sealed credentials: provisioning password,
-- per-device URL token, admin password, device certificate private key.
CREATE TABLE prov_devices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  mac                 text NOT NULL UNIQUE CHECK (mac ~ '^[0-9a-f]{12}$'),
  model_id            text NOT NULL CHECK (model_id ~ '^[a-z0-9-]{1,64}$'),
  label               text NOT NULL DEFAULT '' CHECK (length(label) <= 64),
  profile_id          uuid,
  lines               jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(lines) = 'array'),
  keys                jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(keys) = 'array'),
  state               text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'bound', 'disabled')),
  auto_bind_until     timestamptz,
  bound_at            timestamptz,
  bind_method         text CHECK (bind_method IN ('activation', 'zero_touch_window', 'factory_cert')),
  bundle_ciphertext   bytea,
  bundle_nonce        bytea,
  bundle_key_id       text,
  cert_serial         text,
  cert_pem            text,
  cert_not_after      timestamptz,
  config_changed_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz,
  last_seen_ip        inet,
  last_seen_ua        text,
  last_seen_firmware  text,
  last_config_hash    text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES prov_profiles (tenant_id, id) ON DELETE SET NULL (profile_id),
  CHECK (state <> 'bound' OR (bundle_ciphertext IS NOT NULL AND bound_at IS NOT NULL))
);
CREATE INDEX prov_devices_tenant_idx ON prov_devices (tenant_id, created_at);

-- Provisioning URL tokens (only SHA-256 hashes are stored):
--   site       - zero-touch URL for DHCP option 66 / vendor redirect, may expire;
--   activation - one phone, one use, expires;
--   device     - one phone's own URL after it is bound.
CREATE TABLE prov_tokens (
  id          uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  token_hash  bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('site', 'activation', 'device')),
  device_id   uuid REFERENCES prov_devices (id) ON DELETE CASCADE,
  label       text NOT NULL DEFAULT '' CHECK (length(label) <= 64),
  expires_at  timestamptz,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'site') = (device_id IS NULL))
);
CREATE INDEX prov_tokens_tenant_idx ON prov_tokens (tenant_id, kind);
CREATE INDEX prov_tokens_device_idx ON prov_tokens (device_id);

-- Phones that asked a site URL for a config but are not assigned yet
-- ("discovered phones" in the admin UI).
CREATE TABLE prov_discovered (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  mac         text NOT NULL CHECK (mac ~ '^[0-9a-f]{12}$'),
  vendor      text NOT NULL,
  model_id    text,
  user_agent  text NOT NULL DEFAULT '',
  ip          inet,
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mac)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sip_device_secrets', 'prov_profiles', 'prov_devices', 'prov_tokens', 'prov_discovered'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_provision', t);
  END LOOP;
END $$;

-- Appliance provisioning CA (one row, not tenant data). The private key is
-- sealed with PROVISION_SECRET_KEY, AAD 'zc-prov-ca/v1|<key_id>'.
CREATE TABLE prov_ca (
  id              smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cert_pem        text NOT NULL,
  key_ciphertext  bytea NOT NULL,
  key_nonce       bytea NOT NULL,
  key_id          text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON prov_ca TO zen_provision;

-- A phone's first request carries only a URL token, so the service must learn
-- the tenant before it can set app.tenant_id. This returns the tenant for a
-- token hash and nothing else; tokens are 256-bit random values.
CREATE FUNCTION prov_resolve_token(p_hash bytea)
  RETURNS TABLE (tenant_id uuid, kind text, device_id uuid, expires_at timestamptz,
                 used_at timestamptz, revoked_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT t.tenant_id, t.kind, t.device_id, t.expires_at, t.used_at, t.revoked_at
  FROM public.prov_tokens t WHERE t.token_hash = p_hash
$$;
REVOKE ALL ON FUNCTION prov_resolve_token(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION prov_resolve_token(bytea) TO zen_provision;
