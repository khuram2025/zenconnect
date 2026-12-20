-- 084: connector resilience, the write queue (build plan P3-14, ADR 0023 section 10).
-- Owner: services/integrations. Applied by deploy/compose/migrate.sh inside a transaction.
--
-- When a business system is down (unreachable, timing out, answering 5xx, or skipped by its circuit
-- breaker) a write action that may wait is not lost: its run (072) becomes 'queued' and one row here
-- keeps the request until the system is back. A worker sends it again with the same idempotency key,
-- so the system sees one change however many tries it takes. The arguments can hold customer data, so
-- they are kept AES-256-GCM encrypted by the service (INTEGRATIONS_SECRET_KEYS, bound to the company
-- and the row id) and cleared once the write went through. The AI agent got a clear answer at once
-- ("saved, it goes through when the system is back") and offered the customer a person.
--   * status: queued -> sending -> done | queued (retry later) | failed (refused, or a person gave up)
--             | expired (still down at expires_at; a person follows up)
-- Tenant table under FORCE RLS; cross-company scans go through SECURITY DEFINER functions owned by
-- zen_definer that return ids only (pattern of 005 and 072). zen_report_reader gets nothing.

ALTER TABLE integration_action_runs DROP CONSTRAINT integration_action_runs_status_check;
ALTER TABLE integration_action_runs ADD CONSTRAINT integration_action_runs_status_check
  CHECK (status IN ('running', 'queued', 'succeeded', 'failed', 'undone'));

CREATE TABLE integration_write_queue (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  run_id           uuid NOT NULL UNIQUE REFERENCES integration_action_runs (id) ON DELETE CASCADE,
  tool             text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{1,63}$'),
  -- The system it goes to: the connection id, or custom:<action name>.
  target           text NOT NULL CHECK (length(target) BETWEEN 1 AND 100),
  target_label     text NOT NULL DEFAULT '' CHECK (length(target_label) <= 120),
  idempotency_key  text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  args_key_id      text CHECK (length(args_key_id) <= 40),
  args_cipher      bytea CHECK (octet_length(args_cipher) <= 32768),
  status           text NOT NULL CHECK (status IN ('queued', 'sending', 'done', 'failed', 'expired')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  last_error       text CHECK (length(last_error) <= 300),
  conversation_id  text CHECK (length(conversation_id) <= 200),
  source           text CHECK (length(source) <= 200),
  resolved_by      text CHECK (length(resolved_by) <= 200),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  done_at          timestamptz,
  -- A write waiting to go out still has its arguments.
  CHECK (status NOT IN ('queued', 'sending') OR args_cipher IS NOT NULL)
);
CREATE INDEX integration_write_queue_due_idx ON integration_write_queue (next_attempt_at) WHERE status IN ('queued', 'sending');
CREATE INDEX integration_write_queue_recent_idx ON integration_write_queue (tenant_id, created_at DESC);

ALTER TABLE integration_write_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_write_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON integration_write_queue FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON integration_write_queue TO zen_app;

CREATE POLICY definer_read ON integration_write_queue FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_purge ON integration_write_queue FOR DELETE TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, status, next_attempt_at, updated_at) ON integration_write_queue TO zen_definer;
GRANT DELETE ON integration_write_queue TO zen_definer;

-- Writes whose time has come, across companies (ids only).
CREATE FUNCTION integrations_due_writes(p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT q.tenant_id, q.id FROM public.integration_write_queue q
   WHERE q.status IN ('queued', 'sending') AND q.next_attempt_at <= now()
   ORDER BY q.next_attempt_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;

-- Retention: finished rows older than p_keep (at least seven days).
CREATE FUNCTION integrations_purge_writes(p_keep interval)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM public.integration_write_queue q
   WHERE q.status IN ('done', 'failed', 'expired')
     AND q.updated_at < now() - greatest(p_keep, interval '7 days');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

ALTER FUNCTION integrations_due_writes(integer) OWNER TO zen_definer;
ALTER FUNCTION integrations_purge_writes(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION integrations_due_writes(integer), integrations_purge_writes(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrations_due_writes(integer), integrations_purge_writes(interval) TO zen_app;
