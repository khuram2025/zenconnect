-- 044: dialable IVR numbers (3CX-style migration). Any free four-digit number can run a published IVR
-- flow, including numbers inside the ACD queue range 8000-8099, so IVRs and queues can share that range
-- the way they did on 3CX. Contract: docs/ivr-numbers.md. Owner: services/ivr-studio (API), rendered by
-- services/pbx-provisioner, run by services/pbx-control (ivr.py).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002 (tenants, sip_subscribers),
-- 004 (ivr_flows), 006 (acd_queues), 008 (zen_pbx_provisioner), 018 (ivr_published_flow), 020
-- (tenant_dialing) and 034 (ring_groups, paging_groups).

-- One row per dialable number. Dialling it (from a phone, a DID or rule that transfers to it, a queue
-- overflow, a transfer node of another flow) runs flow_id from start_node (NULL = the flow's start) in
-- language (NULL = the flow's default_language). A submenu of a 3CX IVR tree can be its own number by
-- pointing at the node of that menu in the same flow.
CREATE TABLE ivr_numbers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  number             text NOT NULL CHECK (number ~ '^[0-9]{4}$'),
  flow_id            uuid NOT NULL,
  start_node         text CHECK (start_node ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
  language           text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  name               text CHECK (length(name) BETWEEN 1 AND 120),
  enabled            boolean NOT NULL DEFAULT true,
  -- Per-number schedule override: while active, every {schedule, is} condition of calls that came in on
  -- this number sees `mode`, whatever the flow's schedules say. {mode, from?, until?, reason?, set_by?,
  -- set_at?}; active when (from absent or now >= from) and (until absent or now < until).
  schedule_override  jsonb CHECK (schedule_override IS NULL OR (jsonb_typeof(schedule_override) = 'object'
                                  AND schedule_override->>'mode' IN ('open', 'closed', 'holiday'))),
  created_by         text NOT NULL,
  updated_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  -- a flow with numbers cannot be deleted (ivr-studio answers 409 number_in_use)
  FOREIGN KEY (tenant_id, flow_id) REFERENCES ivr_flows (tenant_id, id)  -- NO ACTION: checked at statement end, so a tenant delete still cascades
);
CREATE INDEX ivr_numbers_flow ON ivr_numbers (flow_id);

ALTER TABLE ivr_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_numbers FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ivr_numbers FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ivr_numbers TO zen_app;
CREATE POLICY pbx_provisioner_read ON ivr_numbers FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON ivr_numbers TO zen_pbx_provisioner;

-- ---------------------------------------------------------------------------------------------------
-- One number space per tenant (as on 3CX): an IVR number, an ACD queue number, an extension, a ring group
-- and a paging group never share a number, and IVR numbers stay off the dial plan's fixed numbers
-- (30xx conference, 70xx park, 9196 echo, 9300 hold) and the tenant's emergency numbers.
-- What else already uses p_number in p_tenant; NULL = free. The writer's own table is skipped: each of these
-- tables has its own UNIQUE number constraint, which also lets upserts (INSERT ... ON CONFLICT, e.g.
-- provision.py) through. Reads across RLS as its owner; callable only by the trigger below (no grants).
CREATE FUNCTION zc_dial_number_owner(p_tenant uuid, p_number text, p_kind text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    (SELECT 'extension' FROM sip_subscribers s
      WHERE p_kind <> 'extension' AND s.tenant_id = p_tenant AND s.username = p_number LIMIT 1),
    (SELECT 'queue' FROM acd_queues q
      WHERE p_kind <> 'queue' AND q.tenant_id = p_tenant AND q.number = p_number LIMIT 1),
    (SELECT 'ivr' FROM ivr_numbers i
      WHERE p_kind <> 'ivr' AND i.tenant_id = p_tenant AND i.number = p_number LIMIT 1),
    (SELECT 'ring_group' FROM ring_groups g
      WHERE p_kind <> 'ring_group' AND g.tenant_id = p_tenant AND g.number = p_number LIMIT 1),
    (SELECT 'paging_group' FROM paging_groups g
      WHERE p_kind <> 'paging_group' AND g.tenant_id = p_tenant AND g.number = p_number LIMIT 1))
$$;
REVOKE ALL ON FUNCTION zc_dial_number_owner(uuid, text, text) FROM PUBLIC;

CREATE FUNCTION zc_dial_number_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  kind   text := TG_ARGV[0];
  num    text;
  owner  text;
BEGIN
  num := to_jsonb(NEW)->>(CASE kind WHEN 'extension' THEN 'username' ELSE 'number' END);
  IF num IS NULL THEN
    RETURN NEW;  -- a queue without voice has no number
  END IF;
  -- writers of the same number in two tables wait for each other (no two-table race)
  PERFORM pg_advisory_xact_lock(hashtextextended('zc_dial_number:' || NEW.tenant_id::text || ':' || num, 0));
  IF kind = 'ivr' THEN
    IF num ~ '^(30[0-9]{2}|70[0-9]{2}|9196|9300)$' THEN
      RAISE EXCEPTION 'number % is reserved by the phone system (30xx conference, 70xx park, 9196, 9300)', num
        USING ERRCODE = 'check_violation', CONSTRAINT = 'zc_dial_number_reserved';
    END IF;
    IF EXISTS (SELECT 1 FROM tenant_dialing d WHERE d.tenant_id = NEW.tenant_id AND num = ANY (d.emergency_numbers)) THEN
      RAISE EXCEPTION 'number % is an emergency number of this company', num
        USING ERRCODE = 'check_violation', CONSTRAINT = 'zc_dial_number_reserved';
    END IF;
  END IF;
  owner := zc_dial_number_owner(NEW.tenant_id, num, kind);
  IF owner IS NOT NULL THEN
    RAISE EXCEPTION 'number % is already used by a % of this company', num, replace(owner, '_', ' ')
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'zc_dial_number_unique', DETAIL = owner;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION zc_dial_number_guard() FROM PUBLIC;

-- Checked on new writes only: numbers that already clash stay as they are (pbx-provisioner logs them;
-- the dial plan order in docs/ivr-numbers.md decides who answers).
CREATE TRIGGER zc_dial_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON ivr_numbers
  FOR EACH ROW EXECUTE FUNCTION zc_dial_number_guard('ivr');
CREATE TRIGGER zc_dial_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON acd_queues
  FOR EACH ROW EXECUTE FUNCTION zc_dial_number_guard('queue');
CREATE TRIGGER zc_dial_number_guard BEFORE INSERT OR UPDATE OF username, tenant_id ON sip_subscribers
  FOR EACH ROW EXECUTE FUNCTION zc_dial_number_guard('extension');
CREATE TRIGGER zc_dial_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON ring_groups
  FOR EACH ROW EXECUTE FUNCTION zc_dial_number_guard('ring_group');
CREATE TRIGGER zc_dial_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON paging_groups
  FOR EACH ROW EXECUTE FUNCTION zc_dial_number_guard('paging_group');

-- ---------------------------------------------------------------------------------------------------
-- ivr_published_flow (018) listed only the recordings of nodes' prompt and retry_prompt. Menus now also
-- have no_input_prompt and invalid_prompt (docs/flow-format.md), so every prompt object of a node counts.
CREATE OR REPLACE FUNCTION ivr_published_flow(p_flow_id uuid) RETURNS jsonb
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
             FROM jsonb_path_query(def, 'lax $.nodes[*].*.audio ? (@.type() == "object")') AS m(obj),
                  jsonb_each(m.obj) AS a
            WHERE jsonb_typeof(a.value) = 'string');

  RETURN jsonb_build_object(
    'tenant_id', f.tenant_id,
    'flow_id', f.id,
    'version', f.published_version,
    'published_at', f.published_at,
    'definition', def,
    'prompts', prompts);
END $$;
