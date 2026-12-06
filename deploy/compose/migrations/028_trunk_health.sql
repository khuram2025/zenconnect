-- 028: trunk health and call quality (Lines rebuild). The phone system fills the new cdrs columns
-- (FreeSWITCH cdr_pg_csv, as zen_cdr) and writes trunk_events (pbx-control, as
-- zen_pbx_provisioner); the console reads both. Trunk checks are a NATS request
-- (zc.<tid>.pbx.cmd.trunk_check), and live channel use is the core-NATS event
-- zc.<tid>.pbx.trunk.usage every 10 s, so neither needs a table. All columns are NULL for calls
-- made before the phone side fills them.

ALTER TABLE cdrs
  -- Trunk the call used (no FK: CDRs outlive deleted trunks). NULL = internal or unknown.
  ADD COLUMN trunk_id   uuid,
  ADD COLUMN direction  text CHECK (direction IN ('inbound', 'outbound', 'internal')),
  -- Final SIP response from the carrier leg (200 when answered).
  ADD COLUMN sip_code   integer CHECK (sip_code BETWEEN 100 AND 699),
  -- Post-dial delay: INVITE sent to first 180/183, outbound calls only.
  ADD COLUMN pdd_ms     integer CHECK (pdd_ms >= 0),
  -- Audio quality of the carrier leg as received by us (FreeSWITCH rtp_audio_in_mos,
  -- jitter and packet loss), answered calls only.
  ADD COLUMN mos        numeric(3,2) CHECK (mos BETWEEN 1 AND 5),
  ADD COLUMN jitter_ms  numeric(8,2) CHECK (jitter_ms >= 0),
  ADD COLUMN loss_pct   numeric(5,2) CHECK (loss_pct BETWEEN 0 AND 100);
CREATE INDEX cdrs_trunk_start_idx ON cdrs (tenant_id, trunk_id, start_stamp) WHERE trunk_id IS NOT NULL;

-- What happened to a trunk, newest first on screen. Written by the phone side (state changes,
-- registration and auth failures, limits hit, OPTIONS timeouts) and by the console (setting
-- changes, checks run).
CREATE TABLE trunk_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  trunk_id   uuid NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  kind       text NOT NULL CHECK (kind IN ('up', 'down', 'registering', 'register_failed', 'auth_rejected', 'options_timeout',
                                           'limit_hit', 'cps_hit', 'call_failed', 'config_changed', 'check_run')),
  severity   text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'error')),
  detail     text CHECK (length(detail) <= 500),
  data       jsonb,
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX trunk_events_trunk_idx ON trunk_events (tenant_id, trunk_id, at DESC);

ALTER TABLE trunk_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE trunk_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON trunk_events FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON trunk_events TO zen_app;
CREATE POLICY pbx_provisioner_write ON trunk_events FOR INSERT TO zen_pbx_provisioner WITH CHECK (true);
CREATE POLICY pbx_provisioner_read ON trunk_events FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT, INSERT ON trunk_events TO zen_pbx_provisioner;
-- Old events are removed by the phone side's housekeeping (90 days).
CREATE POLICY pbx_provisioner_tidy ON trunk_events FOR DELETE TO zen_pbx_provisioner USING (at < now() - interval '90 days');
GRANT DELETE ON trunk_events TO zen_pbx_provisioner;
