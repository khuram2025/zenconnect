-- 023: richer user profiles and per-extension call handling (the user editor in web-admin).
-- Owners: web-admin writes both (under RLS, as zen_app). The phone system (pbx-provisioner) reads
-- extension_settings and the users' mobile numbers to build each extension's dial plan; a change is
-- announced as zc.<tid>.pbx.extension.updated {extension, domain, settings_version}.
-- Call settings belong to the extension, not the person, so a phone with no user (reception, a
-- meeting room) still gets forwarding and voicemail. Profile fields belong to the person.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 003 and 008.

ALTER TABLE web_users ADD COLUMN first_name text CHECK (length(first_name) BETWEEN 1 AND 60);
ALTER TABLE web_users ADD COLUMN last_name  text CHECK (length(last_name) BETWEEN 1 AND 60);
-- E.164, for "forward to my mobile" and the directory.
ALTER TABLE web_users ADD COLUMN mobile     text CHECK (mobile ~ '^\+[1-9][0-9]{6,14}$');
-- BCP 47 tag of the person's language (prompts, e-mails); NULL = the company's.
ALTER TABLE web_users ADD COLUMN language   text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$');
-- IANA zone, e.g. 'Asia/Riyadh'; NULL = the company's.
ALTER TABLE web_users ADD COLUMN time_zone  text CHECK (time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$' AND length(time_zone) <= 64);

-- One row per extension. A missing row means every default below.
CREATE TABLE extension_settings (
  subscriber_id            bigint PRIMARY KEY,
  tenant_id                uuid NOT NULL,
  -- Seconds an extension rings before the "no answer" rule applies.
  ring_seconds             integer NOT NULL DEFAULT 30 CHECK (ring_seconds BETWEEN 5 AND 120),
  -- Off = a second call while on a call follows the "busy" rule.
  call_waiting             boolean NOT NULL DEFAULT true,
  -- Status set on the extension itself. 'auto' = follow the user's team-chat status (DND there
  -- is DND for calls), else available. status_until: back to 'auto' after this time.
  manual_status            text NOT NULL DEFAULT 'auto'
                           CHECK (manual_status IN ('auto', 'available', 'away', 'dnd', 'out_of_office')),
  status_until             timestamptz,
  -- Rules per status, validated by web-admin (shape in services/web-admin/docs/user-settings.md):
  -- {"available": {"ring": true, "no_answer": Dest, "busy": Dest, "offline": Dest}, "away": {...},
  --  "dnd": {...}, "out_of_office": {...}}, each status may also carry "log_out_queues" and
  --  "ring_groups" (accept ring-group calls) booleans; Dest = {"type": "voicemail|extension|mobile|external|
  --  queue|ivr|busy", "value"?: text, "internal"?: Dest}. A missing status or case = voicemail.
  forwarding               jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(forwarding) = 'object'),
  voicemail_enabled        boolean NOT NULL DEFAULT true,
  -- E-mail on a new message: off, notify only, with the recording, or with it and delete from the box.
  voicemail_email          text NOT NULL DEFAULT 'off'
                           CHECK (voicemail_email IN ('off', 'notify', 'attach', 'attach_delete')),
  voicemail_play_caller_id boolean NOT NULL DEFAULT true,
  -- May sign in to the web, desktop, Chrome and mobile apps with this extension.
  apps_allowed             boolean NOT NULL DEFAULT true,
  -- Off = only internal, emergency and the company's own numbers may be dialled.
  external_calls           boolean NOT NULL DEFAULT true,
  -- E-mail the user about each missed call.
  missed_call_email        boolean NOT NULL DEFAULT false,
  -- Left out of the company directory and team lists (still reachable by number).
  hidden                   boolean NOT NULL DEFAULT false,
  -- Bumped on every change; carried in pbx.extension.updated.
  version                  integer NOT NULL DEFAULT 1,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX extension_settings_tenant_idx ON extension_settings (tenant_id);

ALTER TABLE extension_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE extension_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON extension_settings
  FOR ALL
  USING      (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON extension_settings TO zen_app;

-- The dial plan renderer reads every tenant's settings, and only the columns of web_users it
-- needs for "forward to my mobile" (never password hashes or e-mail).
CREATE POLICY pbx_provisioner_read ON extension_settings FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON extension_settings TO zen_pbx_provisioner;
CREATE POLICY pbx_provisioner_read ON web_users FOR SELECT TO zen_pbx_provisioner USING (tenant_id IS NOT NULL);
GRANT SELECT (id, tenant_id, sip_subscriber_id, mobile) ON web_users TO zen_pbx_provisioner;
