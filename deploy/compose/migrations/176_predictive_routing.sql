-- 176: predictive routing (ADR 0005 section 14): the queue learns from its own finished calls which free agent
-- suits a caller best. Off for every queue until a company switches it on.
--   * acd_queues.predictive_*: the queue's settings.
--   * acd_predictive_models: the latest training run per queue, as shown in the console. The model itself lives
--     in the ACD's memory and is trained again after a restart; nothing about callers is stored.
--   * acd_routing_decisions: for each choice the model looked at, what normal routing would have done, what the
--     model suggested and which was followed. This is what the comparison with normal routing is made from.
-- Owner: services/acd. Applied by deploy/compose/migrate.sh inside a transaction. Depends on 006 and 069.

ALTER TABLE acd_queues
  ADD COLUMN predictive_mode text NOT NULL DEFAULT 'off' CHECK (predictive_mode IN ('off', 'shadow', 'on')),
  -- resolution: the caller did not have to call again (first-contact resolution); satisfaction: survey rating
  ADD COLUMN predictive_goal text NOT NULL DEFAULT 'resolution' CHECK (predictive_goal IN ('resolution', 'satisfaction')),
  -- mode on: percent of callers who still get normal routing, picked at random, to compare with
  ADD COLUMN predictive_control_pct smallint NOT NULL DEFAULT 20 CHECK (predictive_control_pct BETWEEN 5 AND 50),
  ADD CONSTRAINT acd_queues_predictive_strategy CHECK (predictive_mode = 'off' OR strategy <> 'ring_all');

CREATE TABLE acd_predictive_models (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  queue_id    uuid PRIMARY KEY,
  goal        text NOT NULL CHECK (goal IN ('resolution', 'satisfaction')),
  trained_at  timestamptz NOT NULL,
  ready       boolean NOT NULL,
  reason      text NOT NULL CHECK (reason IN ('ok', 'not_enough_calls', 'few_agents', 'no_gain')),
  samples     integer NOT NULL,
  agents      integer NOT NULL,
  mean        double precision NOT NULL,
  gain        double precision NOT NULL,
  gain_z      double precision NOT NULL,
  FOREIGN KEY (tenant_id, queue_id) REFERENCES acd_queues (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_predictive_models_tenant_idx ON acd_predictive_models (tenant_id);

CREATE TABLE acd_routing_decisions (
  contact_id          uuid PRIMARY KEY REFERENCES acd_contacts (id) ON DELETE CASCADE,
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  queue_id            uuid NOT NULL,
  decided_at          timestamptz NOT NULL,
  goal                text NOT NULL CHECK (goal IN ('resolution', 'satisfaction')),
  arm                 text NOT NULL CHECK (arm IN ('predictive', 'control', 'shadow')),
  normal_agent_id     uuid NOT NULL,
  suggested_agent_id  uuid NOT NULL,
  normal_score        real NOT NULL,
  suggested_score     real NOT NULL,
  candidates          smallint NOT NULL,
  FOREIGN KEY (tenant_id, queue_id) REFERENCES acd_queues (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_routing_decisions_queue_idx ON acd_routing_decisions (tenant_id, queue_id, decided_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['acd_predictive_models', 'acd_routing_decisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON acd_predictive_models TO zen_app;
GRANT SELECT, INSERT ON acd_routing_decisions TO zen_app;
