-- 006: contact center routing (ACD): skills, agents, queues, live agent status,
-- agent state history and queued contacts. See docs/adr/0005-acd-contract.md.
-- Owner: services/acd. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 002 (tenants, sip_subscribers) and 003 (web_users,
-- sip_subscribers (id, tenant_id) key).

-- Lets acd_agents pin its web user to the same tenant with a composite FK.
ALTER TABLE web_users ADD CONSTRAINT web_users_id_tenant_key UNIQUE (id, tenant_id);

CREATE TABLE acd_skills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,39}$'),
  description  text CHECK (length(description) <= 500),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);

CREATE TABLE acd_agents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sip_subscriber_id  bigint NOT NULL,
  user_id            uuid,
  display_name       text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  enabled            boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sip_subscriber_id),
  -- Composite keys: an agent's extension and web user belong to the agent's own tenant.
  FOREIGN KEY (sip_subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (user_id)
);
CREATE UNIQUE INDEX acd_agents_user_key ON acd_agents (tenant_id, user_id) WHERE user_id IS NOT NULL;

CREATE TABLE acd_agent_skills (
  tenant_id  uuid NOT NULL,
  agent_id   uuid NOT NULL,
  skill_id   uuid NOT NULL,
  level      smallint NOT NULL CHECK (level BETWEEN 1 AND 5),
  PRIMARY KEY (agent_id, skill_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, skill_id) REFERENCES acd_skills (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_agent_skills_tenant_idx ON acd_agent_skills (tenant_id);
CREATE INDEX acd_agent_skills_skill_idx ON acd_agent_skills (skill_id);

CREATE TABLE acd_queues (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name                     text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,39}$'),
  display_name             text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  number                   text NOT NULL CHECK (number ~ '^80[0-9]{2}$'),
  strategy                 text NOT NULL DEFAULT 'longest_idle'
                             CHECK (strategy IN ('longest_idle', 'fewest_answered', 'most_skilled')),
  default_priority         smallint NOT NULL DEFAULT 0 CHECK (default_priority BETWEEN 0 AND 9),
  sla_seconds              integer NOT NULL DEFAULT 20 CHECK (sla_seconds BETWEEN 1 AND 3600),
  short_abandon_seconds    integer NOT NULL DEFAULT 5 CHECK (short_abandon_seconds BETWEEN 0 AND 120),
  ring_timeout_seconds     integer NOT NULL DEFAULT 20 CHECK (ring_timeout_seconds BETWEEN 5 AND 120),
  wrap_up_seconds          integer NOT NULL DEFAULT 10 CHECK (wrap_up_seconds BETWEEN 0 AND 3600),
  max_wait_seconds         integer NOT NULL DEFAULT 0 CHECK (max_wait_seconds BETWEEN 0 AND 86400),
  max_waiting              integer NOT NULL DEFAULT 0 CHECK (max_waiting BETWEEN 0 AND 10000),
  bullseye_step_seconds    integer NOT NULL DEFAULT 0 CHECK (bullseye_step_seconds BETWEEN 0 AND 3600),
  no_answer_away           boolean NOT NULL DEFAULT true,
  overflow_when_no_agents  boolean NOT NULL DEFAULT false,
  overflow_type            text CHECK (overflow_type IN ('queue', 'extension', 'voicemail', 'ivr', 'hangup')),
  overflow_value           text CHECK (length(overflow_value) <= 200),
  enabled                  boolean NOT NULL DEFAULT true,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, id),
  CHECK ((overflow_type IS NULL) = (overflow_value IS NULL) OR overflow_type = 'hangup')
);

CREATE TABLE acd_queue_skills (
  tenant_id  uuid NOT NULL,
  queue_id   uuid NOT NULL,
  skill_id   uuid NOT NULL,
  min_level  smallint NOT NULL DEFAULT 1 CHECK (min_level BETWEEN 1 AND 5),
  PRIMARY KEY (queue_id, skill_id),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES acd_queues (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, skill_id) REFERENCES acd_skills (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_queue_skills_tenant_idx ON acd_queue_skills (tenant_id);
CREATE INDEX acd_queue_skills_skill_idx ON acd_queue_skills (skill_id);

CREATE TABLE acd_queue_members (
  tenant_id  uuid NOT NULL,
  queue_id   uuid NOT NULL,
  agent_id   uuid NOT NULL,
  PRIMARY KEY (queue_id, agent_id),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES acd_queues (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_queue_members_tenant_idx ON acd_queue_members (tenant_id);
CREATE INDEX acd_queue_members_agent_idx ON acd_queue_members (agent_id);

-- Current state per agent, written through by the ACD so a restart can restore it.
CREATE TABLE acd_agent_status (
  tenant_id       uuid NOT NULL,
  agent_id        uuid PRIMARY KEY,
  state           text NOT NULL CHECK (state IN ('logged_out', 'available', 'reserved', 'on_call', 'wrap_up', 'away')),
  reason          text,
  pending_state   text CHECK (pending_state IN ('logged_out', 'away')),
  pending_reason  text,
  since           timestamptz NOT NULL,
  contact_id      uuid,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX acd_agent_status_tenant_idx ON acd_agent_status (tenant_id);

-- Agent state history (one row per interval), for adherence and occupancy reports.
CREATE TABLE acd_agent_state_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_id    uuid NOT NULL,
  state       text NOT NULL,
  reason      text,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz,
  contact_id  uuid
);
CREATE INDEX acd_agent_state_log_agent_idx ON acd_agent_state_log (tenant_id, agent_id, started_at);
CREATE UNIQUE INDEX acd_agent_state_log_open_key ON acd_agent_state_log (agent_id) WHERE ended_at IS NULL;

-- One row per queued contact: live while status is waiting/offered/connected, then history.
-- Holds caller numbers (personal data); retention follows the tenant's call-record retention.
CREATE TABLE acd_contacts (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  queue_id             uuid,
  call_id              text NOT NULL,
  caller_number        text,
  caller_name          text,
  language             text,
  intent               text,
  priority             smallint NOT NULL,
  required_skills      text[] NOT NULL DEFAULT '{}',
  max_wait_seconds     integer NOT NULL DEFAULT 0,
  on_timeout           jsonb,
  preferred_extension  text,
  sticky_until         timestamptz,
  status               text NOT NULL CHECK (status IN ('waiting', 'offered', 'connected', 'ended')),
  outcome              text CHECK (outcome IN ('completed', 'abandoned', 'overflowed')),
  agent_id             uuid,
  attempts             integer NOT NULL DEFAULT 0,
  hops                 integer NOT NULL DEFAULT 0,
  enqueued_at          timestamptz NOT NULL,
  queue_entered_at     timestamptz NOT NULL,
  answered_at          timestamptz,
  ended_at             timestamptz,
  wait_seconds         double precision,
  talk_seconds         double precision,
  within_sla           boolean,
  short_abandon        boolean NOT NULL DEFAULT false,
  overflow_target      jsonb,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX acd_contacts_tenant_enqueued_idx ON acd_contacts (tenant_id, enqueued_at);
CREATE INDEX acd_contacts_live_idx ON acd_contacts (tenant_id) WHERE status <> 'ended';
CREATE INDEX acd_contacts_call_idx ON acd_contacts (tenant_id, call_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['acd_skills', 'acd_agents', 'acd_agent_skills', 'acd_queues', 'acd_queue_skills',
                           'acd_queue_members', 'acd_agent_status', 'acd_agent_state_log', 'acd_contacts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON acd_skills, acd_agents, acd_agent_skills, acd_queues,
  acd_queue_skills, acd_queue_members, acd_agent_status TO zen_app;
-- History is append-and-close only: no DELETE for the app.
GRANT SELECT, INSERT, UPDATE ON acd_agent_state_log, acd_contacts TO zen_app;

-- The ACD serves every tenant from one process, so at start-up it must learn which
-- tenants have ACD configuration before it can set app.tenant_id for each one.
-- This function returns tenant ids only, nothing else crosses tenants.
CREATE FUNCTION acd_tenants_with_config() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT tenant_id FROM acd_queues
  UNION
  SELECT DISTINCT tenant_id FROM acd_agents
$$;
ALTER FUNCTION acd_tenants_with_config() OWNER TO zen_definer;
CREATE POLICY definer_read ON acd_queues FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_read ON acd_agents FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id) ON acd_queues, acd_agents TO zen_definer;
REVOKE ALL ON FUNCTION acd_tenants_with_config() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acd_tenants_with_config() TO zen_app;
