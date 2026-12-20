-- 086: knowledge base (build plan P2-08): documents (PDF, Word, web pages, text) split into sections,
-- hybrid search (full text + trigram + embeddings), knowledge sets per AI agent, publish before use.
-- Owner: services/conv-intel (internal/knowledge, internal/store/knowledge.go). ADR 0028.
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * kb_collections are "knowledge sets". A set is used by every AI agent (all_agents) or only by the
--     AI agents listed in kb_collection_agents, and by the agent copilot when copilot is true.
--   * kb_documents hold what was uploaded or fetched (extracted text, not the file) and two states:
--     status (draft | published | archived: only published documents are ever searched) and
--     index_status (pending | indexing | ready | failed: conv-intel's indexer splits and embeds).
--   * kb_chunks are the searchable sections. tsv and match_text are generated from the same Arabic /
--     English normalisation (kb_normalize), so the index and the query always agree.
--   * Embeddings are real[] with the model name beside them; search compares only vectors of the
--     current model. Plain arrays (no pgvector) keep the stock postgres image; a vector index can come
--     with the real multilingual model (an open owner decision).
--   * Every table: tenant_id, ENABLE + FORCE RLS on app_current_tenant(); zen_app gets DML only.
--     The indexer finds due documents across companies through kb_due_index() (SECURITY DEFINER, owned
--     by zen_definer, ids only). Nothing is granted to zen_report_reader.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- English words go to the English stemmer, Arabic words to the Arabic (Snowball) stemmer.
CREATE TEXT SEARCH CONFIGURATION kb_text (COPY = english);
ALTER TEXT SEARCH CONFIGURATION kb_text ALTER MAPPING FOR word, hword, hword_part WITH arabic_stem;

-- One spelling for the common Arabic letter variants (hamza on alef, alef maqsura, Persian ya/kaf,
-- a word-final ha typed for ta marbuta), no diacritics or tatweel, Western digits, and the conjunction/preposition before
-- the article (وال بال فال كال وبال لل -> ال) so the stemmer removes it. Lower case for Latin.
-- services/conv-intel/internal/knowledge/normalize.go does the same for embeddings and queries.
CREATE FUNCTION kb_normalize(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$
  SELECT regexp_replace(regexp_replace(regexp_replace(
           regexp_replace(
             translate(lower(t), 'أإآٱىؤئیک٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', 'اااايوييك01234567890123456789'),
             '[\u064B-\u065F\u0670\u0640]', '', 'g'),
           'ه([^\u0621-\u064A]|$)', 'ة\1', 'g'),
           '(^|[^\u0621-\u064A])[وف]?[بكل]?ال', '\1ال', 'g'),
         '(^|[^\u0621-\u064A])[وف]?لل([\u0621-\u064A]{2})', '\1ال\2', 'g')
$$;

CREATE TABLE kb_collections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  description  text NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  all_agents   boolean NOT NULL DEFAULT true,
  copilot      boolean NOT NULL DEFAULT true,
  is_default   boolean NOT NULL DEFAULT false,
  created_by   text CHECK (length(created_by) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX kb_collections_name_idx ON kb_collections (tenant_id, lower(btrim(name)));
CREATE UNIQUE INDEX kb_collections_default_idx ON kb_collections (tenant_id) WHERE is_default;

-- AI agents (registry ids, migration 071) that may use a set that is not for all agents.
CREATE TABLE kb_collection_agents (
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  collection_id  uuid NOT NULL,
  agent_id       text NOT NULL CHECK (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  PRIMARY KEY (tenant_id, collection_id, agent_id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES kb_collections (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_collection_agents_agent_idx ON kb_collection_agents (tenant_id, agent_id);

CREATE TABLE kb_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  collection_id   uuid NOT NULL,
  title           text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  -- upload: a file (pdf, docx, html, txt, md); web: fetched from source_url; text: typed in the console;
  -- article: an insight_knowledge_articles row (kept in step by trigger, migration 087)
  source_kind     text NOT NULL CHECK (source_kind IN ('upload', 'web', 'text', 'article')),
  format          text NOT NULL CHECK (format IN ('pdf', 'docx', 'html', 'text', 'markdown')),
  file_name       text CHECK (length(file_name) <= 255),
  source_url      text CHECK (length(source_url) <= 2000),
  size_bytes      bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256          text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  lang            text NOT NULL DEFAULT 'en' CHECK (lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$' OR lang = 'mul'),
  tags            text[] NOT NULL DEFAULT '{}',
  -- what was extracted: blocks the indexer splits into sections ([{"k":"h1|h2|h3|p","t":"...","page":1}])
  content         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(content) = 'array'),
  content_chars   integer NOT NULL DEFAULT 0 CHECK (content_chars BETWEEN 0 AND 2000000),
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  index_status    text NOT NULL DEFAULT 'pending' CHECK (index_status IN ('pending', 'indexing', 'ready', 'failed')),
  index_error     text CHECK (length(index_error) <= 500),
  index_attempts  integer NOT NULL DEFAULT 0,
  index_next_at   timestamptz NOT NULL DEFAULT now(),
  chunk_count     integer NOT NULL DEFAULT 0,
  embedding_model text CHECK (length(embedding_model) <= 100),
  indexed_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  article_id      uuid,
  created_by      text CHECK (length(created_by) <= 200),
  updated_by      text CHECK (length(updated_by) <= 200),
  published_by    text CHECK (length(published_by) <= 200),
  published_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES kb_collections (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, article_id) REFERENCES insight_knowledge_articles (tenant_id, id) ON DELETE CASCADE,
  CHECK ((source_kind = 'article') = (article_id IS NOT NULL)),
  CHECK (status <> 'published' OR published_at IS NOT NULL)
);
CREATE UNIQUE INDEX kb_documents_article_idx ON kb_documents (tenant_id, article_id) WHERE article_id IS NOT NULL;
CREATE INDEX kb_documents_list_idx ON kb_documents (tenant_id, collection_id, updated_at DESC);
CREATE INDEX kb_documents_due_idx ON kb_documents (index_next_at) WHERE index_status IN ('pending', 'indexing');

CREATE TABLE kb_chunks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id      uuid NOT NULL,
  ord              integer NOT NULL CHECK (ord >= 0),
  heading          text NOT NULL DEFAULT '' CHECK (length(heading) <= 500),
  -- document title and heading path, searched with the higher weight
  context          text NOT NULL CHECK (length(context) <= 800),
  content          text NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
  page             integer CHECK (page > 0),
  lang             text NOT NULL DEFAULT 'en' CHECK (length(lang) <= 20),
  embedding        real[],
  embedding_model  text CHECK (length(embedding_model) <= 100),
  match_text       text GENERATED ALWAYS AS (kb_normalize(context || E'\n' || content)) STORED,
  tsv              tsvector GENERATED ALWAYS AS (
                     setweight(to_tsvector('kb_text'::regconfig, kb_normalize(context)), 'A') ||
                     setweight(to_tsvector('kb_text'::regconfig, kb_normalize(content)), 'C')) STORED,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, document_id, ord),
  FOREIGN KEY (tenant_id, document_id) REFERENCES kb_documents (tenant_id, id) ON DELETE CASCADE,
  CHECK ((embedding IS NULL) = (embedding_model IS NULL)),
  CHECK (embedding IS NULL OR array_ndims(embedding) = 1 AND array_length(embedding, 1) BETWEEN 8 AND 4096)
);
CREATE INDEX kb_chunks_tsv_idx ON kb_chunks USING gin (tsv);
CREATE INDEX kb_chunks_trgm_idx ON kb_chunks USING gin (match_text gin_trgm_ops);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kb_collections', 'kb_collection_agents', 'kb_documents', 'kb_chunks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON kb_collections, kb_collection_agents, kb_documents, kb_chunks TO zen_app;

-- Documents the indexer should (re)build, across companies: pending, stuck in indexing for 10 minutes,
-- or ready but embedded with another model than the current one. Ids only.
CREATE POLICY definer_read ON kb_documents FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, index_status, index_next_at, updated_at, embedding_model, chunk_count) ON kb_documents TO zen_definer;

CREATE FUNCTION kb_due_index(p_model text, p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT d.tenant_id, d.id FROM public.kb_documents d
   WHERE (d.index_status = 'pending' AND d.index_next_at <= now())
      OR (d.index_status = 'indexing' AND d.updated_at < now() - interval '10 minutes')
      OR (d.index_status = 'ready' AND d.chunk_count > 0 AND d.embedding_model IS DISTINCT FROM p_model)
   ORDER BY d.index_next_at
   LIMIT least(greatest(p_limit, 1), 100)
$$;
ALTER FUNCTION kb_due_index(text, integer) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION kb_due_index(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb_due_index(text, integer) TO zen_app;
