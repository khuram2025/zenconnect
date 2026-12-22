-- 158: the language the phone system itself speaks in a company: voicemail phrases and the short messages before a
-- call ends ("the person you called is not available"). Contract: services/pbx-provisioner/README.md.
-- Finer choices exist already: a caller's choice in an IVR, departments.language (033) for a department's callers,
-- web_users.language (023) for a person's own mailbox. A company without a row hears English, as before.
CREATE TABLE pbx_spoken_language (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  language   text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ar')),   -- the languages with recordings
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pbx_spoken_language ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_spoken_language FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_spoken_language FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY pbx_provisioner_read ON pbx_spoken_language FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON pbx_spoken_language TO zen_app;
GRANT SELECT ON pbx_spoken_language TO zen_pbx_provisioner;
GRANT SELECT (language, time_zone) ON web_users TO zen_pbx_provisioner;
SELECT cfg_track_table('pbx_spoken_language', 'Phone system', 'Spoken language');
