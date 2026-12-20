-- 107: live translation of transcript segments (build plan P2-10).
--
-- While a call is live each finished segment that is not in the reader's language is translated through the AI
-- gateway (route translate): the customer's words into the agent's language (company setting translate_to,
-- default English) and the agent's words into the customer's language. The translation sits on the segment row,
-- so it stays under insight_segments' FORCE RLS, follows the same card-number rule, and is erased with the
-- conversation. translation_ms is how long after the segment arrived the translation was ready.

ALTER TABLE insight_segments ADD COLUMN IF NOT EXISTS translation text
  CHECK (translation IS NULL OR (length(translation) <= 8000 AND translation !~ '[0-9]{13,19}'));
ALTER TABLE insight_segments ADD COLUMN IF NOT EXISTS translation_lang text
  CHECK (translation_lang IS NULL OR translation_lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$');
ALTER TABLE insight_segments ADD COLUMN IF NOT EXISTS translation_ms integer
  CHECK (translation_ms IS NULL OR translation_ms >= 0);

COMMENT ON COLUMN insight_segments.translation IS
  'The segment in translation_lang, written by the live translation (P2-10); NULL when not translated.';
COMMENT ON COLUMN insight_segments.translation_ms IS 'Milliseconds from the segment arriving to its translation (P2-10).';
