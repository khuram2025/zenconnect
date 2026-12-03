-- 014: SIP trunks (carrier connections) and DID numbers (inbound numbers and where they ring).
-- See docs/adr/0014-sip-trunks-and-dids.md.
-- Owners: web-admin writes the configuration (under RLS, as zen_app); pbx-provisioner reads it to
-- render the FreeSWITCH gateways and inbound routes; pbx-control reports trunk health.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002 (tenants), 003
-- (audit_log, zen_definer) and 008 (zen_pbx_provisioner).

CREATE TABLE sip_trunks (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- Carrier SIP server: a host name or an IP address, no scheme or port.
  host                text NOT NULL CHECK (host ~ '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$'),
  port                integer NOT NULL DEFAULT 5060 CHECK (port BETWEEN 1 AND 65535),
  transport           text NOT NULL DEFAULT 'udp' CHECK (transport IN ('udp', 'tcp', 'tls')),
  -- register: digest credentials (username + secret in sip_trunk_secrets); `register` says whether
  -- to send REGISTER as well. ip: the carrier trusts our address; nothing is sent, and inbound
  -- calls are accepted only from inbound_cidrs.
  auth_mode           text NOT NULL DEFAULT 'register' CHECK (auth_mode IN ('register', 'ip')),
  username            text CHECK (length(username) BETWEEN 1 AND 128),
  register            boolean NOT NULL DEFAULT true,
  inbound_cidrs       cidr[] NOT NULL DEFAULT '{}',
  codecs              text[] NOT NULL DEFAULT ARRAY['PCMA', 'PCMU']
                        CHECK (cardinality(codecs) BETWEEN 1 AND 6
                               AND codecs <@ ARRAY['PCMA', 'PCMU', 'G722', 'G729', 'OPUS']),
  -- What callees see on outbound calls: the caller's extension number, this trunk's number, or the
  -- number the call already carries (e.g. a dialer campaign's caller ID).
  caller_id_mode      text NOT NULL DEFAULT 'trunk_number'
                        CHECK (caller_id_mode IN ('extension', 'trunk_number', 'passthrough')),
  caller_id_number    text CHECK (caller_id_number ~ '^\+[1-9][0-9]{6,14}$'),
  is_default_outbound boolean NOT NULL DEFAULT false,
  -- Optional dial prefix that selects this trunk (stripped before sending), e.g. 9 or 02.
  outbound_prefix     text CHECK (outbound_prefix ~ '^[0-9]{1,4}$'),
  -- Concurrent calls allowed by the carrier; NULL = no limit.
  max_channels        integer CHECK (max_channels BETWEEN 1 AND 10000),
  enabled             boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, outbound_prefix),
  -- Named so callers can map a violation to a form field.
  CONSTRAINT sip_trunks_ip_not_registered CHECK (auth_mode = 'register' OR NOT register),
  CONSTRAINT sip_trunks_username_required CHECK (auth_mode = 'ip' OR username IS NOT NULL),
  CONSTRAINT sip_trunks_inbound_cidrs_required CHECK (auth_mode = 'register' OR cardinality(inbound_cidrs) > 0),
  CONSTRAINT sip_trunks_caller_id_number_required CHECK (caller_id_mode <> 'trunk_number' OR caller_id_number IS NOT NULL)
);
-- At most one default outbound trunk per tenant.
CREATE UNIQUE INDEX sip_trunks_default_outbound_key ON sip_trunks (tenant_id) WHERE is_default_outbound;

-- Trunk passwords. Kept apart so the app role cannot read them back: web-admin sets them through
-- set_trunk_secret() and only the provisioner (which must hand them to FreeSWITCH) can SELECT.
CREATE TABLE sip_trunk_secrets (
  trunk_id    uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  password    text NOT NULL CHECK (length(password) BETWEEN 1 AND 256),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE did_numbers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- A number belongs to one tenant on the whole appliance.
  e164          text NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  -- The trunk the number arrives on; NULL = any of the tenant's trunks.
  trunk_id      uuid,
  target_type   text NOT NULL CHECK (target_type IN ('extension', 'queue', 'ivr', 'voicemail')),
  -- extension number, queue number (80xx), IVR flow id, or the mailbox's extension number.
  target_value  text NOT NULL CHECK (length(target_value) BETWEEN 1 AND 64),
  description   text CHECK (length(description) <= 200),
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE SET NULL (trunk_id)
);
CREATE INDEX did_numbers_tenant_idx ON did_numbers (tenant_id);
CREATE INDEX did_numbers_trunk_idx ON did_numbers (trunk_id) WHERE trunk_id IS NOT NULL;

-- Last known health of each trunk, written by the PBX side (pbx-control, as zen_pbx_provisioner)
-- next to its zc.<tid>.pbx.trunk.status event, so screens show it without waiting for one.
CREATE TABLE sip_trunk_status (
  trunk_id    uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  state       text NOT NULL CHECK (state IN ('up', 'down', 'registering', 'failed', 'unknown')),
  last_error  text CHECK (length(last_error) <= 500),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Row-level security: every table is per tenant (app.tenant_id).
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sip_trunks', 'sip_trunk_secrets', 'did_numbers', 'sip_trunk_status']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- The app (web-admin) manages trunks and numbers and reads health; it never touches secrets.
GRANT SELECT, INSERT, UPDATE, DELETE ON sip_trunks, did_numbers TO zen_app;
GRANT SELECT ON sip_trunk_status TO zen_app;

-- The provisioner renders every tenant's gateways and inbound routes, so it reads across tenants
-- (like 008 does for subscribers), including trunk passwords, and records trunk health.
CREATE POLICY pbx_provisioner_read ON sip_trunks FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON did_numbers FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON sip_trunk_secrets FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_all ON sip_trunk_status FOR ALL TO zen_pbx_provisioner USING (true) WITH CHECK (true);
GRANT SELECT ON sip_trunks, did_numbers, sip_trunk_secrets TO zen_pbx_provisioner;
GRANT SELECT, INSERT, UPDATE, DELETE ON sip_trunk_status TO zen_pbx_provisioner;

-- ---------------------------------------------------------------------------
-- Secrets: write-only for the app.
-- ---------------------------------------------------------------------------
CREATE POLICY definer_read ON sip_trunks FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_all ON sip_trunk_secrets FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT (id, tenant_id) ON sip_trunks TO zen_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON sip_trunk_secrets TO zen_definer;

-- Sets (or, with NULL or '', clears) a trunk's password. The trunk must belong to the caller's
-- tenant (app.tenant_id); writes an audit row without the value.
CREATE FUNCTION set_trunk_secret(p_trunk_id uuid, p_password text, p_actor uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_tenant uuid := app_current_tenant();
BEGIN
  IF v_tenant IS NULL OR NOT EXISTS (SELECT 1 FROM sip_trunks WHERE id = p_trunk_id AND tenant_id = v_tenant) THEN
    RAISE EXCEPTION 'trunk not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_password IS NULL OR p_password = '' THEN
    DELETE FROM sip_trunk_secrets WHERE trunk_id = p_trunk_id;
  ELSE
    INSERT INTO sip_trunk_secrets (trunk_id, tenant_id, password) VALUES (p_trunk_id, v_tenant, p_password)
      ON CONFLICT (trunk_id) DO UPDATE SET password = EXCLUDED.password, updated_at = now();
  END IF;
  INSERT INTO audit_log (tenant_id, actor_user_id, action, target)
    VALUES (v_tenant, p_actor, CASE WHEN p_password IS NULL OR p_password = '' THEN 'trunk.secret_cleared' ELSE 'trunk.secret_set' END,
            'sip_trunk/' || p_trunk_id);
END $$;

-- Which of the caller's trunks have a password set (never the value), for "Saved" in forms.
CREATE FUNCTION sip_trunks_with_secret() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT trunk_id FROM sip_trunk_secrets WHERE tenant_id = app_current_tenant()
$$;

ALTER FUNCTION set_trunk_secret(uuid, text, uuid) OWNER TO zen_definer;
ALTER FUNCTION sip_trunks_with_secret() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION set_trunk_secret(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sip_trunks_with_secret() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_trunk_secret(uuid, text, uuid) TO zen_app;
GRANT EXECUTE ON FUNCTION sip_trunks_with_secret() TO zen_app;
