-- 083: no-code REST actions and the outbound address allow-list (build plan P3-10, ADR 0023 section 11).
-- Owner: services/integrations. Applied by deploy/compose/migrate.sh inside a transaction.
--
-- integration_custom_actions: an administrator describes one call to any REST system (courier status,
-- payment link, calendar slot) with no code: method, URL, query, header and body templates that use
-- {{input.<field>}} and {{secret.<name>}}, the fields the AI agent must supply, and which parts of the
-- JSON answer it gets back (output fields by path). Credentials are AES-256-GCM encrypted by the service
-- (INTEGRATIONS_SECRET_KEYS) and bound to the company and the action id; the API never returns them.
-- AI agents run them through the custom_action_read / custom_action_write tools.
--
-- integration_egress_allow: internal addresses (private, loopback, link-local, carrier-grade NAT) a
-- company's custom actions and webhooks may call. Anything else internal is refused after DNS, on the
-- address actually dialled; cloud metadata addresses are refused even when listed.
--
-- Tenant tables under FORCE RLS on app_current_tenant(); zen_app gets only what the service uses.
-- zen_report_reader gets nothing here (definitions and credentials are not report data).

CREATE TABLE integration_custom_actions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{2,40}$'),
  label             text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  description       text NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  kind              text NOT NULL CHECK (kind IN ('read', 'write')),
  risk              text NOT NULL DEFAULT 'low' CHECK (risk IN ('low', 'medium', 'high')),
  method            text NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
  url               text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 1000),
  query             jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(query) = 'object' AND octet_length(query::text) <= 4096),
  headers           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(headers) = 'object' AND octet_length(headers::text) <= 4096),
  body              jsonb CHECK (octet_length(body::text) <= 16384),
  auth              jsonb NOT NULL DEFAULT '{"type": "none"}' CHECK (jsonb_typeof(auth) = 'object'),
  input_fields      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(input_fields) = 'array' AND jsonb_array_length(input_fields) <= 20),
  output_fields     jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(output_fields) = 'array' AND jsonb_array_length(output_fields) <= 30),
  not_found_status  integer[] NOT NULL DEFAULT '{404}' CHECK (cardinality(not_found_status) <= 5),
  timeout_ms        integer NOT NULL DEFAULT 8000 CHECK (timeout_ms BETWEEN 500 AND 15000),
  -- Writes only: keep the request in the write queue (084) while the system is down.
  queue_when_down   boolean NOT NULL DEFAULT false,
  -- What the AI agent tells the customer when the system cannot be reached.
  unavailable_message text CHECK (length(unavailable_message) <= 300),
  enabled           boolean NOT NULL DEFAULT true,
  secret_key_id     text CHECK (length(secret_key_id) <= 40),
  secret_cipher     bytea CHECK (octet_length(secret_cipher) <= 16384),
  secret_fields     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(secret_fields) <= 10),
  version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_test_at      timestamptz,
  last_test_status  text CHECK (last_test_status IN ('ok', 'failed')),
  last_test_detail  text CHECK (length(last_test_detail) <= 300),
  created_by        uuid,
  updated_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  CHECK (kind = 'write' OR NOT queue_when_down)
);
CREATE INDEX integration_custom_actions_tenant_idx ON integration_custom_actions (tenant_id, name);

ALTER TABLE integration_custom_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_custom_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_custom_actions FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_custom_actions TO zen_app;

CREATE TABLE integration_egress_allow (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  cidr        cidr NOT NULL,
  note        text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, cidr),
  -- No "everything" entries: at least a /8 for IPv4 and a /32 for IPv6.
  CHECK ((family(cidr) = 4 AND masklen(cidr) >= 8) OR (family(cidr) = 6 AND masklen(cidr) >= 32))
);

ALTER TABLE integration_egress_allow ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_egress_allow FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_egress_allow FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON integration_egress_allow TO zen_app;
