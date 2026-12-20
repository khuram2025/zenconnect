-- Tamper-evident audit log and the nightly audit check (build plan P3-05, ADR 0027).
--
-- audit_log (003) stays append-only for the app (zen_app has SELECT and INSERT only). This adds:
--   * a hash chain per company (and one for platform rows, tenant_id NULL): a sealing job gives every
--     row a position (seal_seq) and row_hash = sha256(prev_hash || the row's canonical JSON), so a
--     changed, removed or inserted row breaks the chain from that point;
--   * audit_chain_heads: the last position and hash of each chain, so removing the newest rows is
--     found as well;
--   * audit_checks: the result of each check (chain verified, AI action runs without an audit row),
--     readable by the company it belongs to;
--   * functions: audit_seal (every minute), audit_verify (on demand, current company),
--     audit_check_now (on demand, current company), audit_nightly_check (all chains).
-- Rows are sealed shortly after they commit, not by a trigger, so writers never wait on a lock.
-- Someone with database superuser rights can still rewrite a whole chain; the check results carry
-- the head hash, which web-admin publishes and logs so a copy outside the database can expose that.

ALTER TABLE audit_log
  ADD COLUMN IF NOT EXISTS seal_seq  bigint,
  ADD COLUMN IF NOT EXISTS prev_hash text CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS row_hash  text CHECK (row_hash ~ '^[0-9a-f]{64}$');
COMMENT ON COLUMN audit_log.seal_seq IS 'Position in its chain (per company; platform rows form their own). NULL = not sealed yet.';
COMMENT ON COLUMN audit_log.row_hash IS 'sha256 hex of prev_hash || audit_row_canon(row). See ADR 0027.';

CREATE INDEX IF NOT EXISTS audit_log_unsealed_idx ON audit_log (id) WHERE seal_seq IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS audit_log_chain_idx
  ON audit_log ((coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)), seal_seq)
  WHERE seal_seq IS NOT NULL;
-- AI action rows by run, for the coverage check (detail.run_id is set on every write run, 072).
CREATE INDEX IF NOT EXISTS audit_log_action_run_idx ON audit_log (tenant_id, (detail ->> 'run_id'))
  WHERE action LIKE 'ai.action.%' AND detail ? 'run_id';

-- Only the sealing function writes these three columns.
GRANT UPDATE (seal_seq, prev_hash, row_hash) ON audit_log TO zen_definer;

CREATE TABLE audit_chain_heads (
  chain      text PRIMARY KEY,                  -- tenant id, or 'platform'
  tenant_id  uuid REFERENCES tenants (id) ON DELETE CASCADE,
  last_seq   bigint NOT NULL,
  last_hash  text NOT NULL CHECK (last_hash ~ '^[0-9a-f]{64}$'),
  sealed_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE audit_chain_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_chain_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_chain_heads FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON audit_chain_heads FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT ON audit_chain_heads TO zen_app;
GRANT SELECT, INSERT, UPDATE ON audit_chain_heads TO zen_definer;

CREATE TABLE audit_checks (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid REFERENCES tenants (id) ON DELETE CASCADE,   -- NULL = platform chain
  at               timestamptz NOT NULL DEFAULT now(),
  kind             text NOT NULL CHECK (kind IN ('nightly', 'on_demand')),
  ok               boolean NOT NULL,
  checked          bigint NOT NULL,      -- sealed rows verified
  unsealed         bigint NOT NULL,      -- rows not sealed yet (newer than the last seal)
  first_bad_id     bigint,               -- audit_log id where the chain first breaks
  problem          text CHECK (length(problem) <= 300),
  head_seq         bigint,
  head_hash        text CHECK (head_hash ~ '^[0-9a-f]{64}$'),
  runs_checked     bigint NOT NULL DEFAULT 0,  -- finished AI action runs in the window
  runs_missing     bigint NOT NULL DEFAULT 0,  -- ... without an audit row
  missing_run_ids  uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(missing_run_ids) <= 20)
);
CREATE INDEX audit_checks_tenant_at_idx ON audit_checks (tenant_id, at DESC);
ALTER TABLE audit_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON audit_checks FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY definer_all ON audit_checks FOR ALL TO zen_definer USING (true) WITH CHECK (true);
GRANT SELECT ON audit_checks TO zen_app;
GRANT SELECT, INSERT ON audit_checks TO zen_definer;

-- The coverage check reads which runs exist (never their results or undo data).
GRANT SELECT (tenant_id, created_at) ON integration_action_runs TO zen_definer;

-- Canonical text of a row: a JSON array, so no field can run into the next one. jsonb prints keys in a
-- fixed order; the time is microseconds since 1970, so the session time zone does not matter.
CREATE FUNCTION audit_row_canon(p_id bigint, p_tenant uuid, p_actor uuid, p_action text, p_target text,
                                p_detail jsonb, p_at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT jsonb_build_array(p_id, p_tenant, p_actor, p_action, p_target, p_detail,
                           (extract(epoch FROM p_at) * 1000000)::bigint)::text
$$;

CREATE FUNCTION audit_row_hash(p_prev text, p_canon text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$ SELECT encode(sha256(convert_to(p_prev || p_canon, 'UTF8')), 'hex') $$;

-- Seals up to p_max rows in id order and returns how many. One sealer at a time (advisory lock);
-- a second caller returns 0 at once.
CREATE FUNCTION audit_seal(p_max int DEFAULT 5000)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  r record;
  k text;
  h record;
  n int := 0;
  genesis constant text := repeat('0', 64);
  nseq bigint;
  nhash text;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('zc.audit.seal')) THEN
    RETURN 0;
  END IF;
  FOR r IN SELECT a.id, a.tenant_id, a.actor_user_id, a.action, a.target, a.detail, a.at
             FROM public.audit_log a
            WHERE a.seal_seq IS NULL
            ORDER BY a.id
            LIMIT greatest(p_max, 1)
  LOOP
    k := coalesce(r.tenant_id::text, 'platform');
    SELECT c.last_seq, c.last_hash INTO h FROM public.audit_chain_heads c WHERE c.chain = k;
    IF NOT FOUND THEN
      nseq := 1;
      nhash := public.audit_row_hash(genesis, public.audit_row_canon(r.id, r.tenant_id, r.actor_user_id, r.action, r.target, r.detail, r.at));
      UPDATE public.audit_log SET seal_seq = nseq, prev_hash = genesis, row_hash = nhash WHERE id = r.id;
      INSERT INTO public.audit_chain_heads (chain, tenant_id, last_seq, last_hash) VALUES (k, r.tenant_id, nseq, nhash);
    ELSE
      nseq := h.last_seq + 1;
      nhash := public.audit_row_hash(h.last_hash, public.audit_row_canon(r.id, r.tenant_id, r.actor_user_id, r.action, r.target, r.detail, r.at));
      UPDATE public.audit_log SET seal_seq = nseq, prev_hash = h.last_hash, row_hash = nhash WHERE id = r.id;
      UPDATE public.audit_chain_heads SET last_seq = nseq, last_hash = nhash, sealed_at = now() WHERE chain = k;
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Walks one chain from the start. Finds a changed row (hash differs), a removed or inserted row
-- (position gap or prev_hash differs) and removed newest rows (head differs).
CREATE FUNCTION audit_verify_chain(p_tenant uuid)
RETURNS TABLE (ok boolean, checked bigint, unsealed bigint, first_bad_id bigint, problem text, head_seq bigint, head_hash text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  r record;
  k text := coalesce(p_tenant::text, 'platform');
  prev text := repeat('0', 64);
  expect bigint := 1;
  calc text;
  hs bigint;
  hh text;
BEGIN
  ok := true; checked := 0; first_bad_id := NULL; problem := NULL;
  SELECT count(*) INTO unsealed FROM public.audit_log a
   WHERE a.seal_seq IS NULL AND a.tenant_id IS NOT DISTINCT FROM p_tenant;
  SELECT c.last_seq, c.last_hash INTO hs, hh FROM public.audit_chain_heads c WHERE c.chain = k;
  head_seq := hs; head_hash := hh;
  FOR r IN SELECT a.id, a.tenant_id, a.actor_user_id, a.action, a.target, a.detail, a.at, a.seal_seq, a.prev_hash, a.row_hash
             FROM public.audit_log a
            WHERE coalesce(a.tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)
                  = coalesce(p_tenant, '00000000-0000-0000-0000-000000000000'::uuid)
              AND a.seal_seq IS NOT NULL
            ORDER BY a.seal_seq
  LOOP
    IF r.seal_seq <> expect THEN
      ok := false; first_bad_id := r.id;
      problem := format('entry %s is missing before this one', expect);
      RETURN NEXT; RETURN;
    END IF;
    calc := public.audit_row_hash(prev, public.audit_row_canon(r.id, r.tenant_id, r.actor_user_id, r.action, r.target, r.detail, r.at));
    IF r.prev_hash IS DISTINCT FROM prev OR r.row_hash IS DISTINCT FROM calc THEN
      ok := false; first_bad_id := r.id;
      problem := CASE WHEN r.prev_hash IS DISTINCT FROM prev THEN 'the link to the previous entry was changed'
                      ELSE 'this entry was changed after it was written' END;
      RETURN NEXT; RETURN;
    END IF;
    prev := r.row_hash;
    expect := expect + 1;
    checked := checked + 1;
  END LOOP;
  IF coalesce(hs, 0) <> checked OR (checked > 0 AND hh IS DISTINCT FROM prev) THEN
    ok := false;
    problem := CASE WHEN coalesce(hs, 0) > checked THEN format('the newest %s entries are missing', hs - checked)
                    ELSE 'the chain head was changed' END;
  END IF;
  RETURN NEXT;
END $$;

-- Finished AI action runs (072) created in [p_since, p_until) with no audit row that names them.
CREATE FUNCTION audit_action_coverage(p_tenant uuid, p_since timestamptz, p_until timestamptz)
RETURNS TABLE (runs bigint, missing bigint, missing_ids uuid[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  WITH r AS (
    SELECT x.id FROM public.integration_action_runs x
     WHERE x.tenant_id = p_tenant AND x.status IN ('succeeded', 'failed', 'undone')
       AND x.created_at >= p_since AND x.created_at < p_until
  ), m AS (
    SELECT r.id FROM r
     WHERE NOT EXISTS (SELECT 1 FROM public.audit_log a
                        WHERE a.tenant_id = p_tenant AND a.action LIKE 'ai.action.%' AND a.detail ? 'run_id'
                          AND a.detail ->> 'run_id' = r.id::text)
  )
  SELECT (SELECT count(*) FROM r), (SELECT count(*) FROM m),
         coalesce((SELECT array_agg(id ORDER BY id) FROM (SELECT id FROM m ORDER BY id LIMIT 20) s), '{}')
$$;

-- One check of one chain: seals what is waiting, verifies, checks AI action coverage over the run
-- retention window (runs younger than 5 minutes may still be writing their row), stores the result
-- and writes an audit row about it.
CREATE FUNCTION audit_run_check(p_tenant uuid, p_kind text)
RETURNS audit_checks
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  v record;
  c record;
  out public.audit_checks;
BEGIN
  PERFORM public.audit_seal(100000);
  SELECT * INTO v FROM public.audit_verify_chain(p_tenant);
  IF p_tenant IS NULL THEN
    SELECT 0::bigint AS runs, 0::bigint AS missing, '{}'::uuid[] AS missing_ids INTO c;
  ELSE
    SELECT * INTO c FROM public.audit_action_coverage(p_tenant, now() - interval '8 days', now() - interval '5 minutes');
  END IF;
  INSERT INTO public.audit_checks (tenant_id, kind, ok, checked, unsealed, first_bad_id, problem, head_seq, head_hash,
                                   runs_checked, runs_missing, missing_run_ids)
  VALUES (p_tenant, p_kind, v.ok AND c.missing = 0, v.checked, v.unsealed, v.first_bad_id,
          coalesce(v.problem, CASE WHEN c.missing > 0 THEN format('%s AI action runs have no audit entry', c.missing) END),
          v.head_seq, v.head_hash, c.runs, c.missing, c.missing_ids)
  RETURNING * INTO out;
  INSERT INTO public.audit_log (tenant_id, action, target, detail)
  VALUES (p_tenant, CASE WHEN out.ok THEN 'audit.check.passed' ELSE 'audit.check.failed' END, 'audit/' || out.id,
          jsonb_strip_nulls(jsonb_build_object('kind', p_kind, 'checked', out.checked, 'first_bad_id', out.first_bad_id,
            'problem', out.problem, 'head_seq', out.head_seq, 'head_hash', out.head_hash,
            'runs_checked', out.runs_checked, 'runs_missing', out.runs_missing)));
  RETURN out;
END $$;

-- For the console: the current company only (app.tenant_id), never another one.
CREATE FUNCTION audit_verify()
RETURNS TABLE (ok boolean, checked bigint, unsealed bigint, first_bad_id bigint, problem text, head_seq bigint, head_hash text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.app_current_tenant() IS NULL THEN RAISE EXCEPTION 'no tenant set'; END IF;
  RETURN QUERY SELECT * FROM public.audit_verify_chain(public.app_current_tenant());
END $$;

CREATE FUNCTION audit_check_now()
RETURNS audit_checks
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.app_current_tenant() IS NULL THEN RAISE EXCEPTION 'no tenant set'; END IF;
  RETURN public.audit_run_check(public.app_current_tenant(), 'on_demand');
END $$;

-- Nightly: every company with audit rows, then the platform chain. Returns one row per chain.
CREATE FUNCTION audit_nightly_check()
RETURNS SETOF audit_checks
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE t uuid;
BEGIN
  PERFORM public.audit_seal(100000);
  FOR t IN SELECT x.id FROM public.tenants x
            WHERE EXISTS (SELECT 1 FROM public.audit_log a WHERE a.tenant_id = x.id)
               OR EXISTS (SELECT 1 FROM public.integration_action_runs r WHERE r.tenant_id = x.id)
            ORDER BY x.id
  LOOP
    RETURN NEXT public.audit_run_check(t, 'nightly');
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.audit_log a WHERE a.tenant_id IS NULL) THEN
    RETURN NEXT public.audit_run_check(NULL, 'nightly');
  END IF;
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['audit_seal(int)', 'audit_verify_chain(uuid)', 'audit_action_coverage(uuid, timestamptz, timestamptz)',
                           'audit_run_check(uuid, text)', 'audit_verify()', 'audit_check_now()', 'audit_nightly_check()']
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO zen_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION audit_seal(int), audit_verify(), audit_check_now(), audit_nightly_check() TO zen_app;
GRANT EXECUTE ON FUNCTION audit_row_canon(bigint, uuid, uuid, text, text, jsonb, timestamptz), audit_row_hash(text, text) TO zen_app, zen_definer;
