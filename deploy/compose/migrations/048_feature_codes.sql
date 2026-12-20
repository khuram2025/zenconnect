-- 048: per-company feature codes ("dial codes"), with a 3CX-compatible profile for 3CX migrations.
-- A company keeps today's ZenConnect codes (*98, *99<ext>, *70/70xx, **<ext>, *8, 0) unless it has a
-- pbx_feature_settings row. profile '3cx' switches to the 3CX set (6666 voicemail, *4<ext>, *0<slot>/
-- *1<slot> park, *20*<ext> pickup, *3 status, *62/*63 queues, *5 hide caller ID, <number>**<code>
-- billing code, *77*<ext> hot desking); "codes" overrides single features ({key: "code"} or {key: null}
-- to turn one off). Every write is checked by pbx_feature_codes_check(): format, two codes that a
-- dialled string could match both, and digit codes that are already a number of the company
-- (extension, ring/paging group, queue, IVR number, system number, emergency number). The other way
-- round, a new extension/group/queue/IVR number that equals a digit feature code is refused
-- (pbx_feature_number_guard). Contract: services/pbx-provisioner/docs/feature-codes.md.
-- Owners: web-admin writes settings (zen_app, RLS); pbx-provisioner renders pbx_feature_codes_v;
-- pbx-control (as zen_pbx_provisioner) changes status (*3) and hot-desk sessions (*77*).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 003, 005 (zen_definer),
-- 006, 008, 020, 023, 034; uses 044's ivr_numbers when that table exists.

-- ------------------------------------------------------------------------------------ catalogue
-- kind -> what follows the code in the dialled string (pbx_feature_arg_re):
--   exact      nothing                         voicemail_access, operator, pickup_group, acd_login/out, park_auto
--   ext        an extension (3-6 digits)       voicemail_deposit, pickup_directed
--   slot       one digit 0-9                   park_slot, unpark_slot
--   status     nothing or one digit            status (*3 then 0-9; without a digit the phone is asked)
--   number     a number to call                hide_caller_id
--   hotdesk    nothing (log out) or extension  hotdesk
--   separator  <number><code><billing digits>  billing_code
CREATE FUNCTION pbx_feature_catalogue()
RETURNS TABLE (key text, kind text, zenconnect text, threecx text, label text)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  VALUES
    ('voicemail_access',  'exact',     '*98',  '6666', 'Listen to your own voicemail'),
    ('voicemail_deposit', 'ext',       '*99',  '*4',   'Leave a voicemail for an extension: code + extension'),
    ('operator',          'exact',     '0',    '0',    'Operator: your department receptionist, else the company operator'),
    ('pickup_group',      'exact',     '*8',   '*8',   'Pick up a call ringing in your department'),
    ('pickup_directed',   'ext',       '**',   '*20*', 'Pick up a call ringing at an extension: code + extension'),
    ('park_auto',         'exact',     '*70',  NULL,   'Park in the next free orbit 7001-7099 (retrieve by dialling the orbit)'),
    ('park_slot',         'slot',      NULL,   '*0',   'Park the call in a slot: code + slot 0-9'),
    ('unpark_slot',       'slot',      NULL,   '*1',   'Take a parked call back: code + slot 0-9'),
    ('status',            'status',    NULL,   '*3',   'Change your status: code + status digit'),
    ('acd_login',         'exact',     NULL,   '*62',  'Log in to your queues'),
    ('acd_logout',        'exact',     NULL,   '*63',  'Log out of your queues'),
    ('hide_caller_id',    'number',    NULL,   '*5',   'Call without showing your number: code + number'),
    ('billing_code',      'separator', NULL,   '**',   'Bill a call to a code: number + code + billing code'),
    ('hotdesk',           'hotdesk',   NULL,   '*77*', 'Hot desking: code + extension to log in (asks for the voicemail PIN), code alone to log out')
$$;

-- What may follow the code (PostgreSQL ARE; the dial plan uses the same expressions).
CREATE FUNCTION pbx_feature_arg_re(p_kind text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE p_kind
    WHEN 'exact'   THEN ''
    WHEN 'ext'     THEN '[0-9]{3,6}'
    WHEN 'slot'    THEN '[0-9]'
    WHEN 'status'  THEN '[0-9]?'
    WHEN 'number'  THEN '[+0-9][0-9*]{1,40}'
    WHEN 'hotdesk' THEN '(?:[0-9]{3,6})?'
  END
$$;

-- Allowed spelling of a code. Only voicemail_access and operator may be plain digits (3CX's 999/6666
-- and 0); every other code starts with * so it can never shadow a number. # is never used: phones
-- treat it as "send". A billing separator is one to three stars between the number and the code.
CREATE FUNCTION pbx_feature_code_format_ok(p_key text, p_kind text, p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p_kind = 'separator' THEN p_code ~ '^\*{1,3}$'
    WHEN p_key IN ('voicemail_access', 'operator') THEN p_code ~ '^(\*[0-9*]{1,7}|[0-9]{1,6})$'
    ELSE p_code ~ '^\*[0-9*]{1,7}$'
  END
$$;

CREATE FUNCTION pbx_feature_full_re(p_kind text, p_code text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT '^' || replace(p_code, '*', '\*') || '(?:' || pbx_feature_arg_re(p_kind) || ')$'
$$;

-- A dialled string that both codes match, or NULL. All argument classes are made of digits (stars only
-- after a digit), so testing the longer code followed by 0..42 zeros finds every overlap.
CREATE FUNCTION pbx_feature_overlap(k1 text, c1 text, k2 text, c2 text) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  longer text;
  s text;
BEGIN
  IF length(c1) >= length(c2) THEN
    IF left(c1, length(c2)) <> c2 THEN RETURN NULL; END IF;
    longer := c1;
  ELSE
    IF left(c2, length(c1)) <> c1 THEN RETURN NULL; END IF;
    longer := c2;
  END IF;
  FOR n IN 0..42 LOOP
    s := longer || repeat('0', n);
    IF s ~ pbx_feature_full_re(k1, c1) AND s ~ pbx_feature_full_re(k2, c2) THEN
      RETURN s;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- 3CX status digits (*30 available, *31 away, ...) -> extension_settings.manual_status (023).
CREATE FUNCTION pbx_feature_status_map_default() RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT '{"0": "available", "1": "away", "2": "dnd", "3": "away", "4": "out_of_office", "9": "auto"}'::jsonb
$$;

-- ------------------------------------------------------------------------------------ settings
CREATE TABLE pbx_feature_settings (
  tenant_id          uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  -- the code set the company starts from
  profile            text NOT NULL DEFAULT 'zenconnect' CHECK (profile IN ('zenconnect', '3cx')),
  -- per-feature overrides on top of the profile: {"voicemail_access": "999", "hide_caller_id": null}
  codes              jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(codes) = 'object'),
  -- where the operator code goes for callers outside a department with a receptionist (033);
  -- an extension or ring group number of the company; NULL = only department receptionists
  operator_extension text CHECK (operator_extension ~ '^[0-9]{3,6}$'),
  -- status digits after the status code: {"0": "available", ...}; merged over the default map
  status_map         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(status_map) = 'object'),
  version            integer NOT NULL DEFAULT 1,
  updated_by         uuid,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE pbx_feature_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_feature_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_feature_settings FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY pbx_provisioner_read ON pbx_feature_settings FOR SELECT TO zen_pbx_provisioner USING (true);
CREATE POLICY definer_read ON pbx_feature_settings FOR SELECT TO zen_definer USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON pbx_feature_settings TO zen_app;
GRANT SELECT ON pbx_feature_settings TO zen_pbx_provisioner, zen_definer;

-- Effective codes for a profile + overrides (no table access): one row per catalogue feature,
-- code NULL = off.
CREATE FUNCTION pbx_feature_codes_resolve(p_profile text, p_codes jsonb)
RETURNS TABLE (key text, kind text, code text)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT c.key, c.kind,
         CASE WHEN coalesce(p_codes, '{}'::jsonb) ? c.key THEN p_codes ->> c.key
              WHEN p_profile = '3cx' THEN c.threecx
              ELSE c.zenconnect END
  FROM pbx_feature_catalogue() c
$$;

-- Every company's effective codes (a company without a row has the ZenConnect set). The reader's own
-- RLS applies: zen_app sees its company, the phone system every company.
CREATE VIEW pbx_feature_codes_v WITH (security_invoker = true) AS
  SELECT t.id AS tenant_id, coalesce(s.profile, 'zenconnect') AS profile, r.key, r.kind, r.code,
         s.operator_extension, pbx_feature_status_map_default() || coalesce(s.status_map, '{}'::jsonb) AS status_map,
         coalesce(s.version, 0) AS version
  FROM tenants t
  LEFT JOIN pbx_feature_settings s ON s.tenant_id = t.id
  CROSS JOIN LATERAL pbx_feature_codes_resolve(coalesce(s.profile, 'zenconnect'), s.codes) r;
GRANT SELECT ON pbx_feature_codes_v TO zen_app, zen_pbx_provisioner;

-- Numbers the phone system answers by itself (render.py): echo, hold, conference rooms, queues, and
-- the park orbits while park_auto is on.
CREATE FUNCTION pbx_system_number(p_num text, p_park_auto boolean) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p_num IN ('9196') THEN 'the echo test'
    WHEN p_num IN ('9300') THEN 'the hold number'
    WHEN p_num ~ '^30[0-9]{2}$' THEN 'a conference room (30xx)'
    WHEN p_num ~ '^80[0-9]{2}$' THEN 'a queue or IVR number (8000-8099)'
    WHEN p_park_auto AND p_num ~ '^70[0-9]{2}$' THEN 'a park orbit (70xx)'
  END
$$;

-- Emergency numbers of the company (020: tenant_dialing.emergency_numbers, else the defaults render.py
-- uses: UAE 999/998/997/112, elsewhere 112/911), plus 999/112/911 always: a code must never take one.
CREATE FUNCTION pbx_emergency_numbers(p_tenant uuid) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT ARRAY(SELECT DISTINCT x FROM unnest(
    coalesce((SELECT CASE WHEN d.emergency_numbers IS NOT NULL AND cardinality(d.emergency_numbers) > 0
                          THEN d.emergency_numbers
                          WHEN d.country_code = '971' THEN ARRAY['999', '998', '997', '112']
                          ELSE ARRAY['112', '911'] END
              FROM tenant_dialing d WHERE d.tenant_id = p_tenant), ARRAY['112', '911'])
    || ARRAY['999', '112', '911']) AS x)
$$;

-- What a number of the company is (extension, ring group, paging group, queue, IVR number), or NULL.
-- Caller's rights (RLS): zen_app sees its own company.
CREATE FUNCTION pbx_number_owner(p_tenant uuid, p_num text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  hit text;
BEGIN
  SELECT 'extension ' || username INTO hit FROM sip_subscribers WHERE tenant_id = p_tenant AND username = p_num LIMIT 1;
  IF hit IS NOT NULL THEN RETURN hit; END IF;
  SELECT 'ring group ' || name INTO hit FROM ring_groups WHERE tenant_id = p_tenant AND number = p_num LIMIT 1;
  IF hit IS NOT NULL THEN RETURN hit; END IF;
  SELECT 'paging group ' || name INTO hit FROM paging_groups WHERE tenant_id = p_tenant AND number = p_num LIMIT 1;
  IF hit IS NOT NULL THEN RETURN hit; END IF;
  SELECT 'queue ' || display_name INTO hit FROM acd_queues WHERE tenant_id = p_tenant AND number = p_num LIMIT 1;
  IF hit IS NOT NULL THEN RETURN hit; END IF;
  IF to_regclass('public.ivr_numbers') IS NOT NULL THEN  -- 044 (IVR numbers), when installed
    EXECUTE 'SELECT ''IVR number '' || number FROM ivr_numbers WHERE tenant_id = $1 AND number = $2 LIMIT 1'
      INTO hit USING p_tenant, p_num;
  END IF;
  RETURN hit;
END;
$$;
GRANT EXECUTE ON FUNCTION pbx_number_owner(uuid, text) TO zen_app;

-- Problems with a proposed configuration (empty = fine). Runs with the caller's rights: web-admin
-- (zen_app, its own company under RLS) uses it for "check" before saving, and the table trigger below
-- refuses a write that has any. problem codes: unknown_feature, bad_code, overlap, number_in_use,
-- system_number, emergency_number, unknown_operator, bad_status_map.
CREATE FUNCTION pbx_feature_codes_check(p_tenant uuid, p_profile text, p_codes jsonb,
                                        p_operator text, p_status_map jsonb)
RETURNS TABLE (key text, code text, problem text, detail text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r record;
  o record;
  k text;
  clean jsonb;
  fc jsonb := '[]'::jsonb;   -- well-formed, enabled codes: [{key, kind, code}]
  park_auto boolean;
  sysn text;
  s text;
  hit text;
BEGIN
  IF p_profile IS NULL OR p_profile NOT IN ('zenconnect', '3cx') THEN
    key := 'profile'; code := p_profile; problem := 'bad_code'; detail := 'profile must be zenconnect or 3cx';
    RETURN NEXT;
    RETURN;
  END IF;
  IF jsonb_typeof(coalesce(p_codes, '{}'::jsonb)) <> 'object' THEN
    key := 'codes'; code := NULL; problem := 'bad_code'; detail := 'codes must be an object';
    RETURN NEXT;
    RETURN;
  END IF;
  FOR k IN SELECT jsonb_object_keys(coalesce(p_codes, '{}'::jsonb)) LOOP
    IF NOT EXISTS (SELECT 1 FROM pbx_feature_catalogue() c WHERE c.key = k) THEN
      key := k; code := NULL; problem := 'unknown_feature'; detail := 'no such feature';
      RETURN NEXT;
    ELSIF jsonb_typeof(p_codes -> k) NOT IN ('string', 'null') THEN
      key := k; code := NULL; problem := 'bad_code'; detail := 'a code is a string, or null to turn the feature off';
      RETURN NEXT;
    END IF;
  END LOOP;
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) INTO clean
    FROM jsonb_each(coalesce(p_codes, '{}'::jsonb)) e WHERE jsonb_typeof(e.value) IN ('string', 'null');

  FOR r IN SELECT x.* FROM pbx_feature_codes_resolve(p_profile, clean) x WHERE x.code IS NOT NULL ORDER BY x.key LOOP
    IF pbx_feature_code_format_ok(r.key, r.kind, r.code) THEN
      fc := fc || jsonb_build_object('key', r.key, 'kind', r.kind, 'code', r.code);
    ELSE
      key := r.key; code := r.code; problem := 'bad_code';
      detail := CASE WHEN r.kind = 'separator' THEN 'one to three stars, e.g. **'
                     WHEN r.key IN ('voicemail_access', 'operator') THEN 'digits (up to 6) or * followed by up to 7 digits or stars'
                     ELSE '* followed by 1-7 digits or stars, e.g. *62' END;
      RETURN NEXT;
    END IF;
  END LOOP;
  park_auto := fc @> '[{"key": "park_auto"}]'::jsonb;

  -- two codes a dialled string could match both
  FOR r IN SELECT x.key, x.kind, x.code FROM jsonb_to_recordset(fc) AS x(key text, kind text, code text)
            WHERE x.kind <> 'separator' ORDER BY x.key LOOP
    FOR o IN SELECT x.key, x.kind, x.code FROM jsonb_to_recordset(fc) AS x(key text, kind text, code text)
              WHERE x.kind <> 'separator' AND x.key > r.key ORDER BY x.key LOOP
      s := pbx_feature_overlap(r.kind, r.code, o.kind, o.code);
      IF s IS NOT NULL THEN
        key := o.key; code := o.code; problem := 'overlap';
        detail := format('%s (%s) and %s (%s) both match %s', r.key, r.code, o.key, o.code, s);
        RETURN NEXT;
      END IF;
    END LOOP;
    -- *99<extension> stays the phone system's own voicemail target (IVR, ring groups, transfers use it)
    IF NOT (r.key = 'voicemail_deposit' AND r.code = '*99') THEN
      s := pbx_feature_overlap(r.kind, r.code, 'ext', '*99');
      IF s IS NOT NULL THEN
        key := r.key; code := r.code; problem := 'system_number';
        detail := format('%s matches %s, which the phone system keeps for voicemail transfers (*99 + extension)', r.code, s);
        RETURN NEXT;
      END IF;
    END IF;
  END LOOP;

  -- digit codes must not be a number of the company, a system number or an emergency number
  FOR r IN SELECT x.key, x.kind, x.code FROM jsonb_to_recordset(fc) AS x(key text, kind text, code text)
            WHERE x.code ~ '^[0-9]+$' ORDER BY x.key LOOP
    sysn := pbx_system_number(r.code, park_auto);
    IF sysn IS NOT NULL THEN
      key := r.key; code := r.code; problem := 'system_number'; detail := r.code || ' is ' || sysn;
      RETURN NEXT;
      CONTINUE;
    END IF;
    IF r.code = ANY (pbx_emergency_numbers(p_tenant)) THEN
      key := r.key; code := r.code; problem := 'emergency_number'; detail := r.code || ' is an emergency number';
      RETURN NEXT;
      CONTINUE;
    END IF;
    hit := pbx_number_owner(p_tenant, r.code);
    IF hit IS NOT NULL THEN
      key := r.key; code := r.code; problem := 'number_in_use'; detail := r.code || ' is ' || hit;
      RETURN NEXT;
    END IF;
  END LOOP;

  IF p_operator IS NOT NULL THEN
    hit := pbx_number_owner(p_tenant, p_operator);
    IF p_operator !~ '^[0-9]{3,6}$' OR hit IS NULL OR (hit NOT LIKE 'extension %' AND hit NOT LIKE 'ring group %') THEN
      key := 'operator_extension'; code := p_operator; problem := 'unknown_operator';
      detail := 'the operator must be an extension or ring group of the company';
      RETURN NEXT;
    END IF;
  END IF;

  IF jsonb_typeof(coalesce(p_status_map, '{}'::jsonb)) <> 'object' THEN
    key := 'status_map'; code := NULL; problem := 'bad_status_map'; detail := 'status_map must be an object';
    RETURN NEXT;
  ELSE
    FOR k IN SELECT jsonb_object_keys(coalesce(p_status_map, '{}'::jsonb)) LOOP
      IF k !~ '^[0-9]$' OR coalesce(p_status_map ->> k, '') NOT IN ('auto', 'available', 'away', 'dnd', 'out_of_office') THEN
        key := 'status_map'; code := k; problem := 'bad_status_map';
        detail := 'keys are one digit; values auto, available, away, dnd or out_of_office';
        RETURN NEXT;
      END IF;
    END LOOP;
  END IF;
END;
$$;
GRANT EXECUTE ON FUNCTION pbx_feature_codes_check(uuid, text, jsonb, text, jsonb) TO zen_app;


-- Refuse a settings row with problems (SQLSTATE 23514, constraint pbx_feature_codes_valid; the
-- message lists the problems as key:problem, the detail as JSON).
CREATE FUNCTION pbx_feature_settings_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  probs jsonb;
BEGIN
  -- one writer at a time per company between numbers and feature codes (pbx_feature_number_guard)
  PERFORM pg_advisory_xact_lock(hashtextextended('zc_feature_codes:' || NEW.tenant_id::text, 0));
  SELECT jsonb_agg(jsonb_build_object('key', c.key, 'code', c.code, 'problem', c.problem, 'detail', c.detail))
    INTO probs
    FROM pbx_feature_codes_check(NEW.tenant_id, NEW.profile, NEW.codes, NEW.operator_extension, NEW.status_map) c;
  IF probs IS NOT NULL THEN
    RAISE EXCEPTION 'feature codes refused: %',
      (SELECT string_agg((p ->> 'key') || ':' || (p ->> 'problem'), ', ') FROM jsonb_array_elements(probs) p)
      USING ERRCODE = '23514', CONSTRAINT = 'pbx_feature_codes_valid', DETAIL = probs::text;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.version := OLD.version + 1;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER pbx_feature_settings_guard BEFORE INSERT OR UPDATE ON pbx_feature_settings
  FOR EACH ROW EXECUTE FUNCTION pbx_feature_settings_guard();

-- The other direction: a new or renumbered extension / group / queue / IVR number that equals a digit
-- feature code of its company is refused (SQLSTATE 23505, constraint zc_feature_code_number, same
-- class as 044's zc_dial_number_unique). Runs as zen_definer: the writer may not read the settings.
CREATE FUNCTION pbx_feature_number_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  num text;
  hit text;
BEGIN
  IF TG_TABLE_NAME = 'sip_subscribers' THEN
    num := NEW.username;
  ELSE
    num := NEW.number;
  END IF;
  IF num IS NULL OR num !~ '^[0-9]+$' THEN
    RETURN NEW;
  END IF;
  -- one writer at a time per company between numbers and feature codes (same lock as the settings guard)
  PERFORM pg_advisory_xact_lock(hashtextextended('zc_feature_codes:' || NEW.tenant_id::text, 0));
  SELECT r.key INTO hit
    FROM pbx_feature_settings s CROSS JOIN LATERAL pbx_feature_codes_resolve(s.profile, s.codes) r
   WHERE s.tenant_id = NEW.tenant_id AND r.code = num LIMIT 1;
  IF hit IS NULL AND NOT EXISTS (SELECT 1 FROM pbx_feature_settings s WHERE s.tenant_id = NEW.tenant_id) THEN
    SELECT r.key INTO hit FROM pbx_feature_codes_resolve('zenconnect', '{}'::jsonb) r WHERE r.code = num LIMIT 1;
  END IF;
  IF hit IS NOT NULL THEN
    RAISE EXCEPTION 'number % is the % feature code of this company', num, hit
      USING ERRCODE = '23505', CONSTRAINT = 'zc_feature_code_number';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION pbx_feature_number_guard() OWNER TO zen_definer;

CREATE TRIGGER pbx_feature_number_guard BEFORE INSERT OR UPDATE OF username, tenant_id ON sip_subscribers
  FOR EACH ROW EXECUTE FUNCTION pbx_feature_number_guard();
CREATE TRIGGER pbx_feature_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON ring_groups
  FOR EACH ROW EXECUTE FUNCTION pbx_feature_number_guard();
CREATE TRIGGER pbx_feature_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON paging_groups
  FOR EACH ROW EXECUTE FUNCTION pbx_feature_number_guard();
CREATE TRIGGER pbx_feature_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON acd_queues
  FOR EACH ROW EXECUTE FUNCTION pbx_feature_number_guard();
DO $$
BEGIN
  IF to_regclass('public.ivr_numbers') IS NOT NULL THEN
    EXECUTE 'CREATE TRIGGER pbx_feature_number_guard BEFORE INSERT OR UPDATE OF number, tenant_id ON ivr_numbers
             FOR EACH ROW EXECUTE FUNCTION pbx_feature_number_guard()';
  END IF;
END;
$$;
