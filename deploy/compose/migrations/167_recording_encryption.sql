-- 167: encryption of stored recordings (docs/adr/0167-encryption-at-rest.md).
--
-- The recordings service rewrites a finished file in place, under the same path, as an encrypted file (AES-256-GCM
-- in 64 KB parts, one data key per file, wrapped by a key from RECORDING_KEYS that is never in the database).
-- size_bytes and sha256 stay those of the audio itself, so the integrity check means the same before and after.
-- Everything here is additive: an older recordings service or console keeps working on this schema.

ALTER TABLE rec_recordings
  -- which key wraps the file's data key; NULL = the file is stored as plain audio
  ADD COLUMN enc_key_id        text CHECK (enc_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  ADD COLUMN encrypted_at      timestamptz,
  -- last failed attempt to encrypt or decrypt the file, so it is not tried again at once
  ADD COLUMN enc_error         text CHECK (length(enc_error) <= 300),
  ADD COLUMN enc_tried_at      timestamptz,
  -- when the first sample of the file was recorded (the screen recording is lined up with it, 169)
  ADD COLUMN audio_started_at  timestamptz;

-- The service looks for files not yet in the wanted form, newest first.
CREATE INDEX rec_recordings_enc_idx ON rec_recordings (tenant_id, ready_at DESC) WHERE status = 'ready' AND enc_key_id IS NULL;
CREATE INDEX rec_recordings_enc_key_idx ON rec_recordings (tenant_id, enc_key_id) WHERE status = 'ready' AND enc_key_id IS NOT NULL;

ALTER TABLE rec_events DROP CONSTRAINT rec_events_action_check;
ALTER TABLE rec_events ADD CONSTRAINT rec_events_action_check CHECK (action IN (
  'started', 'paused', 'resumed', 'stopped', 'ready', 'missing', 'hold_set', 'hold_cleared', 'deleted', 'start_failed',
  'encrypted', 'decrypted', 'rekeyed', 'encrypt_failed',
  'payment_pause', 'payment_resume',
  'screen_started', 'screen_played', 'screen_discarded', 'screen_deleted'));
