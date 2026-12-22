-- 174: outside AI tools a company approved (improvement plan Phase 6, ADR 0174).
-- Owner: services/web-admin (/api/public/mcp and Integrations > API & webhooks).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- An administrator approves one AI tool at a time: it gets its own API key (085) with the scope
-- ai_tools:read, which opens the Model Context Protocol address and nothing else, and this row lists what
-- the tool may do. The list is read on every request, so taking a permission away works at once; revoking
-- the key ends the connection. The names in "allowed" are checked by the server against its own list.
--
-- Tenant table under FORCE RLS on app_current_tenant(). zen_report_reader gets nothing.

CREATE TABLE ai_tool_connections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  api_key_id   uuid NOT NULL UNIQUE REFERENCES api_keys (id) ON DELETE CASCADE,
  allowed      text[] NOT NULL CHECK (cardinality(allowed) BETWEEN 1 AND 40
                 AND array_to_string(allowed, ',') ~ '^[a-z_]{1,40}(,[a-z_]{1,40})*$'),
  approved_by  uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_tool_connections_tenant_idx ON ai_tool_connections (tenant_id, created_at DESC);

ALTER TABLE ai_tool_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_tool_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_tool_connections FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON ai_tool_connections TO zen_app;
GRANT UPDATE (allowed, approved_by, updated_at) ON ai_tool_connections TO zen_app;
