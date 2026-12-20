-- 116: three more company roles (build plan P6-05 "roles for agent, supervisor, quality, administrator, integration
-- administrator and auditor"; ADR 0035 s9).
--   quality            reviews calls: quality reviews and scorecards, coaching, team call history and recordings;
--                      nothing live, no settings.
--   integration_admin  connects other systems: integrations, API keys and webhooks; nothing else to change.
--   auditor            reads, never changes: the audit log, sign-in and access settings, the access report, the
--                      people list, customer-data requests and retention, and the settings history.
-- Only the allowed role names change here; each route and service says which roles it accepts.

ALTER TABLE web_users DROP CONSTRAINT web_users_roles_check;
ALTER TABLE web_users ADD CONSTRAINT web_users_roles_check
  CHECK (roles <@ ARRAY['platform_admin', 'tenant_admin', 'supervisor', 'agent', 'developer', 'quality', 'integration_admin', 'auditor']);

ALTER TABLE auth_sso_providers DROP CONSTRAINT auth_sso_providers_default_roles_check;
ALTER TABLE auth_sso_providers ADD CONSTRAINT auth_sso_providers_default_roles_check
  CHECK (default_roles <@ ARRAY['tenant_admin', 'supervisor', 'agent', 'developer', 'quality', 'integration_admin', 'auditor']);
