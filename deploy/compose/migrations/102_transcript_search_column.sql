-- 102: transcript search reads a stored tsvector (build plan P5-10, follows 101).
-- Under FORCE RLS the planner cannot use a full-text index for zen_app: the @@ operator (ts_match_vq) is not
-- leakproof, so it is applied after the tenant filter (checked on ZCC with EXPLAIN as zen_app: the 101 GIN index
-- was never chosen, also with seqscan off). The search therefore scans the tenant's segments through
-- insight_segments_tenant_idx, and what makes that cheap is not computing kb_normalize + to_tsvector per row
-- on every query: the vector is stored when the line is written. The 101 index is dropped (unused, disk).

ALTER TABLE insight_segments
  ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('kb_text'::regconfig, kb_normalize(text))) STORED;
DROP INDEX IF EXISTS insight_segments_kb_fts_idx;
