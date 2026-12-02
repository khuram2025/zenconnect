-- 011: conversation intelligence: transcripts, copilot suggestions and alerts, after-call
-- summaries, knowledge articles, QA scorecards and evaluations.
-- Owner: services/conv-intel (see docs/adr/0010-conversation-intelligence.md).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * Every table carries tenant_id with ENABLE + FORCE row-level security on
--     app_current_tenant(); the service connects as zen_app.
--   * Transcript text is stored only after card data is removed (services/conv-intel
--     internal/redact); the CHECK below is a last line of defence against a 13-19 digit
--     run reaching the table.
--   * Transcripts are personal data: they are purged per tenant after
--     insight_settings.settings->>'retention_days' (default 90).
--   * Background work across tenants (post-call jobs, live-call recovery, retention)
--     goes through SECURITY DEFINER functions owned by zen_definer that return ids only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_definer') THEN
    CREATE ROLE zen_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_definer;

CREATE TABLE insight_settings (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  settings    jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per handled call (or chat / e-mail conversation later).
CREATE TABLE insight_conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id               text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  channel               text NOT NULL DEFAULT 'voice' CHECK (channel IN ('voice', 'chat', 'email')),
  status                text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'ended')),
  agent_extension       text CHECK (agent_extension ~ '^[0-9]{2,8}$'),
  agent_id              uuid,
  queue_id              text CHECK (length(queue_id) <= 100),
  contact_id            text CHECK (length(contact_id) <= 100),
  direction             text CHECK (direction IN ('inbound', 'outbound', 'internal')),
  language              text CHECK (length(language) <= 20),
  media_stream_id       text CHECK (length(media_stream_id) <= 100),
  source                text NOT NULL DEFAULT 'live' CHECK (source IN ('live', 'recording', 'api')),
  started_at            timestamptz NOT NULL DEFAULT now(),
  ended_at              timestamptz,
  customer_sentiment    double precision CHECK (customer_sentiment BETWEEN -1 AND 1),
  redactions            jsonb NOT NULL DEFAULT '{}',
  post_call_status      text NOT NULL DEFAULT 'none'
                          CHECK (post_call_status IN ('none', 'pending', 'done', 'failed')),
  post_call_attempts    integer NOT NULL DEFAULT 0,
  post_call_next_at     timestamptz,
  post_call_error       text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, call_id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX insight_conversations_tenant_idx ON insight_conversations (tenant_id, started_at DESC);
CREATE INDEX insight_conversations_agent_idx ON insight_conversations (tenant_id, agent_extension, started_at DESC);
CREATE INDEX insight_conversations_due_idx ON insight_conversations (post_call_next_at)
  WHERE post_call_status = 'pending';
CREATE INDEX insight_conversations_live_idx ON insight_conversations (tenant_id) WHERE status = 'live';

CREATE TABLE insight_segments (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  seq              integer NOT NULL CHECK (seq > 0),
  speaker          text NOT NULL CHECK (speaker IN ('customer', 'agent', 'system', 'unknown')),
  text             text NOT NULL CHECK (length(text) <= 8000 AND text !~ '[0-9]{13,19}'),
  lang             text CHECK (length(lang) <= 20),
  start_ms         bigint NOT NULL CHECK (start_ms >= 0),
  end_ms           bigint NOT NULL CHECK (end_ms >= start_ms),
  confidence       real,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_segments_tenant_idx ON insight_segments (tenant_id, conversation_id, seq);

CREATE TABLE insight_suggestions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('reply', 'next_action', 'knowledge', 'compliance')),
  source           text NOT NULL CHECK (source IN ('rule', 'knowledge', 'model')),
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  text             text NOT NULL CHECK (length(text) <= 2000),
  citations        jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(citations) = 'array'),
  dedupe_key       text NOT NULL CHECK (length(dedupe_key) <= 200),
  useful           boolean,
  feedback_by      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, dedupe_key),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_suggestions_tenant_idx ON insight_suggestions (tenant_id, conversation_id, created_at);

CREATE TABLE insight_alerts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('negative_sentiment', 'escalation_risk', 'compliance', 'long_silence')),
  severity         text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  message          text NOT NULL CHECK (length(message) <= 500),
  raised_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  UNIQUE (conversation_id, kind),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_alerts_tenant_idx ON insight_alerts (tenant_id, raised_at DESC);

CREATE TABLE insight_summaries (
  conversation_id  uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL,
  summary          text NOT NULL CHECK (length(summary) <= 4000 AND summary !~ '[0-9]{13,19}'),
  disposition      text CHECK (length(disposition) <= 60),
  fields           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(fields) = 'object'),
  method           text NOT NULL CHECK (method IN ('model', 'extractive', 'human')),
  model            text,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  generated_text   text,
  confirmed_by     text,
  confirmed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_summaries_tenant_idx ON insight_summaries (tenant_id);

-- Tags joined for the search vector (array_to_string is only STABLE, which a generated
-- column does not accept; joining text needs no locale, so this is immutable).
CREATE FUNCTION insight_join_tags(text[]) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT coalesce(string_agg(t, ' '), '') FROM unnest($1) AS t $$;

-- Knowledge articles for copilot answers (and, later, voice agents' search tool).
CREATE TABLE insight_knowledge_articles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  lang        text NOT NULL DEFAULT 'en' CHECK (length(lang) <= 20),
  tags        text[] NOT NULL DEFAULT '{}',
  source_url  text CHECK (length(source_url) <= 2000),
  enabled     boolean NOT NULL DEFAULT true,
  search      tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('simple'::regconfig, title), 'A') ||
                setweight(to_tsvector('simple'::regconfig, insight_join_tags(tags)), 'B') ||
                setweight(to_tsvector('simple'::regconfig, body), 'C')) STORED,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX insight_knowledge_search_idx ON insight_knowledge_articles USING gin (search);
CREATE INDEX insight_knowledge_tenant_idx ON insight_knowledge_articles (tenant_id, updated_at DESC);

CREATE TABLE insight_scorecards (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  active           boolean NOT NULL DEFAULT true,
  is_default       boolean NOT NULL DEFAULT false,
  current_version  integer NOT NULL DEFAULT 1,
  queue_ids        text[] NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX insight_scorecards_one_default ON insight_scorecards (tenant_id) WHERE is_default;

-- Versions are immutable: an evaluation points at the exact version it used.
CREATE TABLE insight_scorecard_versions (
  tenant_id     uuid NOT NULL,
  scorecard_id  uuid NOT NULL,
  version       integer NOT NULL CHECK (version > 0),
  definition    jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scorecard_id, version),
  FOREIGN KEY (tenant_id, scorecard_id) REFERENCES insight_scorecards (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_scorecard_versions_tenant_idx ON insight_scorecard_versions (tenant_id);

CREATE TABLE insight_evaluations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  conversation_id    uuid NOT NULL,
  scorecard_id       uuid NOT NULL,
  scorecard_version  integer NOT NULL,
  agent_extension    text,
  agent_id           uuid,
  queue_id           text,
  status             text NOT NULL DEFAULT 'auto' CHECK (status IN ('auto', 'reviewed', 'disputed', 'resolved')),
  evaluator          text NOT NULL DEFAULT 'ai' CHECK (evaluator IN ('ai', 'human')),
  score_pct          double precision NOT NULL CHECK (score_pct BETWEEN 0 AND 100),
  passed             boolean NOT NULL,
  auto_fail          boolean NOT NULL,
  needs_review       boolean NOT NULL,
  answers            jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'array'),
  overrides          jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(overrides) = 'array'),
  sections           jsonb NOT NULL CHECK (jsonb_typeof(sections) = 'array'),
  model              text,
  customer_sentiment double precision,
  evaluated_at       timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, scorecard_id, scorecard_version),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (scorecard_id, scorecard_version) REFERENCES insight_scorecard_versions (scorecard_id, version)
);
CREATE INDEX insight_evaluations_tenant_idx ON insight_evaluations (tenant_id, evaluated_at DESC);
CREATE INDEX insight_evaluations_agent_idx ON insight_evaluations (tenant_id, agent_extension, evaluated_at DESC);

-- Human oversight trail: every review, dispute and resolution, never updated or deleted
-- by the app (EU AI Act record of human review of worker scoring).
CREATE TABLE insight_evaluation_events (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  evaluation_id  uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('scored', 'rescored', 'reviewed', 'disputed', 'resolved')),
  by_user        text,
  by_role        text,
  comment        text CHECK (length(comment) <= 4000),
  overrides      jsonb NOT NULL DEFAULT '[]',
  score_pct      double precision,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, evaluation_id) REFERENCES insight_evaluations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_evaluation_events_idx ON insight_evaluation_events (tenant_id, evaluation_id, id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['insight_settings', 'insight_conversations', 'insight_segments', 'insight_suggestions',
                           'insight_alerts', 'insight_summaries', 'insight_knowledge_articles', 'insight_scorecards',
                           'insight_scorecard_versions', 'insight_evaluations', 'insight_evaluation_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON insight_settings, insight_conversations, insight_segments,
  insight_suggestions, insight_alerts, insight_summaries, insight_knowledge_articles, insight_scorecards,
  insight_evaluations TO zen_app;
-- Versions and the oversight trail are append-only for the app.
GRANT SELECT, INSERT ON insight_scorecard_versions, insight_evaluation_events TO zen_app;

-- Cross-tenant scans (ids only).
CREATE POLICY definer_read ON insight_conversations FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, call_id, status, post_call_status, post_call_next_at, updated_at, ended_at)
  ON insight_conversations TO zen_definer;

-- Ended conversations whose summary / QA job is due.
CREATE FUNCTION insight_due_post_call(p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT c.tenant_id, c.id FROM public.insight_conversations c
   WHERE c.post_call_status = 'pending' AND c.post_call_next_at <= now()
   ORDER BY c.post_call_next_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;

-- Conversations still marked live (recovery after a restart).
CREATE FUNCTION insight_live_conversations()
RETURNS TABLE (tenant_id uuid, id uuid, call_id text, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT c.tenant_id, c.id, c.call_id, c.updated_at FROM public.insight_conversations c WHERE c.status = 'live'
$$;

-- Tenants that have conversations (retention purge runs per tenant under RLS).
CREATE FUNCTION insight_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT c.tenant_id FROM public.insight_conversations c
$$;

ALTER FUNCTION insight_due_post_call(integer) OWNER TO zen_definer;
ALTER FUNCTION insight_live_conversations() OWNER TO zen_definer;
ALTER FUNCTION insight_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION insight_due_post_call(integer), insight_live_conversations(), insight_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION insight_due_post_call(integer), insight_live_conversations(), insight_tenants() TO zen_app;
