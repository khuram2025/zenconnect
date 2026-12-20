-- AI action runs (build plan P3-02, ADR 0023 section 7).
--
-- One row per write action that integrations ran for an AI agent, the copilot or a person, keyed by
-- the call's idempotency key (one tool call of one conversation). It makes a retried write run once
-- (a retry returns the first result) and keeps what an undo needs:
--   * status running -> succeeded | failed; succeeded -> undone (an undo ran)
--   * result: the trimmed result the model got (replayed on a retry)
--   * undo: the connection, record and values that reverse the change, until undo_until
-- Arguments are never stored; args_sha256 proves which ran (as in audit_log).
-- Tenant table under FORCE RLS. Finished rows are purged after the retention period by a
-- SECURITY DEFINER function owned by zen_definer (pattern of 005).

CREATE TABLE integration_action_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  tool             text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{1,63}$'),
  idempotency_key  text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  args_sha256      text NOT NULL CHECK (args_sha256 ~ '^[0-9a-f]{64}$'),
  status           text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'undone')),
  connection_id    uuid,
  connector        text,
  result           jsonb CHECK (octet_length(result::text) <= 16384),
  ref              jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(ref) = 'object'),
  undo             jsonb CHECK (octet_length(undo::text) <= 16384),
  undo_until       timestamptz,
  undone_at        timestamptz,
  undone_by        text CHECK (length(undone_by) <= 200),
  error            text CHECK (length(error) <= 300),
  conversation_id  text CHECK (length(conversation_id) <= 200),
  source           text CHECK (length(source) <= 200),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, tool, idempotency_key)
);
CREATE INDEX integration_action_runs_recent_idx ON integration_action_runs (tenant_id, created_at DESC);

ALTER TABLE integration_action_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_action_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_action_runs FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON integration_action_runs TO zen_app;

CREATE POLICY definer_purge ON integration_action_runs FOR DELETE TO zen_definer USING (true);
CREATE POLICY definer_read ON integration_action_runs FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, status, updated_at) ON integration_action_runs TO zen_definer;
GRANT DELETE ON integration_action_runs TO zen_definer;

-- Retention: delete finished runs older than p_keep (at least seven days, so an undo window never
-- outlives its row).
CREATE FUNCTION integrations_purge_action_runs(p_keep interval)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM public.integration_action_runs r
   WHERE r.status IN ('succeeded', 'failed', 'undone')
     AND r.updated_at < now() - greatest(p_keep, interval '7 days');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
ALTER FUNCTION integrations_purge_action_runs(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION integrations_purge_action_runs(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations_purge_action_runs(interval) TO zen_app;
