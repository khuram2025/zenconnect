-- 097: settings history no longer blocks deleting a company.
-- Deleting a company cascades to its tracked settings rows; cfg_capture() (094) then tried to record each
-- deleted row in cfg_changes for a company that no longer exists, and the foreign key to tenants refused it,
-- so the whole DELETE failed. A delete whose company is gone is not recorded (cfg_changes rows of that
-- company are removed by the same cascade). Same function otherwise.

CREATE OR REPLACE FUNCTION cfg_capture() RETURNS trigger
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
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM tenants WHERE id = (r ->> 'tenant_id')::uuid) THEN
    RETURN NULL;     -- the company itself is being deleted: its history goes with it (097)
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
