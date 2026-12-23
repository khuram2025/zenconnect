-- 152: call records PostgreSQL refused are loaded later (services/cdr-recovery).
--
-- FreeSWITCH (mod_cdr_pg_csv) writes one row per call and, when the INSERT fails, appends the statement to a file.
-- services/cdr-recovery reads that file and hands each row to cdr_recover(). A call has one row, so its call_uuid
-- decides: a row that is already there is never written again, also when the first INSERT did arrive and only its
-- answer was lost, or when the same file is given twice.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_cdr_recovery') THEN
    -- Owner of cdr_recover() only: no login, no other table.
    CREATE ROLE zen_cdr_recovery NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_cdr_recovery;
GRANT SELECT, INSERT ON cdrs TO zen_cdr_recovery;
CREATE POLICY cdr_recovery ON cdrs FOR ALL TO zen_cdr_recovery USING (true) WITH CHECK (true);

-- p_row: column name -> value as text, as FreeSWITCH wrote them. Returns 'loaded', or 'present' when the call
-- already has its row. The triggers of cdrs (pricing, export) run as for any new row.
CREATE FUNCTION cdr_recover(p_row jsonb) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v_call uuid := (p_row ->> 'call_uuid')::uuid;
  v_bad  text;
  v_cols text;
BEGIN
  IF v_call IS NULL THEN
    RAISE EXCEPTION 'the row has no call_uuid' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT string_agg(k, ', ') INTO v_bad FROM jsonb_object_keys(p_row) k
   WHERE k IN ('id', 'inserted_at') OR NOT EXISTS (
     SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.cdrs'::regclass AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'not a column of cdrs: %', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cdr_recover:' || v_call, 0));
  IF EXISTS (SELECT 1 FROM cdrs WHERE call_uuid = v_call) THEN
    RETURN 'present';
  END IF;
  SELECT string_agg(quote_ident(k), ', ') INTO v_cols FROM jsonb_object_keys(p_row) k;
  EXECUTE format('INSERT INTO cdrs (%s) SELECT %s FROM jsonb_populate_record(NULL::cdrs, $1)', v_cols, v_cols) USING p_row;
  RETURN 'loaded';
END $$;
ALTER FUNCTION cdr_recover(jsonb) OWNER TO zen_cdr_recovery;
REVOKE ALL ON FUNCTION cdr_recover(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cdr_recover(jsonb) TO zen_cdr;
