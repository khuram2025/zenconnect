-- 020: per-tenant dialling rules (country code, prefixes, emergency numbers and route), trunk
-- failover order and display name, and the DID used as an extension's outgoing caller ID.
-- Owners: web-admin writes (under RLS, as zen_app); pbx-provisioner reads it to render the dial
-- plan. A change is announced as zc.<tid>.pbx.dialing.updated {tenant_id}, which makes the
-- provisioner resync (like pbx.trunk.*).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002 (tenants), 008
-- (zen_pbx_provisioner) and 014 (sip_trunks, did_numbers).

CREATE TABLE tenant_dialing (
  tenant_id            uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  -- Country calling code without '+', e.g. '971'. Numbers dialled or received in national form
  -- are completed with it.
  country_code         text NOT NULL CHECK (country_code ~ '^[1-9][0-9]{0,2}$'),
  national_prefix      text NOT NULL DEFAULT '0' CHECK (national_prefix ~ '^[0-9]{0,2}$'),
  international_prefix text NOT NULL DEFAULT '00' CHECK (international_prefix ~ '^[0-9]{1,4}$'),
  -- Short numbers always sent to a carrier as emergency calls, before any other rule.
  -- NULL = the country's defaults (971: 999, 998, 997, 112; anything else: 112, 911).
  emergency_numbers    text[] CHECK (emergency_numbers IS NULL OR (cardinality(emergency_numbers) BETWEEN 1 AND 10
                                     AND array_to_string(emergency_numbers, ',') ~ '^[0-9]{2,6}(,[0-9]{2,6})*$')),
  -- Trunk for emergency calls; NULL = the default outbound trunk, then any trunk that is up.
  emergency_trunk_id   uuid,
  -- Caller ID for emergency calls; NULL = the extension's DID, then the trunk's number.
  emergency_caller_id  text CHECK (emergency_caller_id ~ '^\+[1-9][0-9]{6,14}$'),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, emergency_trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE SET NULL (emergency_trunk_id)
);

-- Failover: after the primary trunk (prefix or default), trunks with a failover_order are tried,
-- lowest first. NULL = not a failover trunk.
ALTER TABLE sip_trunks ADD COLUMN failover_order integer CHECK (failover_order BETWEEN 1 AND 100);
-- Name shown to callees on outgoing calls (never the extension's own name or number).
ALTER TABLE sip_trunks ADD COLUMN caller_id_name text CHECK (length(caller_id_name) BETWEEN 1 AND 64);

-- The number an extension shows on outgoing calls ("extension" caller ID mode).
ALTER TABLE did_numbers ADD COLUMN use_as_caller_id boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX did_numbers_caller_id_key ON did_numbers (tenant_id, target_value)
  WHERE use_as_caller_id AND target_type = 'extension';

ALTER TABLE tenant_dialing ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_dialing FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_dialing FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_dialing TO zen_app;
CREATE POLICY pbx_provisioner_read ON tenant_dialing FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON tenant_dialing TO zen_pbx_provisioner;

-- Seed: the lab tenants dial in the UAE.
INSERT INTO tenant_dialing (tenant_id, country_code)
  SELECT id, '971' FROM tenants WHERE slug IN ('acme', 'globex')
  ON CONFLICT (tenant_id) DO NOTHING;
