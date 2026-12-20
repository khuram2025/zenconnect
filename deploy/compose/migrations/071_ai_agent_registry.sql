-- AI agent registry (build plan P2-01, ADR 0026).
--
-- AI agents used to live only in the voice agent's file (deploy/compose/voice-agent/agents.json).
-- Companies now keep their own agents in the database: one row per agent and immutable numbered
-- versions of its definition (the same shape as an agent in that file: name, profile, instructions,
-- languages, greeting, disclosure, voices, tools, outcomes, handoff, limits).
--
--   * Editing writes the agent's draft version. A draft is changed in place until it is published;
--     editing a published agent starts a new draft (version = highest + 1).
--   * Publishing points published_version at a version. Rolling back is publishing an older one.
--   * web-admin copies the published definition into the NATS key-value bucket zc_ai_agents
--     (key <tenant_id>.<agent_id>); the voice agent watches that bucket, so a publish takes effect on
--     the next call without a restart. Archiving removes the key.
--
-- Both tables are tenant tables under FORCE RLS. web-admin finds the companies whose published
-- agents it must copy at start-up through ai_agent_registry_tenants(), which returns tenant ids only.

CREATE TABLE ai_agents (
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id           text NOT NULL CHECK (agent_id ~ '^[a-z][a-z0-9_-]{1,39}$'),
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  draft_version      integer CHECK (draft_version > 0),
  published_version  integer CHECK (published_version > 0),
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id),
  CHECK ((status = 'published') = (published_version IS NOT NULL))
);

CREATE TABLE ai_agent_versions (
  tenant_id     uuid NOT NULL,
  agent_id      text NOT NULL,
  version       integer NOT NULL CHECK (version > 0),
  definition    jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND octet_length(definition::text) <= 65536),
  note          text CHECK (length(note) <= 200),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (tenant_id, agent_id, version),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES ai_agents (tenant_id, agent_id) ON DELETE CASCADE
);

ALTER TABLE ai_agents ADD FOREIGN KEY (tenant_id, agent_id, draft_version)
  REFERENCES ai_agent_versions (tenant_id, agent_id, version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE ai_agents ADD FOREIGN KEY (tenant_id, agent_id, published_version)
  REFERENCES ai_agent_versions (tenant_id, agent_id, version) DEFERRABLE INITIALLY DEFERRED;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_agents', 'ai_agent_versions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agents, ai_agent_versions TO zen_app;

-- Companies with at least one published agent (ids only), for web-admin's start-up copy to NATS.
-- Runs as zen_definer, which reads only (tenant_id, status) through its own policy (as 021 does).
CREATE POLICY definer_read ON ai_agents FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, status) ON ai_agents TO zen_definer;

CREATE FUNCTION ai_agent_registry_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT a.tenant_id FROM public.ai_agents a WHERE a.status = 'published'
$$;
ALTER FUNCTION ai_agent_registry_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION ai_agent_registry_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_agent_registry_tenants() TO zen_app;
