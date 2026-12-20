// The CDR may predate the recording index. Keep legacy paths usable, but
// suppress playback when the index marks that specific file unavailable.
// The outer query must alias its tenant-scoped CDR as c.
export const recordedSql = `(nullif(c.recording_path, '') IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM rec_recordings rec
   WHERE rec.tenant_id = c.tenant_id AND rec.call_id = c.call_uuid::text
     AND rec.status IN ('missing', 'deleted')
     AND (c.recording_path = rec.path OR right(c.recording_path, length(rec.path) + 1) = '/' || rec.path)
))`;
