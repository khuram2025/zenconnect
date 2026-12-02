-- 002: SIP tenants, subscribers (HA1 only) and CDRs, all under row-level security.
-- Applied by deploy/compose/migrate.sh inside a transaction.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_kamailio') THEN
    -- SIP edge: reads subscriber HA1s to authenticate. Not superuser, no BYPASSRLS.
    CREATE ROLE zen_kamailio LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_cdr') THEN
    -- PBX CDR writer: INSERT into cdrs only.
    CREATE ROLE zen_cdr LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO zen_kamailio, zen_cdr', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO zen_kamailio, zen_cdr;

-- Each tenant owns one SIP domain.
ALTER TABLE tenants ADD COLUMN sip_domain text UNIQUE
  CHECK (sip_domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$');
ALTER TABLE tenants ADD CONSTRAINT tenants_id_sip_domain_key UNIQUE (id, sip_domain);

-- SIP subscribers. Plain passwords are never stored: ha1 = MD5(user:domain:password),
-- ha1b = MD5(user@domain:domain:password). The (tenant_id, domain) FK pins each
-- subscriber to its own tenant's domain.
CREATE TABLE sip_subscribers (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  username      text NOT NULL CHECK (username ~ '^[0-9]{3,6}$'),
  domain        text NOT NULL,
  ha1           char(32) NOT NULL,
  ha1b          char(32) NOT NULL,
  display_name  text,
  record_calls  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (username, domain),
  FOREIGN KEY (tenant_id, domain) REFERENCES tenants (id, sip_domain) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX sip_subscribers_tenant_idx ON sip_subscribers (tenant_id);

ALTER TABLE sip_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sip_subscribers FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sip_subscribers
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
-- The edge must authenticate users of every tenant, read-only.
CREATE POLICY edge_auth_read ON sip_subscribers
  FOR SELECT TO zen_kamailio
  USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON sip_subscribers TO zen_app;
GRANT SELECT ON sip_subscribers TO zen_kamailio;

-- Call detail records, written by FreeSWITCH (mod_cdr_pg_csv) for every A-leg.
CREATE TABLE cdrs (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_uuid           uuid NOT NULL,
  sip_call_id         text,
  caller_id_number    text,
  destination_number  text,
  context             text,
  start_stamp         timestamptz NOT NULL,
  answer_stamp        timestamptz,
  end_stamp           timestamptz NOT NULL,
  duration            integer NOT NULL,
  billsec             integer NOT NULL,
  hangup_cause        text,
  route_tag           text,
  recording_path      text,
  read_codec          text,
  write_codec         text,
  inserted_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cdrs_tenant_start_idx ON cdrs (tenant_id, start_stamp);
CREATE INDEX cdrs_sip_call_id_idx ON cdrs (sip_call_id);

ALTER TABLE cdrs ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdrs FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON cdrs
  FOR SELECT
  USING (tenant_id = app_current_tenant());
CREATE POLICY pbx_write ON cdrs
  FOR INSERT TO zen_cdr
  WITH CHECK (true);

GRANT SELECT ON cdrs TO zen_app;
GRANT INSERT ON cdrs TO zen_cdr;
