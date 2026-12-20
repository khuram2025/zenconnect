-- Leftover scan (phase6c, P6-06): every text, JSON and text-array column of every table, inside one company,
-- searched for a phone number (its last nine digits, whatever the separators), an email address and a name.
-- psql -v tid=<company uuid> -v phone=+15550194321 -v email=pat.erase@example.test -v name='Pat Erase'
-- Prints one line per column that still holds them: "<table>.<column> <rows>". Tables kept on purpose are
-- listed with "kept": the do-not-call list, call block lists and the append-only audit log.
\set ON_ERROR_STOP on
\o /dev/null
SELECT set_config('zc.tid', :'tid', false), set_config('zc.phone', :'phone', false), set_config('zc.email', lower(:'email'), false),
       set_config('zc.name', lower(:'name'), false);
CREATE TEMP TABLE IF NOT EXISTS privacy_hits (tbl text, col text, n bigint, kept boolean);
TRUNCATE privacy_hits;
\o
DO $$
DECLARE
  tid   uuid := current_setting('zc.tid')::uuid;
  d     text := ltrim(regexp_replace(current_setting('zc.phone'), '[^0-9]', '', 'g'), '0');
  pat   text;
  em    text := current_setting('zc.email');
  nm    text := current_setting('zc.name');
  r     record;
  n     bigint;
  scoped boolean;
BEGIN
  -- "550194321" -> "5[ ().-]{0,2}5[ ().-]{0,2}0..." so "(555) 019-4321" and "+1 555 0194321" both match.
  pat := regexp_replace(right(d, 9), '([0-9])(?!$)', '\1[ ().-]{0,2}', 'g');
  FOR r IN
    SELECT c.table_name AS t, c.column_name AS col
    FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public' AND tb.table_type = 'BASE TABLE'
      AND (c.data_type IN ('text', 'character varying', 'jsonb', 'json') OR (c.data_type = 'ARRAY' AND c.udt_name = '_text'))
      AND c.table_name NOT IN ('schema_migrations', 'privacy_requests')
    ORDER BY 1, 2
  LOOP
    scoped := EXISTS (SELECT 1 FROM information_schema.columns x
                      WHERE x.table_schema = 'public' AND x.table_name = r.t AND x.column_name = 'tenant_id');
    EXECUTE format('SELECT count(*) FROM %I WHERE %s (%I::text ~ $1 OR strpos(lower(%I::text), $2) > 0 OR strpos(lower(%I::text), $4) > 0)',
                   r.t, CASE WHEN scoped THEN 'tenant_id = $3 AND' ELSE '' END, r.col, r.col, r.col)
      INTO n USING pat, em, tid, nm;
    IF n > 0 THEN
      INSERT INTO privacy_hits VALUES (r.t, r.col, n, r.t IN ('dialer_dnc', 'call_number_lists', 'audit_log'));
    END IF;
  END LOOP;
END $$;
SELECT tbl || '.' || col || ' ' || n || CASE WHEN kept THEN ' kept' ELSE '' END AS hit FROM privacy_hits ORDER BY kept, tbl, col;
