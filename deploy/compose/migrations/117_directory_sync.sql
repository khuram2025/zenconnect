-- 117: directory sync over SCIM 2.0 (build plan P6-05 "directory sync"; ADR 0035 s13).
--
-- A company's directory (Microsoft Entra ID, Okta, or any SCIM 2.0 client) creates, changes and disables its
-- people here, and its groups can set their roles. The client signs in with an API key (migration 085) that
-- holds the scope directory:write; there is no separate credential.
--   * dir_settings: the company's rules: whether groups set roles (manage_roles, default off: the directory
--     then only creates, renames and disables people), group-to-role rules, and the roles of a person in no
--     mapped group. Registered with the settings history (094).
--   * dir_users: which people the directory manages, with its id for them (externalId) and its user name.
--     A person the directory never touched is not managed: it cannot change or disable them.
--   * dir_groups, dir_group_members: the directory's groups and who is in them, as it last sent them.

CREATE TABLE dir_settings (
  tenant_id      uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  manage_roles   boolean NOT NULL DEFAULT false,
  role_map       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(role_map) = 'array' AND jsonb_array_length(role_map) <= 50),
  default_roles  text[] NOT NULL DEFAULT '{agent}'
                   CHECK (default_roles <@ ARRAY['tenant_admin','supervisor','agent','developer','quality','integration_admin','auditor']),
  updated_by     uuid,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE dir_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE dir_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dir_settings FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON dir_settings TO zen_app;

CREATE TABLE dir_users (
  user_id      uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  external_id  text CHECK (length(external_id) BETWEEN 1 AND 200),
  user_name    text NOT NULL CHECK (length(user_name) BETWEEN 1 AND 254),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX dir_users_external_key ON dir_users (tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX dir_users_tenant_idx ON dir_users (tenant_id);
ALTER TABLE dir_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE dir_users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dir_users FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON dir_users TO zen_app;

CREATE TABLE dir_groups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 256),
  external_id   text CHECK (length(external_id) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX dir_groups_external_key ON dir_groups (tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX dir_groups_tenant_idx ON dir_groups (tenant_id);
ALTER TABLE dir_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE dir_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dir_groups FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON dir_groups TO zen_app;

CREATE TABLE dir_group_members (
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  group_id   uuid NOT NULL,
  user_id    uuid NOT NULL,
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES dir_groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX dir_group_members_user_idx ON dir_group_members (user_id);
CREATE INDEX dir_group_members_tenant_idx ON dir_group_members (tenant_id);
ALTER TABLE dir_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE dir_group_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dir_group_members FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON dir_group_members TO zen_app;

SELECT cfg_track_table('dir_settings', 'Sign-in', 'Directory sync');
