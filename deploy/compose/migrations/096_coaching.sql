-- Coaching (build plan P2-17). Owner: services/web-admin.
--
-- Coaching moments are flagged from conversation scoring (P2-13, insight_evaluations): an auto-fail, or a
-- criterion the agent missed, with the transcript time of the evidence when there is one. A supervisor (or
-- company admin) cuts a clip of the call around the moment, shares it with a team lead or the agent, and
-- assigns a coaching plan with items (listen to a clip, practise, review) that the agent ticks off.
--
-- Access: supervisors and company admins see every moment, clip and plan of their company. An agent sees
-- clips of their own calls (agent_user_id) and clips shared with them, and their own plans. A clip's audio
-- is served by web-admin only to those people, cut to the clip's start and end (no access to the rest of
-- the recording through a clip).

CREATE TABLE coach_moments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id          text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 200),
  agent_extension  text CHECK (length(agent_extension) <= 32),
  agent_user_id    uuid,
  source           text NOT NULL CHECK (source IN ('evaluation', 'manual')),
  evaluation_id    uuid,
  criterion_id     text NOT NULL DEFAULT '' CHECK (length(criterion_id) <= 100),
  kind             text NOT NULL CHECK (kind IN ('auto_fail', 'missed', 'manual')),
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  detail           text CHECK (length(detail) <= 1000),
  at_ms            integer CHECK (at_ms >= 0),
  score_pct        double precision CHECK (score_pct BETWEEN 0 AND 100),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'clipped', 'dismissed')),
  occurred_at      timestamptz NOT NULL,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'evaluation') = (evaluation_id IS NOT NULL))
);
-- One flag per evaluation and criterion ('' for the evaluation as a whole).
CREATE UNIQUE INDEX coach_moments_eval ON coach_moments (tenant_id, evaluation_id, criterion_id) WHERE evaluation_id IS NOT NULL;
CREATE INDEX coach_moments_open ON coach_moments (tenant_id, occurred_at DESC) WHERE status = 'open';
CREATE INDEX coach_moments_agent ON coach_moments (tenant_id, agent_user_id, occurred_at DESC);

CREATE TABLE coach_clips (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id          text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 200),
  moment_id        uuid REFERENCES coach_moments (id) ON DELETE SET NULL,
  agent_extension  text CHECK (length(agent_extension) <= 32),
  agent_user_id    uuid,
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  note             text CHECK (length(note) <= 1000),
  start_ms         integer NOT NULL CHECK (start_ms >= 0),
  end_ms           integer NOT NULL,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (end_ms > start_ms AND end_ms - start_ms <= 300000)      -- at most five minutes
);
CREATE INDEX coach_clips_recent ON coach_clips (tenant_id, created_at DESC);
CREATE INDEX coach_clips_agent ON coach_clips (tenant_id, agent_user_id, created_at DESC);

CREATE TABLE coach_clip_shares (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  clip_id     uuid NOT NULL REFERENCES coach_clips (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  shared_by   uuid NOT NULL,
  note        text CHECK (length(note) <= 500),
  shared_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clip_id, user_id)
);
CREATE INDEX coach_clip_shares_user ON coach_clip_shares (tenant_id, user_id, shared_at DESC);

CREATE TABLE coach_plans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_user_id    uuid NOT NULL,
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  goal             text CHECK (length(goal) <= 1000),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  due_on           date,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX coach_plans_agent ON coach_plans (tenant_id, agent_user_id, created_at DESC);

CREATE TABLE coach_plan_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  plan_id     uuid NOT NULL REFERENCES coach_plans (id) ON DELETE CASCADE,
  position    integer NOT NULL CHECK (position BETWEEN 0 AND 49),
  kind        text NOT NULL CHECK (kind IN ('clip', 'task')),
  clip_id     uuid REFERENCES coach_clips (id) ON DELETE SET NULL,
  text        text NOT NULL CHECK (length(text) BETWEEN 1 AND 300),
  done_at     timestamptz,
  done_by     uuid,
  UNIQUE (plan_id, position),
  CHECK ((done_at IS NULL) = (done_by IS NULL))
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['coach_moments', 'coach_clips', 'coach_clip_shares', 'coach_plans', 'coach_plan_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON coach_moments, coach_plans, coach_plan_items TO zen_app;
GRANT SELECT, INSERT, DELETE ON coach_clips, coach_clip_shares TO zen_app;
GRANT DELETE ON coach_plan_items TO zen_app;
