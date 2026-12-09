-- 034: ring groups (ring all / hunt / round robin, office hours, no-answer and closed routing) and
-- paging groups (one-way page to speakers, two-way intercom), each optionally in a department (033).
-- Replaces the ring groups of deploy/compose/tenants.json (the seed file keeps its own until those
-- tenants get rows here). Owners: web-admin writes; pbx-provisioner reads and renders the dial plan
-- (services/pbx-provisioner/render.py groups_xml); change event zc.<tid>.pbx.group.updated.
-- Contract: services/web-admin/docs/departments.md. Applied by deploy/compose/migrate.sh inside a
-- transaction. Depends on 002, 008, 018 and 033.

CREATE TABLE ring_groups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  department_id    uuid,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- Dialled number; never the same as an extension, queue or paging group (checked by web-admin).
  number           text NOT NULL CHECK (number ~ '^[0-9]{3,6}$'),
  -- ring_all: every member at once; hunt: in order; round_robin: in order, starting after the member
  -- who got the last call.
  strategy         text NOT NULL DEFAULT 'ring_all' CHECK (strategy IN ('ring_all', 'hunt', 'round_robin')),
  -- ring_all: how long they all ring; hunt/round_robin: how long each member rings.
  ring_seconds     integer NOT NULL DEFAULT 20 CHECK (ring_seconds BETWEEN 5 AND 300),
  -- hunt/round_robin: times through the list before no answer.
  rounds           integer NOT NULL DEFAULT 1 CHECK (rounds BETWEEN 1 AND 3),
  -- Shown before the caller's name on members' phones, e.g. "Sales: ".
  caller_id_prefix text CHECK (length(caller_id_prefix) BETWEEN 1 AND 20),
  -- What the caller hears while members ring.
  ringback         text NOT NULL DEFAULT 'ring' CHECK (ringback IN ('ring', 'music')),
  -- Office hours: always open, the department's, or a shared schedule (018).
  hours_mode       text NOT NULL DEFAULT 'department' CHECK (hours_mode IN ('always', 'department', 'schedule')),
  schedule_id      uuid,
  -- Dest (docs/departments.md). no_answer default = hang up with a message; closed/holiday NULL =
  -- the department's rule, else voicemail of the department's operator, else hang up.
  no_answer_dest   jsonb CHECK (no_answer_dest IS NULL OR jsonb_typeof(no_answer_dest) = 'object'),
  closed_dest      jsonb CHECK (closed_dest IS NULL OR jsonb_typeof(closed_dest) = 'object'),
  holiday_dest     jsonb CHECK (holiday_dest IS NULL OR jsonb_typeof(holiday_dest) = 'object'),
  enabled          boolean NOT NULL DEFAULT true,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (hours_mode <> 'schedule' OR schedule_id IS NOT NULL),
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE SET NULL (department_id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES ivr_schedules (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX ring_groups_department_idx ON ring_groups (tenant_id, department_id);

-- Members in ring order: an extension of the tenant, or an outside number (mobile, other site),
-- dialled through the company's outbound routes.
CREATE TABLE ring_group_members (
  ring_group_id    uuid NOT NULL,
  tenant_id        uuid NOT NULL,
  position         integer NOT NULL CHECK (position BETWEEN 0 AND 99),
  subscriber_id    bigint,
  external_number  text CHECK (external_number ~ '^\+?[0-9]{3,15}$'),
  PRIMARY KEY (ring_group_id, position),
  CHECK ((subscriber_id IS NULL) <> (external_number IS NULL)),
  UNIQUE (ring_group_id, subscriber_id),
  UNIQUE (ring_group_id, external_number),
  FOREIGN KEY (tenant_id, ring_group_id) REFERENCES ring_groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE paging_groups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  department_id    uuid,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  number           text NOT NULL CHECK (number ~ '^[0-9]{3,6}$'),
  -- page: members' phones answer on speaker muted (one-way announcement);
  -- intercom: they answer on speaker and can talk back.
  mode             text NOT NULL DEFAULT 'page' CHECK (mode IN ('page', 'intercom')),
  -- Who may call it: anyone in the company, only the department's members, or only its own members.
  allowed_callers  text NOT NULL DEFAULT 'anyone' CHECK (allowed_callers IN ('anyone', 'department', 'members')),
  -- Most seconds one page may last.
  max_seconds      integer NOT NULL DEFAULT 120 CHECK (max_seconds BETWEEN 10 AND 900),
  enabled          boolean NOT NULL DEFAULT true,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE SET NULL (department_id)
);

CREATE TABLE paging_group_members (
  paging_group_id  uuid NOT NULL,
  tenant_id        uuid NOT NULL,
  subscriber_id    bigint NOT NULL,
  PRIMARY KEY (paging_group_id, subscriber_id),
  FOREIGN KEY (tenant_id, paging_group_id) REFERENCES paging_groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ring_groups', 'ring_group_members', 'paging_groups', 'paging_group_members'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL USING (tenant_id = app_current_tenant()) '
                   'WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('CREATE POLICY pbx_provisioner_read ON %I FOR SELECT TO zen_pbx_provisioner USING (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_app', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_pbx_provisioner', t);
  END LOOP;
END $$;
