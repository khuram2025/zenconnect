-- 026: the Phone page's People and Calls views (services/web-admin, routes/call-history.ts).
-- Owner: web-admin (as zen_app, under RLS). Nothing here is read by the phone system.
--  - phone_user_prefs: one row per person: People/Calls view choices, when they last looked at
--    their missed calls (the badge), and "clear history" (calls before cleared_before are hidden).
--  - phone_favorites: speed dials for lines and outside numbers. Favourite colleagues who have a
--    web account stay in collab_favorites (017, shared with Team); this table covers what that one
--    can't hold: phone-only extensions (reception, meeting rooms) and external numbers.
--  - call_history_hidden: calls a person removed from their own history. The CDR itself stays
--    (reports, admins' call history and recordings are not affected).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 003 and 013.

CREATE TABLE phone_user_prefs (
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  -- Validated by web-admin: {"people": {"view", "sort", "show_offline", "group"}, "calls": {...}}.
  prefs           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(prefs) = 'object'),
  calls_seen_at   timestamptz,
  cleared_before  timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE phone_favorites (
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('extension', 'number')),
  -- An extension number, or a dialable outside number (digits, optional leading +).
  value           text NOT NULL CHECK (value ~ '^\+?[0-9*#]{2,20}$'),
  label           text CHECK (length(label) BETWEEN 1 AND 80),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, kind, value),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE call_history_hidden (
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  cdr_id          bigint NOT NULL,
  hidden_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, cdr_id),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['phone_user_prefs', 'phone_favorites', 'call_history_hidden']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON phone_user_prefs, phone_favorites, call_history_hidden TO zen_app;

-- A person's history looks calls up by their extension on either end, and by the call's
-- extensions in rpt_calls (inbound DID, queue and ring-group calls).
CREATE INDEX IF NOT EXISTS cdrs_tenant_caller_idx ON cdrs (tenant_id, caller_id_number, id DESC);
CREATE INDEX IF NOT EXISTS cdrs_tenant_dest_idx ON cdrs (tenant_id, destination_number, id DESC);
CREATE INDEX IF NOT EXISTS cdrs_call_uuid_idx ON cdrs (call_uuid);
CREATE INDEX IF NOT EXISTS rpt_calls_extensions_idx ON rpt_calls USING gin (extensions);
