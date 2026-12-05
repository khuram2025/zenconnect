-- 018: shared business-hours schedules (weekly hours, holidays, override switch) and uploaded IVR
-- prompt recordings, plus ivr_published_flow() for the call runtime.
-- Owner: services/ivr-studio. Format: services/ivr-studio/docs/flow-format.md ("Schedules").
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002 (tenants), 004 (ivr_flows)
-- and 008 (zen_pbx_provisioner).

-- A schedule several flows (and later queues) can share. A flow points at one with
-- schedules.<name>.ref = id; hours, holidays and the override then come from here at call time,
-- so closing for a holiday or flipping the override needs no republish.
CREATE TABLE ivr_schedules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description  text CHECK (length(description) <= 500),
  timezone     text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  -- [{days: [mon..sun], open: "HH:MM", close: "HH:MM"}]
  weekly       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(weekly) = 'array'),
  -- [{name, date, end_date?, recurring?: "yearly", hours?: [{open, close}]}]
  holidays     jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(holidays) = 'array'),
  -- {mode: open|closed|holiday, until?, reason?, set_by?, set_at?} or NULL
  override     jsonb CHECK (override IS NULL OR (jsonb_typeof(override) = 'object'
                                                 AND override->>'mode' IN ('open', 'closed', 'holiday'))),
  created_by   text NOT NULL,
  updated_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);

-- Recorded prompts. A prompt's `audio.<lang>` in a flow is `name`; the runtime plays the row with
-- that name and language. WAV, 16-bit PCM mono, 8 or 16 kHz (the console converts uploads).
CREATE TABLE ivr_prompts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  language     text NOT NULL CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  description  text CHECK (length(description) <= 500),
  audio        bytea NOT NULL CHECK (octet_length(audio) BETWEEN 44 AND 5242880),
  sample_rate  integer NOT NULL CHECK (sample_rate IN (8000, 16000)),
  duration_ms  integer NOT NULL CHECK (duration_ms >= 0),
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_by   text NOT NULL,
  updated_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, language)
);

ALTER TABLE ivr_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_schedules FORCE  ROW LEVEL SECURITY;
ALTER TABLE ivr_prompts   ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_prompts   FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON ivr_schedules FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON ivr_prompts FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON ivr_schedules, ivr_prompts TO zen_app;

-- The PBX side (pbx-provisioner as zen_pbx_provisioner) renders every tenant's published flows for
-- the runtime, so it reads across tenants (like 014 does for DIDs), read only.
CREATE POLICY pbx_provisioner_read ON ivr_flows         FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON ivr_flow_versions FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON ivr_schedules     FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY pbx_provisioner_read ON ivr_prompts       FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON ivr_flows, ivr_flow_versions, ivr_schedules, ivr_prompts TO zen_pbx_provisioner;

-- A shared schedule as a flow schedule object (zenconnect.ivr/v1).
CREATE FUNCTION ivr_schedule_doc(s ivr_schedules) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
           'timezone', s.timezone,
           'weekly', s.weekly,
           'holidays', s.holidays,
           'override', CASE WHEN s.override IS NULL THEN NULL
                            ELSE s.override - 'set_by' - 'set_at' END,
           'ref', s.id::text,
           'ref_name', s.name))
$$;

-- The published version of a flow, ready to run: every schedules.<name> with a `ref` is replaced
-- by the shared schedule's current contents, and `prompts` lists the recordings the flow uses
-- ({name, language, sha256}; a missing recording is left out, so the runtime falls back to text).
-- NULL when the flow does not exist, is not visible to the caller, or has nothing published.
-- Runs with the caller's rights: zen_app sees its own tenant (RLS), zen_pbx_provisioner all.
CREATE FUNCTION ivr_published_flow(p_flow_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  f        record;
  def      jsonb;
  k        text;
  v        jsonb;
  s        ivr_schedules;
  prompts  jsonb;
BEGIN
  SELECT fl.tenant_id, fl.id, fl.published_version, fl.published_at, ver.definition
    INTO f
    FROM ivr_flows fl
    JOIN ivr_flow_versions ver ON ver.flow_id = fl.id AND ver.version = fl.published_version
   WHERE fl.id = p_flow_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  def := f.definition;
  IF jsonb_typeof(def->'schedules') = 'object' THEN
    FOR k, v IN SELECT key, value FROM jsonb_each(def->'schedules') LOOP
      IF jsonb_typeof(v) = 'object' AND (v->>'ref') ~ '^[0-9a-fA-F-]{36}$' THEN
        SELECT * INTO s FROM ivr_schedules WHERE id = (v->>'ref')::uuid AND tenant_id = f.tenant_id;
        IF FOUND THEN
          def := jsonb_set(def, ARRAY['schedules', k], ivr_schedule_doc(s));
        END IF;
      END IF;
    END LOOP;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'language', p.language, 'sha256', p.sha256)
                            ORDER BY p.name, p.language), '[]'::jsonb)
    INTO prompts
    FROM ivr_prompts p
   WHERE p.tenant_id = f.tenant_id
     AND (p.language, p.name) IN (
           SELECT a.key, a.value #>> '{}'
             FROM jsonb_path_query(def, 'lax $.nodes[*].prompt.audio ? (@.type() == "object")') AS m(obj),
                  jsonb_each(m.obj) AS a
           UNION
           SELECT a.key, a.value #>> '{}'
             FROM jsonb_path_query(def, 'lax $.nodes[*].retry_prompt.audio ? (@.type() == "object")') AS m(obj),
                  jsonb_each(m.obj) AS a);

  RETURN jsonb_build_object(
    'tenant_id', f.tenant_id,
    'flow_id', f.id,
    'version', f.published_version,
    'published_at', f.published_at,
    'definition', def,
    'prompts', prompts);
END $$;

GRANT EXECUTE ON FUNCTION ivr_schedule_doc(ivr_schedules) TO zen_app, zen_pbx_provisioner;
GRANT EXECUTE ON FUNCTION ivr_published_flow(uuid) TO zen_app, zen_pbx_provisioner;
