-- 085: public REST API keys, callback requests and outbound webhooks (build plan P3-13, ADR 0028).
-- Owners: services/web-admin (api_keys, api_callback_requests: the /api/public/v1 gateway) and
-- services/integrations (integration_webhook_subscriptions, integration_webhook_deliveries).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- api_keys: a company's keys for outside scripts. The key is shown once; only its SHA-256 is kept
-- (keys are 32 random bytes, so a plain hash is enough). Scopes limit what a key may do, each key has
-- its own requests-per-minute limit, and a revoked or expired key stops working within 60 seconds
-- (the gateway caches a lookup for at most 30). Keys are found before the company is known, so the
-- lookup is a SECURITY DEFINER function owned by zen_definer that returns one key by its public prefix.
--
-- api_callback_requests: "call this customer back" requests made through the public API. Creating one
-- publishes zc.<tenant>.callback.requested, which reaches the company's webhook subscriptions.
--
-- integration_webhook_subscriptions / integration_webhook_deliveries: signed outbound webhooks
-- (Standard Webhooks: webhook-id, webhook-timestamp, webhook-signature). The signing secret is
-- AES-256-GCM encrypted by the integrations service. Deliveries keep the payload until delivered or
-- given up (24 hours of retries), then for delivery statistics without it; purged after 7 days.
--
-- Tenant tables under FORCE RLS on app_current_tenant(). zen_report_reader gets nothing (keys, numbers
-- and payloads are not report data).

-- ---- API keys (web-admin) -------------------------------------------------------------------------

CREATE TABLE api_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- Public part of the key (zck_<prefix>_<secret>), unique across companies.
  prefix           text NOT NULL UNIQUE CHECK (prefix ~ '^[a-z0-9]{12}$'),
  secret_sha256    text NOT NULL CHECK (secret_sha256 ~ '^[0-9a-f]{64}$'),
  scopes           text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 10
                     AND array_to_string(scopes, ',') ~ '^[a-z_]{1,20}:(read|write)(,[a-z_]{1,20}:(read|write))*$'),
  rate_per_minute  integer NOT NULL DEFAULT 120 CHECK (rate_per_minute BETWEEN 1 AND 6000),
  expires_at       timestamptz,
  revoked_at       timestamptz,
  revoked_by       uuid,
  last_used_at     timestamptz,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id, created_at DESC);

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON api_keys TO zen_app;
GRANT UPDATE (name, revoked_at, revoked_by, rate_per_minute) ON api_keys TO zen_app;

CREATE POLICY definer_read ON api_keys FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_touch ON api_keys FOR UPDATE TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT (id, tenant_id, prefix, secret_sha256, scopes, rate_per_minute, expires_at, revoked_at, last_used_at)
  ON api_keys TO zen_definer;
GRANT UPDATE (last_used_at) ON api_keys TO zen_definer;

-- One key by its prefix, before the company is known. Returns the hash to compare, never a secret.
CREATE FUNCTION api_key_lookup(p_prefix text)
RETURNS TABLE (id uuid, tenant_id uuid, secret_sha256 text, scopes text[], rate_per_minute integer,
               expires_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT k.id, k.tenant_id, k.secret_sha256, k.scopes, k.rate_per_minute, k.expires_at, k.revoked_at
    FROM public.api_keys k WHERE k.prefix = p_prefix
$$;

-- Notes when a key was last used (the gateway calls it at most once a minute per key).
CREATE FUNCTION api_key_touch(p_id uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE public.api_keys SET last_used_at = now() WHERE id = p_id;
$$;

ALTER FUNCTION api_key_lookup(text) OWNER TO zen_definer;
ALTER FUNCTION api_key_touch(uuid) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION api_key_lookup(text), api_key_touch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_lookup(text), api_key_touch(uuid) TO zen_app;

-- ---- callback requests (web-admin public API) ----------------------------------------------------

CREATE TABLE api_callback_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  phone            text NOT NULL CHECK (phone ~ '^\+[0-9]{6,15}$'),
  name             text CHECK (length(name) <= 80),
  queue_number     text CHECK (queue_number ~ '^[0-9]{2,8}$'),
  note             text CHECK (length(note) <= 500),
  not_before       timestamptz,
  external_ref     text CHECK (length(external_ref) <= 100),
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'cancelled', 'completed')),
  api_key_id       uuid REFERENCES api_keys (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_callback_requests_recent_idx ON api_callback_requests (tenant_id, created_at DESC);
-- The same outside reference creates one request (a retried POST returns the first).
CREATE UNIQUE INDEX api_callback_requests_ref_idx ON api_callback_requests (tenant_id, external_ref) WHERE external_ref IS NOT NULL;

ALTER TABLE api_callback_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_callback_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_callback_requests FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON api_callback_requests TO zen_app;
GRANT UPDATE (status, updated_at) ON api_callback_requests TO zen_app;

-- ---- outbound webhooks (integrations) -------------------------------------------------------------

CREATE TABLE integration_webhook_subscriptions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  url              text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 1000),
  events           text[] NOT NULL CHECK (cardinality(events) BETWEEN 1 AND 30
                     AND array_to_string(events, ',') ~ '^[a-z_]+(\.[a-z_]+){1,3}(,[a-z_]+(\.[a-z_]+){1,3})*$'),
  enabled          boolean NOT NULL DEFAULT true,
  secret_key_id    text NOT NULL CHECK (length(secret_key_id) <= 40),
  secret_cipher    bytea NOT NULL CHECK (octet_length(secret_cipher) <= 1024),
  secret_hint      text NOT NULL CHECK (secret_hint ~ '^whsec_[A-Za-z0-9+/]{4}$'),
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integration_webhook_subscriptions_tenant_idx ON integration_webhook_subscriptions (tenant_id);

ALTER TABLE integration_webhook_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_webhook_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_webhook_subscriptions FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_webhook_subscriptions TO zen_app;

CREATE TABLE integration_webhook_deliveries (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  subscription_id  uuid NOT NULL REFERENCES integration_webhook_subscriptions (id) ON DELETE CASCADE,
  event_id         text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 100),
  event_type       text NOT NULL CHECK (event_type ~ '^[a-z_]+(\.[a-z_]+){1,3}$'),
  status           text NOT NULL CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  response_status  integer,
  latency_ms       integer,
  last_error       text CHECK (length(last_error) <= 300),
  payload          jsonb CHECK (octet_length(payload::text) <= 65536),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  UNIQUE (subscription_id, event_id),
  CHECK (status NOT IN ('pending', 'sending') OR payload IS NOT NULL)
);
CREATE INDEX integration_webhook_deliveries_due_idx ON integration_webhook_deliveries (next_attempt_at)
  WHERE status IN ('pending', 'sending');
CREATE INDEX integration_webhook_deliveries_sub_idx ON integration_webhook_deliveries (subscription_id, created_at DESC);

ALTER TABLE integration_webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_webhook_deliveries FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON integration_webhook_deliveries TO zen_app;
GRANT USAGE ON SEQUENCE integration_webhook_deliveries_id_seq TO zen_app;

CREATE POLICY definer_read ON integration_webhook_deliveries FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_purge ON integration_webhook_deliveries FOR DELETE TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, status, next_attempt_at, updated_at) ON integration_webhook_deliveries TO zen_definer;
GRANT DELETE ON integration_webhook_deliveries TO zen_definer;

-- Deliveries whose time has come, across companies (ids only).
CREATE FUNCTION integrations_due_webhooks(p_limit integer)
RETURNS TABLE (tenant_id uuid, id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT d.tenant_id, d.id FROM public.integration_webhook_deliveries d
   WHERE d.status IN ('pending', 'sending') AND d.next_attempt_at <= now()
   ORDER BY d.next_attempt_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;

-- Retention: finished deliveries older than p_keep (at least one day).
CREATE FUNCTION integrations_purge_webhooks(p_keep interval)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM public.integration_webhook_deliveries d
   WHERE d.status IN ('delivered', 'failed')
     AND d.updated_at < now() - greatest(p_keep, interval '1 day');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

ALTER FUNCTION integrations_due_webhooks(integer) OWNER TO zen_definer;
ALTER FUNCTION integrations_purge_webhooks(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION integrations_due_webhooks(integer), integrations_purge_webhooks(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations_due_webhooks(integer), integrations_purge_webhooks(interval) TO zen_app;
