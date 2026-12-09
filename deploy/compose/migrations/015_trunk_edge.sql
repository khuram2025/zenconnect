-- 015 (owner: telephony / pbx-provisioner, Kamailio): carrier addresses the SIP edge trusts (ADR 0014).
-- The provisioner rewrites this table from sip_trunks (inbound_cidrs of ip-mode trunks, the resolved
-- host of every trunk) and asks Kamailio to reload it. Kamailio's permissions module reads it as its
-- address table: a match skips the extension auth challenge and the request goes to FreeSWITCH marked
-- with X-Zen-Trunk = tag. tag is the trunk id, or "disabled:<id>" (Kamailio refuses those with 403).
-- No tenant data beyond the trunk id; not readable by zen_app.

CREATE TABLE kamailio_trunk_address (
  id       serial PRIMARY KEY,
  grp      integer NOT NULL DEFAULT 1,
  ip_addr  varchar(50) NOT NULL,
  mask     integer NOT NULL DEFAULT 32 CHECK (mask BETWEEN 0 AND 128),
  port     smallint NOT NULL DEFAULT 0,
  tag      varchar(64)
);

GRANT SELECT ON kamailio_trunk_address TO zen_kamailio;
GRANT SELECT, INSERT, UPDATE, DELETE ON kamailio_trunk_address TO zen_pbx_provisioner;
GRANT USAGE ON SEQUENCE kamailio_trunk_address_id_seq TO zen_pbx_provisioner;

-- Kamailio modules check their table versions in a "version" table (permissions address table: 6).
CREATE TABLE IF NOT EXISTS version (
  table_name    varchar(32) NOT NULL,
  table_version integer NOT NULL DEFAULT 0,
  CONSTRAINT version_t_name_idx UNIQUE (table_name)
);
INSERT INTO version (table_name, table_version) VALUES ('kamailio_trunk_address', 6)
  ON CONFLICT (table_name) DO UPDATE SET table_version = EXCLUDED.table_version;
GRANT SELECT ON version TO zen_kamailio;
