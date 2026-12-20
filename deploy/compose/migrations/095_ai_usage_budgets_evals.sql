-- AI platform (build plan P2-19 usage and budgets, P2-18 evaluation harness; ADR 0028).
-- Owners: services/ai-gateway (ai_usage_daily, ai_budgets, ai_budget_hits) and services/web-admin
-- (ai_eval_cases, ai_eval_runs).
--
-- Usage. The gateway used to count tokens and cost in memory only, so a restart forgot the month. It now
-- adds every completed model turn to ai_usage_daily, one row per company, UTC day, AI agent, feature
-- (ADR 0024 feature id), route, provider and model, and reads the totals back after a restart. Writes are
-- batched (at most about a second behind) and additive (INSERT ... ON CONFLICT DO UPDATE SET x = x + n),
-- so two gateways or a replayed batch never lose a turn. agent_id is '' when the caller named no AI agent.
--
-- Budgets. A company sets daily budgets in US dollars for the whole company, one AI agent or one feature.
-- action 'stop' refuses new model turns once the day's spend reaches the budget (HTTP 429 with a
-- human_queue fallback, so callers go to people); 'warn' only reports. ai_budget_hits records the first
-- warning (warn_pct of the budget) and the stop of each scope per day, so each is published once.
--
-- Evaluations. Each AI agent has scripted caller conversations (cases) in Arabic and English with what
-- must happen (outcome, tools, phrases, handover). web-admin runs them as test calls on every saved
-- change, before publishing and (optionally) nightly; a version whose task success is more than 5 points
-- below the live version's on the same cases cannot be published.

CREATE TABLE ai_usage_daily (
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  day                date NOT NULL,
  agent_id           text NOT NULL DEFAULT '' CHECK (agent_id = '' OR agent_id ~ '^[a-z][a-z0-9_-]{1,39}$'),
  feature            text NOT NULL CHECK (feature ~ '^[a-z][a-z0-9_]{0,39}$'),
  route              text NOT NULL CHECK (route ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  provider           text NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  model              text NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
  requests           bigint NOT NULL DEFAULT 0 CHECK (requests >= 0),
  unpriced_requests  bigint NOT NULL DEFAULT 0 CHECK (unpriced_requests >= 0),
  input_tokens       bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens      bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_usd           numeric(18, 8) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day, agent_id, feature, route, provider, model)
);

CREATE TABLE ai_budgets (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  scope       text NOT NULL CHECK (scope IN ('company', 'agent', 'feature')),
  scope_id    text NOT NULL DEFAULT '',
  daily_usd   numeric(12, 2) NOT NULL CHECK (daily_usd > 0 AND daily_usd <= 1000000),
  action      text NOT NULL DEFAULT 'stop' CHECK (action IN ('stop', 'warn')),
  warn_pct    smallint NOT NULL DEFAULT 80 CHECK (warn_pct BETWEEN 10 AND 99),
  note        text CHECK (length(note) <= 200),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, scope_id),
  CHECK ((scope = 'company') = (scope_id = '')),
  CHECK (scope <> 'agent' OR scope_id ~ '^[a-z][a-z0-9_-]{1,39}$'),
  CHECK (scope <> 'feature' OR scope_id ~ '^[a-z][a-z0-9_]{0,39}$')
);

CREATE TABLE ai_budget_hits (
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  day        date NOT NULL,
  scope      text NOT NULL CHECK (scope IN ('company', 'agent', 'feature')),
  scope_id   text NOT NULL DEFAULT '',
  kind       text NOT NULL CHECK (kind IN ('warning', 'stopped')),
  spent_usd  numeric(18, 8) NOT NULL,
  budget_usd numeric(12, 2) NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day, scope, scope_id, kind)
);

CREATE TABLE ai_eval_cases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  agent_id    text NOT NULL,
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  language    text NOT NULL CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  turns       jsonb NOT NULL CHECK (jsonb_typeof(turns) = 'array' AND jsonb_array_length(turns) BETWEEN 1 AND 12
                                    AND octet_length(turns::text) <= 8192),
  expect      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(expect) = 'object' AND octet_length(expect::text) <= 4096),
  caller_verified boolean NOT NULL DEFAULT false,
  enabled     boolean NOT NULL DEFAULT true,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES ai_agents (tenant_id, agent_id) ON DELETE CASCADE
);
CREATE INDEX ai_eval_cases_agent ON ai_eval_cases (tenant_id, agent_id);

CREATE TABLE ai_eval_runs (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  uuid NOT NULL,
  agent_id                   text NOT NULL,
  version                    integer NOT NULL,
  trigger                    text NOT NULL CHECK (trigger IN ('change', 'publish', 'manual', 'nightly', 'baseline')),
  status                     text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error')),
  suite_hash                 text NOT NULL CHECK (suite_hash ~ '^[0-9a-f]{16,64}$'),
  cases_total                integer NOT NULL DEFAULT 0 CHECK (cases_total >= 0),
  cases_passed               integer NOT NULL DEFAULT 0 CHECK (cases_passed >= 0 AND cases_passed <= cases_total),
  contained                  integer NOT NULL DEFAULT 0 CHECK (contained >= 0 AND contained <= cases_total),
  task_success_pct           numeric(5, 2) CHECK (task_success_pct BETWEEN 0 AND 100),
  containment_pct            numeric(5, 2) CHECK (containment_pct BETWEEN 0 AND 100),
  cost_per_conversation_usd  numeric(14, 8) CHECK (cost_per_conversation_usd >= 0),
  total_cost_usd             numeric(14, 8) CHECK (total_cost_usd >= 0),
  baseline_run_id            uuid REFERENCES ai_eval_runs (id) ON DELETE SET NULL,
  baseline_version           integer,
  baseline_success_pct       numeric(5, 2),
  regression                 boolean NOT NULL DEFAULT false,
  results                    jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(results) = 'array' AND octet_length(results::text) <= 1048576),
  error                      text CHECK (length(error) <= 500),
  requested_by               uuid,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  started_at                 timestamptz,
  finished_at                timestamptz,
  FOREIGN KEY (tenant_id, agent_id, version) REFERENCES ai_agent_versions (tenant_id, agent_id, version) ON DELETE CASCADE
);
CREATE INDEX ai_eval_runs_agent ON ai_eval_runs (tenant_id, agent_id, version, created_at DESC);
CREATE INDEX ai_eval_runs_open ON ai_eval_runs (status) WHERE status IN ('queued', 'running');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_usage_daily', 'ai_budgets', 'ai_budget_hits', 'ai_eval_cases', 'ai_eval_runs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- Usage rows are only ever added to; nobody deletes or rewrites them through the app.
GRANT SELECT, INSERT, UPDATE ON ai_usage_daily TO zen_app;
GRANT SELECT, INSERT ON ai_budget_hits TO zen_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_budgets, ai_eval_cases TO zen_app;
GRANT SELECT, INSERT, UPDATE ON ai_eval_runs TO zen_app;

-- Report queries read usage and evaluation scores, never who asked for a run or the conversations' text.
GRANT SELECT (tenant_id, day, agent_id, feature, route, provider, model, requests, unpriced_requests,
              input_tokens, output_tokens, cost_usd)
  ON ai_usage_daily TO zen_report_reader;
GRANT SELECT (tenant_id, scope, scope_id, daily_usd, action, warn_pct) ON ai_budgets TO zen_report_reader;
GRANT SELECT (tenant_id, agent_id, version, trigger, status, cases_total, cases_passed, contained, task_success_pct,
              containment_pct, cost_per_conversation_usd, total_cost_usd, baseline_version, baseline_success_pct,
              regression, created_at, finished_at)
  ON ai_eval_runs TO zen_report_reader;
