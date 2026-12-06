-- 024: voicemail PIN and recorded greetings per extension (user editor, Voicemail tab).
-- Owners: web-admin writes (under RLS, as zen_app); the phone system (pbx-provisioner) reads the
-- PIN and the greeting audio to configure mod_voicemail and write the greeting files. A change is
-- announced as zc.<tid>.pbx.extension.updated {extension, domain, settings_version, greetings_version}.
-- The PIN is stored as digits because FreeSWITCH needs it; the web API never returns it.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 023.

ALTER TABLE extension_settings ADD COLUMN vm_pin text CHECK (vm_pin ~ '^[0-9]{4,10}$');
-- Bumped whenever a greeting is added, replaced or removed.
ALTER TABLE extension_settings ADD COLUMN greetings_version integer NOT NULL DEFAULT 0;

-- WAV, 16-bit PCM mono, 8 or 16 kHz (the console converts uploads), like ivr_prompts.
-- kind: 'default' plays in every status that has no greeting of its own; 'busy' plays when the
-- caller reached voicemail because the extension was busy.
CREATE TABLE voicemail_greetings (
  subscriber_id  bigint NOT NULL,
  tenant_id      uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('default', 'available', 'away', 'dnd', 'out_of_office', 'busy')),
  audio          bytea NOT NULL CHECK (octet_length(audio) BETWEEN 44 AND 5242880),
  sample_rate    integer NOT NULL CHECK (sample_rate IN (8000, 16000)),
  duration_ms    integer NOT NULL CHECK (duration_ms >= 0),
  sha256         text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  updated_by     uuid,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subscriber_id, kind),
  FOREIGN KEY (subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX voicemail_greetings_tenant_idx ON voicemail_greetings (tenant_id);

ALTER TABLE voicemail_greetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE voicemail_greetings FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voicemail_greetings FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON voicemail_greetings TO zen_app;

CREATE POLICY pbx_provisioner_read ON voicemail_greetings FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON voicemail_greetings TO zen_pbx_provisioner;
-- Voicemail and missed-call e-mails go to the extension's user.
GRANT SELECT (email) ON web_users TO zen_pbx_provisioner;
