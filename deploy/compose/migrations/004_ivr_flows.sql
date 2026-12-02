-- 004: IVR studio flows and their immutable versions.
-- Owner: services/ivr-studio. Applied by deploy/compose/migrate.sh inside a transaction.
-- (003 is left for the web-admin migration that is in flight.)

CREATE TABLE ivr_flows (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description        text CHECK (length(description) <= 2000),
  latest_version     integer NOT NULL DEFAULT 0 CHECK (latest_version >= 0),
  published_version  integer,
  published_at       timestamptz,
  published_by       text,
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id),
  CHECK (published_version IS NULL OR published_version BETWEEN 1 AND latest_version)
);

-- Versions are append-only: zen_app may insert and read them, never change or delete them.
CREATE TABLE ivr_flow_versions (
  tenant_id       uuid NOT NULL,
  flow_id         uuid NOT NULL,
  version         integer NOT NULL CHECK (version > 0),
  definition      jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  validation_ok   boolean NOT NULL,
  errors          integer NOT NULL DEFAULT 0,
  warnings        integer NOT NULL DEFAULT 0,
  change_summary  text,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (flow_id, version),
  -- Composite key pins every version to its flow's tenant.
  FOREIGN KEY (tenant_id, flow_id) REFERENCES ivr_flows (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ivr_flow_versions_tenant_idx ON ivr_flow_versions (tenant_id);

-- The published version must exist (deferred: a flow and its versions are deleted together).
ALTER TABLE ivr_flows ADD CONSTRAINT ivr_flows_published_fk
  FOREIGN KEY (id, published_version) REFERENCES ivr_flow_versions (flow_id, version)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ivr_flows         ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_flows         FORCE  ROW LEVEL SECURITY;
ALTER TABLE ivr_flow_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_flow_versions FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON ivr_flows
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON ivr_flow_versions
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON ivr_flows TO zen_app;
GRANT SELECT, INSERT ON ivr_flow_versions TO zen_app;
