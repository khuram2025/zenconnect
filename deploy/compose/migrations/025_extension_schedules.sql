-- 025: office hours per extension, and the status calls use outside them (user editor, Call handling).
-- Owner: web-admin writes (under RLS, as zen_app); the phone system reads it with the rest of
-- extension_settings. Rules in services/web-admin/docs/user-settings.md ("Office hours").
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 018 and 023.

-- none = always in hours; company = a shared business-hours schedule (ivr_schedules, holidays and
-- the override switch included); own = the weekly windows below.
ALTER TABLE extension_settings ADD COLUMN hours_mode text NOT NULL DEFAULT 'none'
  CHECK (hours_mode IN ('none', 'company', 'own'));
ALTER TABLE extension_settings ADD COLUMN schedule_id uuid;
ALTER TABLE extension_settings ADD CONSTRAINT extension_settings_schedule_fk
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES ivr_schedules (tenant_id, id) ON DELETE SET NULL (schedule_id);
-- [{days: [mon..sun], open: "HH:MM", close: "HH:MM"}], like ivr_schedules.weekly.
ALTER TABLE extension_settings ADD COLUMN own_hours jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(own_hours) = 'array');
-- IANA zone for own_hours (web-admin fills in the user's zone, else UTC, when hours_mode = own).
ALTER TABLE extension_settings ADD COLUMN own_timezone text CHECK (length(own_timezone) BETWEEN 1 AND 64);
-- Status calls follow outside office hours (when no manual or team-chat status beats it).
ALTER TABLE extension_settings ADD COLUMN after_hours_status text NOT NULL DEFAULT 'out_of_office'
  CHECK (after_hours_status IN ('away', 'dnd', 'out_of_office'));
-- Outside office hours only internal and emergency calls may be made.
ALTER TABLE extension_settings ADD COLUMN block_outbound_after_hours boolean NOT NULL DEFAULT false;

-- The phone system already reads ivr_schedules for the IVR runtime; nothing new to grant there.
