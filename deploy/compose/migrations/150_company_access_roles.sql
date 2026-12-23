-- Roles resolve to the same grants checked by web-admin and the downstream services.
CREATE TABLE company_access_roles (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 64),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=240),
  roles text[] NOT NULL CHECK (cardinality(roles) BETWEEN 1 AND 7 AND roles <@ ARRAY['tenant_admin','supervisor','agent','developer','quality','integration_admin','auditor']),
  playback boolean NOT NULL DEFAULT false,
  controls boolean NOT NULL DEFAULT false,
  deletion boolean NOT NULL DEFAULT false CHECK (NOT deletion OR (playback AND 'tenant_admin'=ANY(roles))),
  revision integer NOT NULL DEFAULT 1,
  PRIMARY KEY(tenant_id,id)
);
CREATE UNIQUE INDEX company_access_roles_name ON company_access_roles(tenant_id,lower(name));
ALTER TABLE company_access_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_access_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_access_roles USING (tenant_id=app_current_tenant()) WITH CHECK (tenant_id=app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON company_access_roles TO zen_app;

ALTER TABLE web_users
  ADD COLUMN access_role_id uuid,
  ADD COLUMN access_role_revision integer,
  ADD COLUMN access_revision integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT web_access_role_fk FOREIGN KEY(tenant_id,access_role_id) REFERENCES company_access_roles(tenant_id,id);
CREATE INDEX web_access_members ON web_users(tenant_id,access_role_id) WHERE access_role_id IS NOT NULL;

-- Directory sync and older user editors can also write the native grants. An
-- independent change must never be overwritten by a later custom role edit.
CREATE FUNCTION zc_track_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.roles,OLD.recording_playback_allowed,OLD.recording_controls_allowed,OLD.recording_delete_allowed)
    IS DISTINCT FROM (NEW.roles,NEW.recording_playback_allowed,NEW.recording_controls_allowed,NEW.recording_delete_allowed)
    AND (OLD.access_role_id,OLD.access_role_revision) IS NOT DISTINCT FROM (NEW.access_role_id,NEW.access_role_revision)
  THEN
    NEW.access_role_id := NULL;
    NEW.access_role_revision := NULL;
    IF OLD.roles IS DISTINCT FROM NEW.roles AND NEW.access_revision=OLD.access_revision THEN
      IF NOT ('tenant_admin'=ANY(NEW.roles)) OR NOT ('tenant_admin'=ANY(OLD.roles)) THEN NEW.recording_delete_allowed:=false; END IF;
      IF NOT (OLD.roles && ARRAY['tenant_admin','supervisor','quality']) AND NEW.roles && ARRAY['tenant_admin','supervisor','quality']
        THEN NEW.recording_playback_allowed:=false; NEW.recording_controls_allowed:=false; END IF;
    END IF;
  END IF;
  IF (OLD.roles,OLD.disabled,OLD.recording_playback_allowed,OLD.recording_controls_allowed,OLD.recording_delete_allowed,OLD.access_role_id,OLD.access_role_revision)
    IS DISTINCT FROM (NEW.roles,NEW.disabled,NEW.recording_playback_allowed,NEW.recording_controls_allowed,NEW.recording_delete_allowed,NEW.access_role_id,NEW.access_role_revision)
    THEN NEW.access_revision:=OLD.access_revision+1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zc_access_changed BEFORE UPDATE OF roles,disabled,access_role_id,access_role_revision,recording_playback_allowed,recording_controls_allowed,recording_delete_allowed
  ON web_users FOR EACH ROW EXECUTE FUNCTION zc_track_access();
