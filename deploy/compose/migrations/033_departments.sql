-- 033: departments (3CX "Departments"/groups, Genesys groups+divisions, Teams/Zoom org units).
-- A department is a team of users with roles, its own office hours, receptionist (operator),
-- after-hours routing, outbound class and caller ID, call recording, pickup group and rights
-- (what managers and members may see and do). Ring groups and paging groups (034) can belong to one.
-- Owners: web-admin writes (under RLS, as zen_app). The phone system (pbx-provisioner) reads it to
-- build the dial plan; the call rules thread (030-032) refers to departments by id for outbound
-- rules, permission profiles and quotas. A change is announced as zc.<tid>.pbx.group.updated.
-- Contract: services/web-admin/docs/departments.md. Applied by deploy/compose/migrate.sh inside a
-- transaction. Depends on 002, 003, 006 (web_users UNIQUE (id, tenant_id)), 008 and 018.

CREATE TABLE departments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description      text CHECK (length(description) <= 500),
  -- Sub-departments (e.g. Sales > Inside sales). "parent" office hours follow the parent's.
  parent_id        uuid,
  color            text CHECK (color ~ '^#[0-9a-f]{6}$'),
  -- Prompt language for its calls (BCP 47), NULL = the company's.
  language         text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  -- Office hours: always open, a shared business-hours schedule (018), or the parent's.
  hours_mode       text NOT NULL DEFAULT 'always' CHECK (hours_mode IN ('always', 'schedule', 'parent')),
  schedule_id      uuid,
  -- Receptionist: members dialling 0 reach it, and it is the "operator" destination.
  operator_extension text CHECK (operator_extension ~ '^[0-9]{3,6}$'),
  -- Where its ring groups send calls when closed / on a holiday (Dest, docs/departments.md):
  -- {"type": "voicemail|extension|ring_group|queue|external|operator|hangup", "value"?: text}.
  closed_dest      jsonb CHECK (closed_dest IS NULL OR jsonb_typeof(closed_dest) = 'object'),
  holiday_dest     jsonb CHECK (holiday_dest IS NULL OR jsonb_typeof(holiday_dest) = 'object'),
  -- Members may pick up each other's ringing calls with *8.
  pickup_enabled   boolean NOT NULL DEFAULT true,
  -- Members see each other's presence even when the company hides it (3CX "publish department info").
  publish_presence boolean NOT NULL DEFAULT true,
  -- Record every call of its members' extensions.
  record_calls     boolean NOT NULL DEFAULT false,
  -- Outgoing caller ID for members without their own number (E.164), NULL = the trunk's rule.
  -- Rendered by the call rules thread's outbound chain: route caller ID, the extension's own
  -- DID, then this, then the trunk's mode. Its permission profile lives in department_call_policy (031).
  caller_id_e164   text CHECK (caller_id_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  -- Rights per department role: {"manager": [right...], "supervisor": [...], "receptionist": [...],
  -- "member": [...]}; rights listed in docs/departments.md. Missing role = its defaults.
  rights           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rights) = 'object'),
  version          integer NOT NULL DEFAULT 1,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (parent_id IS DISTINCT FROM id),
  CHECK (hours_mode <> 'schedule' OR schedule_id IS NOT NULL),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES departments (tenant_id, id) ON DELETE SET NULL (parent_id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES ivr_schedules (tenant_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX departments_name_key ON departments (tenant_id, lower(name));
CREATE INDEX departments_parent_idx ON departments (tenant_id, parent_id);

CREATE TABLE department_members (
  department_id    uuid NOT NULL,
  user_id          uuid NOT NULL,
  tenant_id        uuid NOT NULL,
  -- member < receptionist < supervisor < manager (3CX: user, receptionist, group admin, group owner)
  role             text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'receptionist', 'supervisor', 'manager')),
  added_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (department_id, user_id),
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX department_members_user_idx ON department_members (tenant_id, user_id);

ALTER TABLE departments        ENABLE ROW LEVEL SECURITY;
ALTER TABLE departments        FORCE  ROW LEVEL SECURITY;
ALTER TABLE department_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE department_members FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON departments FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON department_members FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON departments, department_members TO zen_app;

-- Members as extensions (people without an extension are left out). security_invoker: the
-- reader's own RLS applies, so zen_app sees one tenant and the provisioner sees all.
CREATE VIEW department_extensions WITH (security_invoker = true) AS
  SELECT m.tenant_id, m.department_id, s.id AS subscriber_id, s.username AS extension, m.role, m.user_id
    FROM department_members m
    JOIN web_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    JOIN sip_subscribers s ON s.id = u.sip_subscriber_id AND s.tenant_id = m.tenant_id;
GRANT SELECT ON department_extensions TO zen_app;

-- The dial plan renderer reads every tenant's departments (read only).
CREATE POLICY pbx_provisioner_read ON departments        FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON department_members FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON departments, department_members, department_extensions TO zen_pbx_provisioner;
GRANT SELECT (id) ON sip_subscribers TO zen_pbx_provisioner;
GRANT SELECT (id, tenant_id, sip_subscriber_id) ON web_users TO zen_pbx_provisioner;

-- The call rules thread (031) keys department_call_policy by department and prices CDRs as
-- zen_call_policy. 031 runs before this file on a fresh install but may land after it on an
-- existing one, so each side adds the link only when the other side's objects exist.
DO $$
BEGIN
  IF to_regclass('public.department_call_policy') IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'department_call_policy_department_fkey') THEN
    ALTER TABLE department_call_policy ADD CONSTRAINT department_call_policy_department_fkey
      FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE CASCADE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_call_policy') THEN
    CREATE POLICY call_policy_read ON departments        FOR SELECT TO zen_call_policy USING (true);
    CREATE POLICY call_policy_read ON department_members FOR SELECT TO zen_call_policy USING (true);
    GRANT SELECT ON departments, department_members TO zen_call_policy;
  END IF;
END $$;
