-- 156: voicemail to text (improvement plan phase 3; ADR 0010 section 12).
-- A company turns it on in Dial codes > Voicemail. conv-intel writes one row per message with the speech provider
-- of the AI settings; the row lives as long as the message (pbx-control deletes both, and once a day rows whose
-- message went another way, for example from the phone menu).
ALTER TABLE pbx_voicemail_policy ADD COLUMN transcribe boolean NOT NULL DEFAULT false;

CREATE TABLE voicemail_transcripts (
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  message_id uuid NOT NULL,          -- mod_voicemail's message id
  extension  text NOT NULL CHECK (extension ~ '^[0-9]{3,6}$'),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'no_speech', 'failed')),
  text       text CHECK (length(text) <= 20000),   -- card numbers already masked
  language   text CHECK (length(language) <= 16),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, message_id),
  CHECK ((status = 'done') = (text IS NOT NULL))
);
CREATE INDEX voicemail_transcripts_box ON voicemail_transcripts (tenant_id, extension);
ALTER TABLE voicemail_transcripts ENABLE ROW LEVEL SECURITY;
ALTER TABLE voicemail_transcripts FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voicemail_transcripts FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- pbx-control deletes with the message; it never reads the text
CREATE POLICY pbx_provisioner_forget ON voicemail_transcripts FOR ALL TO zen_pbx_provisioner USING (true) WITH CHECK (false);
GRANT SELECT, INSERT, UPDATE, DELETE ON voicemail_transcripts TO zen_app;
GRANT SELECT (tenant_id, message_id, extension, created_at), DELETE ON voicemail_transcripts TO zen_pbx_provisioner;
