-- 115: supervisors who see only their own queues (build plan P6-05, "roles scoped by queue"; ADR 0035 s8).
--
-- A queue's supervisors are already listed on the queue (acd_queues.supervisor_extensions, migration 052: their
-- extension numbers). With this company rule set to 'own_queues', a supervisor who is not also an administrator
-- sees, live and in call lists, only those queues, the agents who answer them, and their calls. The default
-- 'company' keeps today's behaviour (every supervisor sees the whole company).
--   * access_policy: the company's rule (registered with the settings history of 094).
--   * access_supervisor_scope(user): the queues and agent extensions such a supervisor may see, computed in one
--     place so web-admin and the other services agree.

CREATE TABLE access_policy (
  tenant_id        uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  supervisors_see  text NOT NULL DEFAULT 'company' CHECK (supervisors_see IN ('company', 'own_queues')),
  updated_by       uuid,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE access_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON access_policy FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON access_policy TO zen_app;

-- The scope of one person in the current company (call inside a company session: RLS applies as usual).
-- scoped = false: they see the whole company (rule 'company', an administrator, or not a supervisor).
-- scoped = true: queue_ids are the queues listing their extension as a supervisor; extensions are the agents
-- who answer those queues, plus their own.
CREATE FUNCTION access_supervisor_scope(p_user uuid)
RETURNS TABLE (scoped boolean, queue_ids uuid[], extensions text[])
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  WITH u AS (
    SELECT u.id, u.roles, s.username AS ext
      FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
     WHERE u.id = p_user
  ), rule AS (
    SELECT coalesce((SELECT supervisors_see FROM access_policy WHERE tenant_id = app_current_tenant()), 'company') AS see
  ), q AS (
    SELECT q.id FROM acd_queues q, u WHERE u.ext IS NOT NULL AND u.ext = ANY (q.supervisor_extensions)
  )
  SELECT (rule.see = 'own_queues' AND 'supervisor' = ANY (u.roles) AND NOT ('tenant_admin' = ANY (u.roles))),
         coalesce((SELECT array_agg(id ORDER BY id) FROM q), '{}'),
         coalesce((SELECT array_agg(DISTINCT s.username ORDER BY s.username)
                     FROM acd_queue_members m JOIN acd_agents a ON a.id = m.agent_id
                     JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
                    WHERE m.queue_id IN (SELECT id FROM q) AND s.username IS NOT NULL), '{}')
           || CASE WHEN u.ext IS NOT NULL THEN ARRAY[u.ext] ELSE '{}'::text[] END
    FROM u, rule
$$;
REVOKE ALL ON FUNCTION access_supervisor_scope(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access_supervisor_scope(uuid) TO zen_app;

SELECT cfg_track_table('access_policy', 'Sign-in', 'Who supervisors see');
