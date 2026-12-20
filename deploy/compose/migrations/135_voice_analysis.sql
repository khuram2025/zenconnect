SET LOCAL lock_timeout='4s';
ALTER TABLE insight_conversations ADD COLUMN IF NOT EXISTS voice_requested_at timestamptz, ADD COLUMN IF NOT EXISTS voice_requested_by uuid, ADD COLUMN IF NOT EXISTS voice_replace boolean NOT NULL DEFAULT false;
ALTER TABLE insight_segments ADD COLUMN IF NOT EXISTS voice_side text CHECK(voice_side IN ('caller','recipient'));
