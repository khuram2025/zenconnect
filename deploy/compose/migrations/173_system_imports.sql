-- 173: moving over from another phone system (improvement plan phase 6, ADR 0036).
-- Applied by deploy/compose/migrate.sh inside a transaction. Owner: services/web-admin (server/src/switchover).
--
-- One row per import. `source` is what the uploaded 3CX or Genesys files said, in ZenConnect's own shape:
-- names, numbers, e-mail addresses and routing. Passwords and PINs in the files are never read into it, and
-- the files themselves are not kept. `source` is emptied once everything was created, and the row is removed
-- 30 days after its last change if it was never finished, so a company's old directory does not linger.
-- `created` maps each imported item to what it became here, which lets an interrupted import continue.
-- `checklist` holds the ticks of the move-over checklist.

CREATE TABLE system_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  vendor       text NOT NULL CHECK (vendor IN ('3cx', 'genesys')),
  status       text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'applying', 'partial', 'done')),
  files        jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array'),
  source       jsonb CHECK (source IS NULL OR jsonb_typeof(source) = 'object'),
  choices      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(choices) = 'object'),
  created      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(created) = 'object'),
  results      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(results) = 'array'),
  checklist    jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checklist) = 'object'),
  created_by   uuid,
  applied_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  applied_at   timestamptz,
  CHECK (status = 'done' OR source IS NOT NULL)
);
CREATE INDEX system_imports_recent_idx ON system_imports (tenant_id, created_at DESC);

ALTER TABLE system_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON system_imports FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON system_imports TO zen_app;
