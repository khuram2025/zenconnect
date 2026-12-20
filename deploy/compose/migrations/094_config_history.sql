-- Settings change history, revert, and configuration export/import (build plan P6-13). Owner: services/ops.
--
-- Every change to a company's settings tables (queues, IVR, lines and numbers, call rules, departments,
-- ring groups, AI agents and permissions, recording, reports, ...) is recorded by a row trigger, whichever
-- service made it:
--   * cfg_tracked_tables: which tables are settings, their key columns, the columns that hold secrets
--     (never copied into history or exports: the value becomes "[redacted]") and the columns that are
--     runtime state rather than settings (a connector's health status, a schedule's next run time):
--     a change to only those is not a settings change;
--   * cfg_changes: one row per changed settings row: who (app.actor, a user id the writing service sets
--     in its transaction; otherwise only the service's application_name), when, the operation, the key,
--     the row before and after (secrets redacted) and the changed columns. Reverts and imports are
--     changes too, linked by revert_of and import_id;
--   * cfg_imports: each configuration import into this appliance (dry runs included) and its result.
--
-- History rows are written only by the SECURITY DEFINER trigger function (owned by zen_definer), so the
-- app cannot write or alter them: zen_app may only read its own company's history (FORCE RLS on
-- app_current_tenant()). Reverting and importing are done by services/ops as zen_app, through the
-- normal tables, so row-level security and every constraint still apply.
--
-- A later migration adds a settings table with: SELECT cfg_track_table('<table>', '<area>', '<label>');

CREATE TABLE cfg_tracked_tables (
  table_name   text PRIMARY KEY CHECK (table_name ~ '^[a-z][a-z0-9_]{1,62}$'),
  area         text NOT NULL CHECK (length(area) BETWEEN 1 AND 40),
  label        text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  key_cols     text[] NOT NULL CHECK (cardinality(key_cols) BETWEEN 1 AND 4),
  redact_cols  text[] NOT NULL DEFAULT '{}',
  ignore_cols  text[] NOT NULL DEFAULT '{}',
  exportable   boolean NOT NULL DEFAULT true
);
-- A catalogue shared by every company (no tenant rows in it): readable by all, written only by migrations.
ALTER TABLE cfg_tracked_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE cfg_tracked_tables FORCE ROW LEVEL SECURITY;
CREATE POLICY read_all ON cfg_tracked_tables FOR SELECT USING (true);
GRANT SELECT ON cfg_tracked_tables TO zen_app, zen_definer;

CREATE TABLE cfg_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  at           timestamptz NOT NULL DEFAULT now(),
  actor        uuid,
  dry_run      boolean NOT NULL,
  source       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(source) = 'object' AND length(source::text) <= 2000),
  summary      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(summary) = 'object' AND length(summary::text) <= 60000)
);
CREATE INDEX cfg_imports_tenant_idx ON cfg_imports (tenant_id, at DESC);
ALTER TABLE cfg_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE cfg_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cfg_imports FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON cfg_imports TO zen_app;

CREATE TABLE cfg_changes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  at          timestamptz NOT NULL DEFAULT now(),
  tx          bigint NOT NULL DEFAULT txid_current(),       -- changes made together share it
  table_name  text NOT NULL,
  op          text NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  row_key     jsonb NOT NULL CHECK (jsonb_typeof(row_key) = 'object'),
  old_row     jsonb,
  new_row     jsonb,
  changed     text[] NOT NULL DEFAULT '{}',
  actor_user  uuid,
  actor_app   text CHECK (length(actor_app) <= 64),
  revert_of   bigint,
  import_id   uuid,
  CHECK ((op = 'insert') = (old_row IS NULL) AND (op = 'delete') = (new_row IS NULL))
);
CREATE INDEX cfg_changes_tenant_idx ON cfg_changes (tenant_id, id DESC);
CREATE INDEX cfg_changes_row_idx ON cfg_changes (tenant_id, table_name, row_key, id DESC);
ALTER TABLE cfg_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cfg_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON cfg_changes FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY definer_write ON cfg_changes FOR INSERT TO zen_definer WITH CHECK (true);
CREATE POLICY definer_purge ON cfg_changes FOR DELETE TO zen_definer USING (true);
CREATE POLICY definer_read ON cfg_changes FOR SELECT TO zen_definer USING (true);
GRANT SELECT ON cfg_changes TO zen_app;
GRANT SELECT, INSERT, DELETE ON cfg_changes TO zen_definer;

-- A uuid from a session setting, or NULL when unset or not a uuid (a bad value never blocks a change).
CREATE FUNCTION cfg_setting_uuid(p_name text) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v::uuid END
    FROM (SELECT current_setting(p_name, true) AS v) s
$$;

CREATE FUNCTION cfg_redact(p_row jsonb, p_cols text[]) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog
AS $$
DECLARE c text;
BEGIN
  IF p_row IS NULL THEN RETURN NULL; END IF;
  FOREACH c IN ARRAY p_cols LOOP
    IF p_row ? c AND p_row -> c <> 'null'::jsonb THEN
      p_row := jsonb_set(p_row, ARRAY[c], '"[redacted]"'::jsonb);
    END IF;
  END LOOP;
  RETURN p_row;
END $$;

CREATE FUNCTION cfg_capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  t        cfg_tracked_tables;
  o        jsonb;
  n        jsonb;
  r        jsonb;
  k        text;
  ch       text[] := '{}';
  rk       jsonb := '{}';
  rev      text := current_setting('app.cfg_revert_of', true);
BEGIN
  SELECT * INTO t FROM cfg_tracked_tables WHERE table_name = TG_TABLE_NAME;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT x FROM jsonb_object_keys(n) AS x ORDER BY x LOOP
      IF NOT (k = ANY (t.ignore_cols)) AND (o -> k) IS DISTINCT FROM (n -> k) THEN
        ch := ch || k;
      END IF;
    END LOOP;
    IF cardinality(ch) = 0 THEN
      RETURN NULL;   -- only runtime state or bookkeeping columns changed
    END IF;
  END IF;
  r := coalesce(n, o);
  IF r ->> 'tenant_id' IS NULL THEN
    RETURN NULL;     -- site rows (no company) have no company history
  END IF;
  FOREACH k IN ARRAY t.key_cols LOOP
    rk := rk || jsonb_build_object(k, r -> k);
  END LOOP;
  INSERT INTO cfg_changes (tenant_id, table_name, op, row_key, old_row, new_row, changed, actor_user, actor_app, revert_of, import_id)
  VALUES ((r ->> 'tenant_id')::uuid, TG_TABLE_NAME, lower(TG_OP), rk,
          cfg_redact(o, t.redact_cols), cfg_redact(n, t.redact_cols), ch,
          cfg_setting_uuid('app.actor'), left(current_setting('application_name', true), 64),
          CASE WHEN rev ~ '^[0-9]{1,18}$' THEN rev::bigint END,
          cfg_setting_uuid('app.cfg_import_id'));
  RETURN NULL;
END $$;
ALTER FUNCTION cfg_capture() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION cfg_capture() FROM PUBLIC;

-- Registers a settings table (migration owner only): key columns from its primary key, secret columns by
-- name, runtime-state columns from the list below, and the history trigger.
CREATE FUNCTION cfg_track_table(p_table text, p_area text, p_label text, p_ignore text[] DEFAULT '{}', p_redact text[] DEFAULT '{}')
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
DECLARE
  rel     regclass := to_regclass('public.' || p_table);
  keys    text[];
  secrets text[];
  ign     text[];
BEGIN
  IF rel IS NULL THEN
    RETURN false;     -- not on this installation (yet)
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'tenant_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'cfg_track_table: % has no tenant_id', p_table;
  END IF;
  SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
    INTO keys
    FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
   WHERE i.indrelid = rel AND i.indisprimary;
  IF keys IS NULL THEN
    RAISE EXCEPTION 'cfg_track_table: % has no primary key', p_table;
  END IF;
  SELECT coalesce(array_agg(attname::text ORDER BY attnum), '{}') INTO secrets
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND (attname ~ '(secret|password|passwd|cipher|api_key|private_key|token)' OR attname ~ '(^pin$|_pin$|pin_hash)'
          OR attname = ANY (p_redact));
  SELECT coalesce(array_agg(attname::text ORDER BY attnum), '{}') INTO ign
    FROM pg_attribute
   WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
     AND (attname IN ('updated_at', 'updated_by', 'version', 'last_checked_at', 'status_detail', 'poll_state',
                      'next_run_at', 'last_run_at', 'last_status')
          OR attname = ANY (p_ignore) OR attgenerated <> '');
  INSERT INTO cfg_tracked_tables (table_name, area, label, key_cols, redact_cols, ignore_cols)
  VALUES (p_table, p_area, p_label, keys, secrets, ign)
  ON CONFLICT (table_name) DO UPDATE
    SET area = EXCLUDED.area, label = EXCLUDED.label, key_cols = EXCLUDED.key_cols,
        redact_cols = EXCLUDED.redact_cols, ignore_cols = EXCLUDED.ignore_cols;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = rel AND tgname = 'cfg_history') THEN
    EXECUTE format('DROP TRIGGER cfg_history ON %I', p_table);
  END IF;
  EXECUTE format('CREATE TRIGGER cfg_history AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cfg_capture()', p_table);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION cfg_track_table(text, text, text, text[], text[]) FROM PUBLIC;

-- The settings tables as of 094. Order here is only for reading; export/import order follows foreign keys.
DO $$
BEGIN
  PERFORM cfg_track_table('sip_trunks', 'Lines', 'SIP trunks');
  PERFORM cfg_track_table('did_numbers', 'Lines', 'Phone numbers');
  PERFORM cfg_track_table('tenant_dialing', 'Lines', 'Dialling and emergency');
  PERFORM cfg_track_table('trunk_rates', 'Lines', 'Trunk rate tables');
  PERFORM cfg_track_table('tenant_call_settings', 'Call rules', 'Call settings');
  PERFORM cfg_track_table('outbound_rules', 'Call rules', 'Outbound rules');
  PERFORM cfg_track_table('outbound_rule_routes', 'Call rules', 'Outbound routes');
  PERFORM cfg_track_table('number_rewrite_rules', 'Call rules', 'Number rewriting');
  PERFORM cfg_track_table('inbound_rules', 'Call rules', 'Inbound rules');
  PERFORM cfg_track_table('call_number_lists', 'Call rules', 'Number lists');
  PERFORM cfg_track_table('dial_class_prefixes', 'Call rules', 'Dial classes');
  PERFORM cfg_track_table('call_permission_profiles', 'Call rules', 'Call permissions');
  PERFORM cfg_track_table('extension_call_policy', 'Call rules', 'Extension call policy');
  PERFORM cfg_track_table('department_call_policy', 'Call rules', 'Department call policy');
  PERFORM cfg_track_table('rate_tables', 'Call rules', 'Rate tables');
  PERFORM cfg_track_table('rates', 'Call rules', 'Rates');
  PERFORM cfg_track_table('call_quotas', 'Call rules', 'Quotas');
  PERFORM cfg_track_table('departments', 'People', 'Departments');
  PERFORM cfg_track_table('department_members', 'People', 'Department members');
  PERFORM cfg_track_table('extension_settings', 'People', 'Extension call handling', ARRAY['manual_status', 'status_until']);
  PERFORM cfg_track_table('ring_groups', 'Phone system', 'Ring groups');
  PERFORM cfg_track_table('ring_group_members', 'Phone system', 'Ring group members');
  PERFORM cfg_track_table('paging_groups', 'Phone system', 'Paging groups');
  PERFORM cfg_track_table('paging_group_members', 'Phone system', 'Paging group members');
  PERFORM cfg_track_table('pbx_feature_settings', 'Phone system', 'Feature codes');
  PERFORM cfg_track_table('pbx_conference_rooms', 'Phone system', 'Conference rooms');
  PERFORM cfg_track_table('pbx_voicemail_policy', 'Phone system', 'Voicemail policy');
  PERFORM cfg_track_table('rec_policies', 'Phone system', 'Recording policy');
  PERFORM cfg_track_table('ivr_flows', 'IVR', 'IVR flows');
  PERFORM cfg_track_table('ivr_flow_versions', 'IVR', 'IVR flow versions');
  PERFORM cfg_track_table('ivr_schedules', 'IVR', 'Business hours');
  PERFORM cfg_track_table('ivr_prompts', 'IVR', 'Prompts');
  PERFORM cfg_track_table('ivr_numbers', 'IVR', 'IVR numbers');
  PERFORM cfg_track_table('csat_surveys', 'IVR', 'Call surveys');
  PERFORM cfg_track_table('acd_skills', 'Queues', 'Skills');
  PERFORM cfg_track_table('acd_queues', 'Queues', 'Queues');
  PERFORM cfg_track_table('acd_queue_skills', 'Queues', 'Queue skills');
  PERFORM cfg_track_table('acd_agents', 'Queues', 'Agents');
  PERFORM cfg_track_table('acd_agent_skills', 'Queues', 'Agent skills');
  PERFORM cfg_track_table('acd_queue_members', 'Queues', 'Queue members');
  PERFORM cfg_track_table('ai_agents', 'AI', 'AI agents');
  PERFORM cfg_track_table('ai_agent_versions', 'AI', 'AI agent versions', ARRAY['published_at']);
  PERFORM cfg_track_table('ai_action_permissions', 'AI', 'AI permissions');
  PERFORM cfg_track_table('ai_tenant_settings', 'AI', 'AI models');
  PERFORM cfg_track_table('insight_settings', 'AI', 'Copilot and quality settings');
  PERFORM cfg_track_table('insight_scorecards', 'AI', 'Scorecards');
  PERFORM cfg_track_table('insight_topics', 'AI', 'Topics');
  PERFORM cfg_track_table('integration_connections', 'Integrations', 'Connections', ARRAY['status']);
  PERFORM cfg_track_table('integration_user_links', 'Integrations', 'User links');
  PERFORM cfg_track_table('chn_accounts', 'Channels', 'Messaging channels', ARRAY['status']);
  PERFORM cfg_track_table('chn_chat_links', 'Channels', 'Chat links');
  PERFORM cfg_track_table('dialer_country_packs', 'Campaigns', 'Country rules');
  PERFORM cfg_track_table('rpt_settings', 'Reports', 'Report settings');
  PERFORM cfg_track_table('rpt_schedules', 'Reports', 'Scheduled reports');
  PERFORM cfg_track_table('cdr_export_settings', 'Reports', 'Call record export');
  PERFORM cfg_track_table('ops_notify_channels', 'System', 'Alert channels');
END $$;

-- Rows about people and extensions keep their history but are not exported: users and extensions are
-- created on each appliance (their ids differ), so these rows would not load on another one.
UPDATE cfg_tracked_tables SET exportable = false
 WHERE table_name IN ('acd_agents', 'acd_agent_skills', 'acd_queue_members', 'department_members',
                      'extension_call_policy', 'extension_settings', 'ring_group_members',
                      'paging_group_members', 'integration_user_links');

-- History older than 400 days goes (services/ops calls it daily).
CREATE FUNCTION cfg_purge(p_keep interval DEFAULT interval '400 days') RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n bigint;
BEGIN
  DELETE FROM cfg_changes WHERE at < now() - p_keep;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
ALTER FUNCTION cfg_purge(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION cfg_purge(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cfg_purge(interval) TO zen_app;
