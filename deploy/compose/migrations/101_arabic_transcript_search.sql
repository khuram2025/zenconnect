-- 101: Arabic-aware transcript search (build plan P5-10).
-- Transcript search used PostgreSQL's 'simple' text search, so an Arabic word only matched the exact spelling:
-- "الفاتورة" did not find "بالفاتوره", and hamza forms, diacritics or tatweel split the same word. The search now
-- uses the knowledge base's normalisation and configuration (086: kb_normalize, kb_text with the Arabic and
-- English stemmers), so transcripts, the knowledge base and conv-intel's phrase rules (kbtext.Normalize) agree.
-- The 'simple' index (021) is replaced; nothing else used it.

CREATE INDEX insight_segments_kb_fts_idx ON insight_segments
  USING gin (to_tsvector('kb_text'::regconfig, kb_normalize(text)));
DROP INDEX IF EXISTS insight_segments_fts_idx;
