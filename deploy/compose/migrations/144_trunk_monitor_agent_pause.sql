-- Automatic connectivity checks are separate from admin-initiated SIP diagnostics.
CREATE TABLE trunk_samples (
  tenant_id uuid NOT NULL,
  trunk_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL CHECK (state IN ('up','down','degraded','unknown')),
  detail text NOT NULL CHECK (length(detail)<=200),
  interface text,
  link boolean,
  code smallint CHECK (code BETWEEN 200 AND 699),
  rtt_ms integer CHECK (rtt_ms>=0),
  registration text,
  PRIMARY KEY (tenant_id,trunk_id,at),
  FOREIGN KEY (tenant_id,trunk_id) REFERENCES sip_trunks (tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX trunk_samples_age ON trunk_samples(at);
ALTER TABLE trunk_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE trunk_samples FORCE ROW LEVEL SECURITY;
CREATE POLICY sample_tenant ON trunk_samples FOR SELECT TO zen_app USING (tenant_id = app_current_tenant());
CREATE POLICY sample_writer ON trunk_samples FOR INSERT TO zen_pbx_provisioner WITH CHECK (true);
CREATE POLICY sample_read ON trunk_samples FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY sample_clean ON trunk_samples FOR DELETE TO zen_pbx_provisioner USING (at < now() - interval '7 days');
GRANT SELECT ON trunk_samples TO zen_app;
GRANT SELECT, INSERT, DELETE ON trunk_samples TO zen_pbx_provisioner;

-- A paused agent has no active publication. Its last live version survives draft edits.
ALTER TABLE ai_agents ADD COLUMN paused_version integer CHECK (paused_version>0),
  ADD CONSTRAINT ai_paused_not_live CHECK (paused_version IS NULL OR published_version IS NULL);
