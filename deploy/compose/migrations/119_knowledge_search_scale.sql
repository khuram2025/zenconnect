-- 119: knowledge search that stays fast with a large knowledge base (P2-08 follow-up, ADR 0028 s7).
--
-- Measured with 20,000 synthetic sections (1,000 articles) and 1,536-dimension embeddings, each of
-- the three searches took 2 to 11 seconds:
--   * full text and trigram: kb_chunks has GIN indexes on tsv and match_text, but under FORCE RLS
--     the planner cannot use them: @@ and %> are not leakproof, so they may only run after the
--     tenant check, row by row. kb_fts_ids and kb_trgm_ids below run the match as zen_definer, whose
--     read policy is "true" (no barrier), so the indexes are used; the company is checked inside
--     the function with app_current_tenant(), never taken as an argument.
--   * embeddings: a dot product over every section's vector in SQL. embedding_bits keeps one bit per
--     dimension (the sign); the search fetches the 1,000 sections nearest by Hamming distance (bit_count
--     of XOR, native and cheap) and computes the exact cosine for those in the service.
-- Results for knowledge bases up to the shortlist size are unchanged (every section is rescored).
-- Measured again after this change: 0.15-0.48 s for the same searches (make test-kb-scale).

-- New sections go into the trigram index at once. With GIN's default fast update they wait in a pending
-- list until vacuum, and every spelling search rechecks all of them: 3,000 new sections made one search
-- take 12 s instead of 75 ms. Adding a section is a little slower; indexing runs in the background.
ALTER INDEX kb_chunks_trgm_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('kb_chunks_trgm_idx'::regclass);

-- one bit per dimension: 1 when the value is above zero. NULL for sections without an embedding.
CREATE FUNCTION kb_embedding_bits(e real[]) RETURNS bit varying
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT array_to_string(ARRAY(SELECT CASE WHEN x > 0 THEN '1' ELSE '0' END FROM unnest(e) x), '')::bit varying $$;

ALTER TABLE kb_chunks ADD COLUMN embedding_bits bit varying
  GENERATED ALWAYS AS (kb_embedding_bits(embedding)) STORED;

-- zen_definer reads the columns the two match functions need, for every company (each function
-- limits itself to the caller's company).
CREATE POLICY definer_read ON kb_chunks FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, tsv, match_text) ON kb_chunks TO zen_definer;

-- sections of the caller's company whose text matches the query (full text, GIN index on tsv)
CREATE FUNCTION kb_fts_ids(p_query tsquery)
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT c.id FROM public.kb_chunks c
   WHERE c.tenant_id = public.app_current_tenant() AND c.tsv @@ p_query
$$;
ALTER FUNCTION kb_fts_ids(tsquery) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION kb_fts_ids(tsquery) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb_fts_ids(tsquery) TO zen_app;

-- sections of the caller's company that hold a word similar to one of p_words (trigram word
-- similarity over the GIN index on match_text; threshold pg_trgm.word_similarity_threshold, which
-- the caller sets for its transaction), with the sum of the similarities of the words that matched.
-- At most 8 words, and at most p_per_word sections for each (the first found): a word like "account"
-- is similar to most of a large knowledge base, and each similarity over a section costs about a
-- quarter of a millisecond. Full text still finds every exact match.
CREATE FUNCTION kb_trgm_ids(p_words text[], p_per_word integer)
RETURNS TABLE (id uuid, similarity real)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT m.id, sum(m.sim)::real
    FROM unnest(p_words[1:8]) w,
         LATERAL (SELECT c.id, public.word_similarity(w, c.match_text) AS sim FROM public.kb_chunks c
                   WHERE c.tenant_id = public.app_current_tenant() AND c.match_text OPERATOR(public.%>) w
                   LIMIT least(greatest(p_per_word, 1), 5000)) m
   GROUP BY m.id
$$;
ALTER FUNCTION kb_trgm_ids(text[], integer) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION kb_trgm_ids(text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb_trgm_ids(text[], integer) TO zen_app;
