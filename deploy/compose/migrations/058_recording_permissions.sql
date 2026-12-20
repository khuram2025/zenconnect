-- User restrictions are an upper bound on role permissions. Existing accounts
-- retain their role policy until the administrator imports explicit limits.
ALTER TABLE web_users
  ADD COLUMN recording_playback_allowed boolean NOT NULL DEFAULT true,
  ADD COLUMN recording_delete_allowed boolean NOT NULL DEFAULT true,
  ADD COLUMN recording_controls_allowed boolean NOT NULL DEFAULT true;
