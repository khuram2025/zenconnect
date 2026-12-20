-- 063: two more call statuses, lunch and business_trip (3CX's *33 / *34), next to available, away, dnd
-- and out_of_office (023). Nothing changes for a company until it uses them: the default status map
-- (048: *33 away, *34 out_of_office) stays, and a company opts in with status_map {"3": "lunch",
-- "4": "business_trip"} (any digit may take them), or by giving an extension one of the statuses.
--   * lunch behaves like available unless the extension has its own lunch rule (forwarding.lunch is
--     merged over forwarding.available; greeting lunch, else available, else default).
--   * business_trip behaves like out_of_office the same way (forwarding.out_of_office, greeting
--     out_of_office).
-- after_hours_status keeps its three values. Contract: services/pbx-provisioner/docs/feature-codes.md and
-- services/web-admin/docs/user-settings.md. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 023, 024, 048, 049.

-- Every status an extension can be in for calls ('auto' = follow team chat, not a status of its own).
CREATE FUNCTION pbx_call_statuses() RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY['available', 'away', 'dnd', 'out_of_office', 'lunch', 'business_trip']
$$;

-- The status each new status falls back to for rules and greetings it has none of its own for.
CREATE FUNCTION pbx_call_status_base(p_status text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE p_status WHEN 'lunch' THEN 'available' WHEN 'business_trip' THEN 'out_of_office' ELSE p_status END
$$;

-- --------------------------------------------------------------------------- extension status (023)
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'extension_settings'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%manual_status%' LOOP
    EXECUTE format('ALTER TABLE extension_settings DROP CONSTRAINT %I', c);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'voicemail_greetings'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%kind%' LOOP
    EXECUTE format('ALTER TABLE voicemail_greetings DROP CONSTRAINT %I', c);
  END LOOP;
END;
$$;
ALTER TABLE extension_settings ADD CONSTRAINT extension_settings_manual_status_check
  CHECK (manual_status IN ('auto', 'available', 'away', 'dnd', 'out_of_office', 'lunch', 'business_trip'));

-- --------------------------------------------------------------------------- greetings (024)
ALTER TABLE voicemail_greetings ADD CONSTRAINT voicemail_greetings_kind_check
  CHECK (kind IN ('default', 'available', 'away', 'dnd', 'out_of_office', 'lunch', 'business_trip', 'busy'));

-- --------------------------------------------------------------------------- status codes (048, 049)
-- Same functions as before; only the list of statuses a status digit may set is longer.
CREATE OR REPLACE FUNCTION pbx_feature_codes_check(p_tenant uuid, p_profile text, p_codes jsonb,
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
      IF k !~ '^[0-9]$' OR coalesce(p_status_map ->> k, '') <> ALL (pbx_call_statuses() || 'auto'::text) THEN
        key := 'status_map'; code := k; problem := 'bad_status_map';
        detail := 'keys are one digit; values auto, available, away, dnd, out_of_office, lunch or business_trip';
        RETURN NEXT;
      END IF;
    END LOOP;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION pbx_feature_set_status(p_tenant uuid, p_ext text, p_status text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  sid bigint;
  v integer;
BEGIN
  IF p_status IS NULL OR p_status <> ALL (pbx_call_statuses() || 'auto'::text) THEN
    RAISE EXCEPTION 'unknown status %', p_status USING ERRCODE = '22023';
  END IF;
  SELECT id INTO sid FROM sip_subscribers WHERE tenant_id = p_tenant AND username = p_ext;
  IF sid IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO extension_settings AS x (subscriber_id, tenant_id, manual_status, status_until)
  VALUES (sid, p_tenant, p_status, NULL)
  ON CONFLICT (subscriber_id) DO UPDATE
    SET manual_status = EXCLUDED.manual_status, status_until = NULL, version = x.version + 1, updated_at = now()
  RETURNING x.version INTO v;
  RETURN v;
END;
$$;
