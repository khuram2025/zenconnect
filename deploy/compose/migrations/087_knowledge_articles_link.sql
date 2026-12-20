-- 087: knowledge articles (insight_knowledge_articles, migration 011) become knowledge base documents
-- (build plan P2-08, ADR 0028).
--
-- Articles are still written through conv-intel's article API and by the Northwind demo seed (straight
-- SQL), so a trigger keeps one kb_documents row per article: same title, text, language, tags and link,
-- published while the article is enabled, in the company's default knowledge set ("General", made on
-- first use, for every AI agent and the copilot). Every change marks the document pending; conv-intel's
-- indexer then rebuilds its sections. Deleting an article deletes the document and its sections (FK).
-- Existing articles are copied once below. The trigger runs as the writer (zen_app under RLS, or the
-- migration owner), so it adds no privilege.

CREATE FUNCTION kb_default_collection(p_tenant uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public
AS $$
DECLARE cid uuid;
BEGIN
  SELECT id INTO cid FROM public.kb_collections WHERE tenant_id = p_tenant AND is_default;
  IF cid IS NULL THEN
    INSERT INTO public.kb_collections (tenant_id, name, description, all_agents, copilot, is_default, created_by)
    VALUES (p_tenant, 'General', 'Articles and documents every AI agent and the copilot can use.', true, true, true, 'system')
    ON CONFLICT (tenant_id) WHERE is_default DO NOTHING
    RETURNING id INTO cid;
    IF cid IS NULL THEN
      SELECT id INTO cid FROM public.kb_collections WHERE tenant_id = p_tenant AND is_default;
    END IF;
  END IF;
  RETURN cid;
END $$;
REVOKE ALL ON FUNCTION kb_default_collection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb_default_collection(uuid) TO zen_app;

CREATE FUNCTION kb_article_sync() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
DECLARE
  blocks jsonb;
  lng text;
BEGIN
  blocks := jsonb_build_array(jsonb_build_object('k', 'p', 't', NEW.body));
  lng := CASE WHEN NEW.lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$' THEN NEW.lang ELSE 'en' END;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.kb_documents (tenant_id, collection_id, title, source_kind, format, source_url, size_bytes,
                                     lang, tags, content, content_chars, status, published_at, published_by,
                                     article_id, created_by, updated_by)
    VALUES (NEW.tenant_id, kb_default_collection(NEW.tenant_id), left(NEW.title, 200), 'article', 'text', NEW.source_url,
            octet_length(NEW.body), lng, NEW.tags, blocks, length(NEW.body),
            CASE WHEN NEW.enabled THEN 'published' ELSE 'draft' END,
            CASE WHEN NEW.enabled THEN now() END, CASE WHEN NEW.enabled THEN 'article' END,
            NEW.id, 'article', 'article');
  ELSIF (NEW.title, NEW.body, NEW.lang, NEW.tags, NEW.source_url, NEW.enabled)
        IS DISTINCT FROM (OLD.title, OLD.body, OLD.lang, OLD.tags, OLD.source_url, OLD.enabled) THEN
    UPDATE public.kb_documents d SET
      title = left(NEW.title, 200), source_url = NEW.source_url, size_bytes = octet_length(NEW.body), lang = lng,
      tags = NEW.tags, content = blocks, content_chars = length(NEW.body),
      status = CASE WHEN NEW.enabled THEN 'published' WHEN d.status = 'archived' THEN 'archived' ELSE 'draft' END,
      published_at = CASE WHEN NEW.enabled THEN coalesce(d.published_at, now()) ELSE d.published_at END,
      published_by = CASE WHEN NEW.enabled AND d.status <> 'published' THEN 'article' ELSE d.published_by END,
      index_status = CASE WHEN (NEW.title, NEW.body, NEW.lang) IS DISTINCT FROM (OLD.title, OLD.body, OLD.lang)
                          THEN 'pending' ELSE d.index_status END,
      index_next_at = now(), index_attempts = 0, index_error = NULL,
      version = d.version + CASE WHEN (NEW.title, NEW.body) IS DISTINCT FROM (OLD.title, OLD.body) THEN 1 ELSE 0 END,
      updated_at = now(), updated_by = 'article'
    WHERE d.tenant_id = NEW.tenant_id AND d.article_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER kb_article_sync AFTER INSERT OR UPDATE ON insight_knowledge_articles
  FOR EACH ROW EXECUTE FUNCTION kb_article_sync();

-- Copy the articles that exist now (the migration owner bypasses RLS; each row keeps its company).
INSERT INTO kb_documents (tenant_id, collection_id, title, source_kind, format, source_url, size_bytes, lang, tags,
                          content, content_chars, status, published_at, published_by, article_id, created_by,
                          updated_by, created_at)
SELECT a.tenant_id, kb_default_collection(a.tenant_id), left(a.title, 200), 'article', 'text', a.source_url,
       octet_length(a.body), CASE WHEN a.lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$' THEN a.lang ELSE 'en' END, a.tags,
       jsonb_build_array(jsonb_build_object('k', 'p', 't', a.body)), length(a.body),
       CASE WHEN a.enabled THEN 'published' ELSE 'draft' END, CASE WHEN a.enabled THEN a.updated_at END,
       CASE WHEN a.enabled THEN 'article' END, a.id, 'article', 'article', a.created_at
  FROM insight_knowledge_articles a
 WHERE NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.tenant_id = a.tenant_id AND d.article_id = a.id);
