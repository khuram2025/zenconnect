-- 057: voicemail policy per company (3CX migration): operator transfer, mailbox limit, retention.
--   * operator_transfer: callers leaving a message press 9 during the greeting, and mailbox owners in the
--     voicemail menu (6666 / *98) press *9, to reach the company operator (048 operator_extension). Off, or no
--     operator set: nothing happens on those keys.
--   * mailbox_limit_mb (default 5120 = 5 GB): FreeSWITCH's per-mailbox quota (directory vm-disk-quota, in
--     seconds of audio, at 16 000 bytes a second = 8 kHz 16-bit WAV). A full mailbox takes no new messages.
--   * retention_days (default 30): messages older than this are due for deletion. Nothing is deleted until
--     an admin turns purge_enabled on (who and when are kept). Until then pbx-control only reports what
--     would go (pbx_voicemail_retention_runs, mode 'report').
--   * minimum message length: 2 seconds, set for the whole appliance in the FreeSWITCH voicemail profile
--     (min-record-len); FreeSWITCH has no per-company value for it.
-- A company without a row keeps today's behaviour: no quota, no operator key, nothing deleted.
-- Contract: services/pbx-provisioner/docs/feature-codes.md. Depends on 002, 048.

CREATE TABLE pbx_voicemail_policy (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  operator_transfer boolean NOT NULL DEFAULT true,
  mailbox_limit_mb  integer NOT NULL DEFAULT 5120 CHECK (mailbox_limit_mb BETWEEN 10 AND 102400),
  retention_days    integer NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
  purge_enabled     boolean NOT NULL DEFAULT false,
  purge_enabled_at  timestamptz,
  purge_enabled_by  uuid,
  version           integer NOT NULL DEFAULT 1,
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- deletion is only ever on with a named person who turned it on
  CHECK (NOT purge_enabled OR (purge_enabled_at IS NOT NULL AND purge_enabled_by IS NOT NULL))
);
ALTER TABLE pbx_voicemail_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_voicemail_policy FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_voicemail_policy FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY pbx_provisioner_read ON pbx_voicemail_policy FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON pbx_voicemail_policy TO zen_app;
GRANT SELECT ON pbx_voicemail_policy TO zen_pbx_provisioner;

-- Turning purge on stamps the time (the writer names itself in purge_enabled_by); turning it off clears
-- both. version counts every change.
CREATE FUNCTION pbx_voicemail_policy_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purge_enabled THEN
    IF TG_OP = 'INSERT' OR NOT OLD.purge_enabled THEN
      IF NEW.purge_enabled_by IS NULL THEN
        RAISE EXCEPTION 'turning voicemail deletion on needs the person who does it'
          USING ERRCODE = '23514', CONSTRAINT = 'pbx_voicemail_purge_activation';
      END IF;
      NEW.purge_enabled_at := now();
    ELSE
      NEW.purge_enabled_at := OLD.purge_enabled_at;
      NEW.purge_enabled_by := OLD.purge_enabled_by;
    END IF;
  ELSE
    NEW.purge_enabled_at := NULL;
    NEW.purge_enabled_by := NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.version := OLD.version + 1;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER pbx_voicemail_policy_guard BEFORE INSERT OR UPDATE ON pbx_voicemail_policy
  FOR EACH ROW EXECUTE FUNCTION pbx_voicemail_policy_guard();

-- One row per retention pass of pbx-control over a company's mailboxes.
CREATE TABLE pbx_voicemail_retention_runs (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  -- report: nothing deleted (purge off); purge: messages past retention deleted
  mode           text NOT NULL CHECK (mode IN ('report', 'purge')),
  retention_days integer NOT NULL,
  mailboxes      integer NOT NULL DEFAULT 0,
  messages       integer NOT NULL DEFAULT 0,
  messages_due   integer NOT NULL DEFAULT 0,
  seconds_due    bigint  NOT NULL DEFAULT 0,
  deleted        integer NOT NULL DEFAULT 0,
  errors         integer NOT NULL DEFAULT 0,
  CHECK (mode = 'purge' OR deleted = 0)
);
CREATE INDEX pbx_voicemail_retention_runs_tenant_idx ON pbx_voicemail_retention_runs (tenant_id, started_at DESC);
ALTER TABLE pbx_voicemail_retention_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_voicemail_retention_runs FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_voicemail_retention_runs FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY pbx_provisioner_all ON pbx_voicemail_retention_runs FOR ALL TO zen_pbx_provisioner USING (true) WITH CHECK (true);
GRANT SELECT ON pbx_voicemail_retention_runs TO zen_app;
GRANT SELECT, INSERT, UPDATE ON pbx_voicemail_retention_runs TO zen_pbx_provisioner;
GRANT USAGE ON SEQUENCE pbx_voicemail_retention_runs_id_seq TO zen_pbx_provisioner;
