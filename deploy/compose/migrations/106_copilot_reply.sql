-- 106: copilot reply (build plan P2-09).
--
-- A suggested reply is written in the customer's language; when that is not English the copilot adds an
-- English line beneath it for the agent (english). Rephrase makes a new suggestion that points at the one it
-- rewrote (rephrase_of). Use reply records who used which suggestion and when (used_at, used_by), next to the
-- existing useful / not useful feedback, so a pilot review can count how many suggestions agents used.
-- No new table: rows stay under insight_suggestions' FORCE RLS and are erased with their conversation.

ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS language text
  CHECK (language IS NULL OR language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$');
ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS english text
  CHECK (english IS NULL OR (length(english) <= 2000 AND english !~ '[0-9]{13,}'));
ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS rephrase_of uuid;
ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS used_at timestamptz;
ALTER TABLE insight_suggestions ADD COLUMN IF NOT EXISTS used_by text CHECK (used_by IS NULL OR length(used_by) <= 200);

COMMENT ON COLUMN insight_suggestions.english IS
  'kind = reply in another language: the same reply in English for the agent (P2-09). NULL for English replies.';
COMMENT ON COLUMN insight_suggestions.rephrase_of IS 'The suggestion this one rewrites (Rephrase, P2-09).';
COMMENT ON COLUMN insight_suggestions.used_at IS 'When the agent pressed Use reply (P2-09).';
