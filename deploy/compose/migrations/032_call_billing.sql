-- 032: rates, cost per call, quotas, blocks, alerts and the shared policy check.
-- Rate tables price outside calls by the longest matching destination prefix; a trigger on cdrs prices
-- each answered outside call as FreeSWITCH writes it, adds it to running totals per extension, department
-- and company, checks quotas and the fraud guard, and raises alerts and blocks. pg_notify('zc_call_policy')
-- tells web-admin, which publishes zc.<tid>.callpolicy.alert and zc.<tid>.pbx.routing.updated (the dial
-- plan renders active blocks). call_policy_check() answers "may extension X dial number Y, how, and at what
-- price" for the console's test tool, with the same rules the dial plan renders.
-- Owners: web-admin writes rates, quotas and manual blocks (zen_app); everything else is written by the
-- trigger (zen_call_policy). pbx-provisioner reads active blocks.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 014, 020, 030 and 031.

-- --------------------------------------------------------------------------- CDR columns
-- Set by the dial plan (cdr_pg_csv fields zc_dial, zc_caller_ext, zc_call_class, zc_trunk_id).
-- trunk_id may already exist (028, trunk health).
ALTER TABLE cdrs ADD COLUMN IF NOT EXISTS dialed_e164 text;
ALTER TABLE cdrs ADD COLUMN IF NOT EXISTS caller_extension text;
ALTER TABLE cdrs ADD COLUMN IF NOT EXISTS call_class text;
ALTER TABLE cdrs ADD COLUMN IF NOT EXISTS trunk_id uuid;

-- --------------------------------------------------------------------------- rates
CREATE TABLE rate_tables (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  currency     text NOT NULL DEFAULT 'AED' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Used for trunks without a table of their own.
  is_default   boolean NOT NULL DEFAULT false,
  description  text CHECK (length(description) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);
CREATE UNIQUE INDEX rate_tables_default_key ON rate_tables (tenant_id) WHERE is_default;

CREATE TABLE rates (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  rate_table_id      uuid NOT NULL,
  -- +E.164 destination prefix; the longest match decides. '+' alone = everything else.
  prefix             text NOT NULL CHECK (prefix ~ '^\+[0-9]{0,14}$'),
  description        text CHECK (length(description) <= 120),
  per_minute         numeric(12, 5) NOT NULL CHECK (per_minute >= 0),
  connection_fee     numeric(12, 5) NOT NULL DEFAULT 0 CHECK (connection_fee >= 0),
  -- Billing increments in seconds: the first block, then each next block (60/60 = per minute,
  -- 1/1 = per second, 30/6 = first 30 s then every 6 s).
  first_increment    integer NOT NULL DEFAULT 60 CHECK (first_increment BETWEEN 1 AND 3600),
  next_increment     integer NOT NULL DEFAULT 60 CHECK (next_increment BETWEEN 1 AND 3600),
  -- Calls shorter than this are billed as this long.
  min_seconds        integer NOT NULL DEFAULT 0 CHECK (min_seconds BETWEEN 0 AND 3600),
  UNIQUE (rate_table_id, prefix),
  FOREIGN KEY (tenant_id, rate_table_id) REFERENCES rate_tables (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE trunk_rates (
  trunk_id       uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  rate_table_id  uuid NOT NULL,
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, rate_table_id) REFERENCES rate_tables (tenant_id, id) ON DELETE CASCADE
);

-- --------------------------------------------------------------------------- quotas
CREATE TABLE call_quotas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  enabled       boolean NOT NULL DEFAULT true,
  -- company: subject_id ''; department: departments.id; extension: the extension number.
  subject_type  text NOT NULL CHECK (subject_type IN ('company', 'department', 'extension')),
  subject_id    text NOT NULL DEFAULT '',
  period        text NOT NULL CHECK (period IN ('day', 'month')),
  max_cost      numeric(14, 4) CHECK (max_cost > 0),
  max_minutes   integer CHECK (max_minutes > 0),
  -- Classes that count; empty = every outside class.
  classes       text[] NOT NULL DEFAULT '{}'
                CHECK (call_classes_ok(classes)),
  -- Alert when use reaches this share, and again at 100%.
  warn_percent  integer NOT NULL DEFAULT 80 CHECK (warn_percent BETWEEN 1 AND 99),
  -- alert = alerts only; block = at 100% the subject's outside calls (in classes) stop until the
  -- period ends or an admin lifts the block.
  action        text NOT NULL DEFAULT 'block' CHECK (action IN ('alert', 'block')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  CONSTRAINT call_quotas_limit_required CHECK (max_cost IS NOT NULL OR max_minutes IS NOT NULL),
  CONSTRAINT call_quotas_subject CHECK ((subject_type = 'company') = (subject_id = '')
                                       AND (subject_type <> 'extension' OR subject_id ~ '^[0-9]{2,6}$')
                                       AND (subject_type <> 'department' OR subject_id ~ '^[0-9a-f-]{36}$'))
);
CREATE INDEX call_quotas_subject_idx ON call_quotas (tenant_id, subject_type, subject_id);

-- --------------------------------------------------------------------------- charges and totals
CREATE TABLE call_charges (
  cdr_id          bigint PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  call_uuid       uuid NOT NULL,
  start_stamp     timestamptz NOT NULL,
  extension       text,
  dialed_e164     text NOT NULL,
  call_class      text NOT NULL,
  trunk_id        uuid,
  rate_table_id   uuid,
  rate_id         uuid,
  rate_prefix     text,
  billsec         integer NOT NULL,
  billed_seconds  integer NOT NULL,
  -- NULL = no rate matched (shown as "no rate" so an admin can add one).
  cost            numeric(14, 4),
  currency        text NOT NULL
);
CREATE INDEX call_charges_tenant_start_idx ON call_charges (tenant_id, start_stamp);
CREATE INDEX call_charges_call_idx ON call_charges (call_uuid);

-- Running totals per subject (company '' / department uuid / extension), period and class.
CREATE TABLE call_usage (
  tenant_id     uuid NOT NULL,
  subject_type  text NOT NULL CHECK (subject_type IN ('company', 'department', 'extension')),
  subject_id    text NOT NULL,
  period        text NOT NULL CHECK (period IN ('day', 'month')),
  period_start  date NOT NULL,
  call_class    text NOT NULL,
  calls         integer NOT NULL DEFAULT 0,
  seconds       bigint NOT NULL DEFAULT 0,
  cost          numeric(16, 4) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_type, subject_id, period, period_start, call_class)
);

-- --------------------------------------------------------------------------- blocks and alerts
CREATE TABLE call_policy_blocks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  subject_type  text NOT NULL CHECK (subject_type IN ('company', 'department', 'extension')),
  subject_id    text NOT NULL DEFAULT '',
  -- Outside classes stopped; empty = every outside class. Emergency and internal calls never stop.
  classes       text[] NOT NULL DEFAULT '{}'
                CHECK (call_classes_ok(classes)),
  reason        text NOT NULL CHECK (reason IN ('quota', 'fraud', 'manual')),
  quota_id      uuid,
  message       text NOT NULL CHECK (length(message) BETWEEN 1 AND 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- NULL = until lifted.
  until         timestamptz,
  lifted_at     timestamptz,
  lifted_by     text,
  FOREIGN KEY (tenant_id, quota_id) REFERENCES call_quotas (tenant_id, id) ON DELETE SET NULL (quota_id)
);
CREATE INDEX call_policy_blocks_active_idx ON call_policy_blocks (tenant_id) WHERE lifted_at IS NULL;
-- one quota block per quota and period end
CREATE UNIQUE INDEX call_policy_blocks_quota_key ON call_policy_blocks (quota_id, until) WHERE quota_id IS NOT NULL;

CREATE TABLE call_policy_alerts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('quota_warning', 'quota_reached', 'fraud_intl_rate', 'fraud_intl_cost',
                                                 'fraud_high_risk', 'blocked', 'unblocked')),
  subject_type     text CHECK (subject_type IN ('company', 'department', 'extension')),
  subject_id       text,
  quota_id         uuid,
  -- Deduplication: one alert per kind, quota/subject and window (period start, hour, ...).
  dedupe_key       text NOT NULL,
  message          text NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  data             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- Set by web-admin once e-mailed / published.
  notified_at      timestamptz,
  acknowledged_at  timestamptz,
  acknowledged_by  text,
  UNIQUE (tenant_id, kind, dedupe_key)
);
CREATE INDEX call_policy_alerts_tenant_idx ON call_policy_alerts (tenant_id, created_at DESC);

-- --------------------------------------------------------------------------- security
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rate_tables', 'rates', 'trunk_rates', 'call_quotas', 'call_charges', 'call_usage',
                           'call_policy_blocks', 'call_policy_alerts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('CREATE POLICY call_policy_all ON %I FOR ALL TO zen_call_policy USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_call_policy', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_tables, rates, trunk_rates, call_quotas TO zen_app;
GRANT SELECT ON call_charges, call_usage TO zen_app;
GRANT SELECT, INSERT, UPDATE ON call_policy_blocks, call_policy_alerts TO zen_app;
CREATE POLICY pbx_provisioner_read ON call_policy_blocks FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON call_policy_blocks TO zen_pbx_provisioner;
CREATE POLICY pbx_provisioner_read ON trunk_rates FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT ON trunk_rates TO zen_pbx_provisioner;

-- --------------------------------------------------------------------------- matching helpers
-- 3CX-style tokens (030 call_rule_tokens_ok). Empty list = match.
CREATE FUNCTION call_prefix_match(tokens text[], num text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT cardinality(tokens) = 0 OR EXISTS (
    SELECT 1 FROM unnest(tokens) t
     WHERE CASE WHEN t ~ '^[0-9]+-[0-9]+$'
                THEN substr(num, 1, length(split_part(t, '-', 1))) ~ '^[0-9]+$'
                     AND substr(num, 1, length(split_part(t, '-', 1))) BETWEEN split_part(t, '-', 1) AND split_part(t, '-', 2)
                ELSE left(num, length(t)) = t END)
$$;

CREATE FUNCTION call_length_match(tokens text[], num text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT cardinality(tokens) = 0 OR EXISTS (
    SELECT 1 FROM unnest(tokens) t
     WHERE length(ltrim(num, '+')) BETWEEN split_part(t, '-', 1)::int
                                     AND coalesce(nullif(split_part(t, '-', 2), ''), split_part(t, '-', 1))::int)
$$;

CREATE FUNCTION call_ext_match(tokens text[], ext text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT ext IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(tokens) t
     WHERE CASE WHEN t ~ '-' THEN length(ext) = length(split_part(t, '-', 1))
                                  AND ext BETWEEN split_part(t, '-', 1) AND split_part(t, '-', 2)
                ELSE ext = t END)
$$;

-- '+9715*' style pattern (030 call_number_lists, inbound caller patterns).
CREATE FUNCTION call_pattern_match(pattern text, num text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN right(pattern, 1) = '*' THEN left(num, length(pattern) - 1) = left(pattern, -1)
              ELSE num = pattern END
$$;
GRANT EXECUTE ON FUNCTION call_prefix_match(text[], text), call_length_match(text[], text), call_ext_match(text[], text),
  call_pattern_match(text, text) TO zen_app, zen_pbx_provisioner, zen_call_policy;

-- What a user dialled, as +E.164 by the company's dialling rules (020), after taking off a trunk
-- prefix (014). NULL = not an outside number.
CREATE FUNCTION normalize_dialed(p_tenant uuid, p_raw text, p_strip_trunk_prefix boolean DEFAULT true) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  d tenant_dialing%ROWTYPE;
  n text;
  cands text[] := ARRAY[p_raw];
  pre text;
BEGIN
  IF p_raw IS NULL THEN RETURN NULL; END IF;
  IF p_raw ~ '^\+[1-9][0-9]{6,14}$' THEN RETURN p_raw; END IF;
  IF p_strip_trunk_prefix THEN
    FOR pre IN SELECT outbound_prefix FROM sip_trunks
                WHERE tenant_id = p_tenant AND enabled AND outbound_prefix IS NOT NULL
                ORDER BY length(outbound_prefix) DESC LOOP
      IF left(p_raw, length(pre)) = pre THEN cands := cands || substr(p_raw, length(pre) + 1); END IF;
    END LOOP;
  END IF;
  SELECT * INTO d FROM tenant_dialing WHERE tenant_id = p_tenant;
  FOREACH n IN ARRAY cands LOOP
    IF n ~ '^\+[1-9][0-9]{6,14}$' THEN RETURN n; END IF;
    IF n ~ ('^' || coalesce(d.international_prefix, '00') || '[1-9][0-9]{6,14}$') THEN
      RETURN '+' || substr(n, length(coalesce(d.international_prefix, '00')) + 1);
    END IF;
    IF d.tenant_id IS NOT NULL THEN
      IF d.national_prefix <> '' AND n ~ ('^' || d.national_prefix || '[1-9][0-9]{4,13}$') THEN
        RETURN '+' || d.country_code || substr(n, length(d.national_prefix) + 1);
      END IF;
      IF n ~ ('^' || d.country_code || '[1-9][0-9]{5,12}$') THEN RETURN '+' || n; END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
ALTER FUNCTION normalize_dialed(uuid, text, boolean) OWNER TO zen_call_policy;

-- The rate for a number on a trunk (the trunk's table, else the company default).
CREATE FUNCTION rate_lookup(p_tenant uuid, p_trunk uuid, p_e164 text)
RETURNS TABLE (rate_table_id uuid, rate_id uuid, prefix text, per_minute numeric, connection_fee numeric,
               first_increment integer, next_increment integer, min_seconds integer, currency text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  WITH tbl AS (
    SELECT coalesce((SELECT tr.rate_table_id FROM trunk_rates tr WHERE tr.trunk_id = p_trunk AND tr.tenant_id = p_tenant),
                    (SELECT t.id FROM rate_tables t WHERE t.tenant_id = p_tenant AND t.is_default)) AS id)
  SELECT r.rate_table_id, r.id, r.prefix, r.per_minute, r.connection_fee, r.first_increment, r.next_increment,
         r.min_seconds, t.currency
    FROM tbl JOIN rates r ON r.rate_table_id = tbl.id JOIN rate_tables t ON t.id = r.rate_table_id
   WHERE r.tenant_id = p_tenant AND left(p_e164, length(r.prefix)) = r.prefix
   ORDER BY length(r.prefix) DESC LIMIT 1
$$;
ALTER FUNCTION rate_lookup(uuid, uuid, text) OWNER TO zen_call_policy;

-- Seconds billed for a call of p_billsec seconds.
CREATE FUNCTION call_billed_seconds(p_billsec integer, p_first integer, p_next integer, p_min integer) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN p_billsec <= 0 THEN 0
              WHEN greatest(p_billsec, p_min) <= p_first THEN p_first
              ELSE p_first + (ceil((greatest(p_billsec, p_min) - p_first)::numeric / p_next) * p_next)::int END
$$;
GRANT EXECUTE ON FUNCTION call_billed_seconds(integer, integer, integer, integer) TO zen_app, zen_call_policy;

-- Departments of an extension (none before 033 exists).
CREATE FUNCTION call_departments_of(p_tenant uuid, p_ext text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v uuid[];
BEGIN
  IF p_ext IS NULL OR to_regclass('public.department_members') IS NULL THEN RETURN '{}'; END IF;
  EXECUTE 'SELECT coalesce(array_agg(DISTINCT m.department_id), ''{}'') FROM department_members m
             JOIN web_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
             JOIN sip_subscribers s ON s.id = u.sip_subscriber_id AND s.tenant_id = m.tenant_id
            WHERE m.tenant_id = $1 AND s.username = $2' INTO v USING p_tenant, p_ext;
  RETURN v;
END $$;
ALTER FUNCTION call_departments_of(uuid, text) OWNER TO zen_call_policy;

-- Active blocks that stop p_class for an extension (its own, its departments', the company's).
CREATE FUNCTION call_active_block(p_tenant uuid, p_ext text, p_class text) RETURNS call_policy_blocks
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT b.* FROM call_policy_blocks b
   WHERE b.tenant_id = p_tenant AND b.lifted_at IS NULL AND (b.until IS NULL OR b.until > now())
     AND (cardinality(b.classes) = 0 OR p_class = ANY (b.classes))
     AND (b.subject_type = 'company'
          OR (b.subject_type = 'extension' AND b.subject_id = p_ext)
          OR (b.subject_type = 'department' AND b.subject_id::uuid = ANY (call_departments_of(p_tenant, p_ext))))
   ORDER BY b.created_at LIMIT 1
$$;
ALTER FUNCTION call_active_block(uuid, text, text) OWNER TO zen_call_policy;

-- --------------------------------------------------------------------------- the policy check
-- May extension p_ext (NULL = a forwarded outside caller) dial p_dialed, and how? Same order as the
-- dial plan: emergency, extension, outbound number lists, outbound rule, class and profile, blocks.
-- {allow, reason, emergency?, e164, class, rule_id, rule_name, routes:[{position, trunk_id, trunk_name,
--  number}], profile_id, profile_name, max_seconds, max_concurrent, rate:{prefix, per_minute, ...}, block}
CREATE FUNCTION call_policy_check(p_tenant uuid, p_ext text, p_dialed text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  d tenant_dialing%ROWTYPE;
  v_e164 text;
  v_class text;
  r outbound_rules%ROWTYPE;
  v_rule_found boolean := false;
  v_routes jsonb := '[]';
  v_first_trunk uuid;
  v_prof call_permission_profiles%ROWTYPE;
  v_pid uuid;
  v_ext_ok boolean;
  v_allowed_list boolean := false;
  b call_policy_blocks%ROWTYPE;
  rt record;
  v_depts uuid[];
  v_out jsonb;
  v_digits text := regexp_replace(coalesce(p_dialed, ''), '[^0-9+*#]', '', 'g');
BEGIN
  IF p_tenant IS NULL OR v_digits = '' THEN
    RETURN jsonb_build_object('allow', false, 'reason', 'empty_number');
  END IF;
  SELECT * INTO d FROM tenant_dialing WHERE tenant_id = p_tenant;
  -- 1. emergency
  IF v_digits = ANY (coalesce(d.emergency_numbers,
        CASE WHEN d.country_code = '971' THEN ARRAY['999', '998', '997', '112'] ELSE ARRAY['112', '911'] END)) THEN
    RETURN jsonb_build_object('allow', true, 'reason', 'emergency', 'emergency', true, 'class', 'emergency',
                              'e164', v_digits, 'routes', '[]'::jsonb);
  END IF;
  -- 2. internal
  IF EXISTS (SELECT 1 FROM sip_subscribers WHERE tenant_id = p_tenant AND username = v_digits) THEN
    RETURN jsonb_build_object('allow', true, 'reason', 'internal', 'class', 'internal', 'e164', NULL, 'routes', '[]'::jsonb);
  END IF;
  v_depts := call_departments_of(p_tenant, p_ext);
  -- 3. outbound rule: first enabled match by priority
  FOR r IN SELECT * FROM outbound_rules WHERE tenant_id = p_tenant AND enabled ORDER BY priority, name LOOP
    DECLARE
      m text := CASE WHEN r.match_on = 'e164' THEN normalize_dialed(p_tenant, v_digits, false) ELSE v_digits END;
    BEGIN
      CONTINUE WHEN m IS NULL;
      CONTINUE WHEN NOT call_prefix_match(r.prefixes, m) OR NOT call_length_match(r.lengths, m);
      CONTINUE WHEN (cardinality(r.from_extensions) > 0 OR cardinality(r.from_department_ids) > 0)
                AND NOT (call_ext_match(r.from_extensions, p_ext) OR r.from_department_ids && v_depts);
      v_rule_found := true;
      IF r.action = 'block' THEN
        RETURN jsonb_build_object('allow', false, 'reason', 'rule_block', 'rule_id', r.id, 'rule_name', r.name,
                                  'message', r.block_message);
      END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'position', rr.position, 'trunk_id', rr.trunk_id, 'trunk_name', t.name, 'trunk_enabled', t.enabled,
               'number', rr.prepend || substr(m, rr.strip + 1), 'caller_id', rr.caller_id) ORDER BY rr.position), '[]'),
             (array_agg(rr.trunk_id ORDER BY rr.position))[1]
        INTO v_routes, v_first_trunk
        FROM outbound_rule_routes rr JOIN sip_trunks t ON t.id = rr.trunk_id
       WHERE rr.rule_id = r.id;
      -- the number for classes and rates: the route's number when it is E.164, else the dialled one
      v_e164 := normalize_dialed(p_tenant, v_digits, false);
      IF v_e164 IS NULL AND jsonb_array_length(v_routes) > 0 THEN
        v_e164 := normalize_dialed(p_tenant, v_routes->0->>'number', false);
      END IF;
      EXIT;
    END;
  END LOOP;
  IF NOT v_rule_found THEN
    IF EXISTS (SELECT 1 FROM outbound_rules WHERE tenant_id = p_tenant AND enabled) THEN
      RETURN jsonb_build_object('allow', false, 'reason', 'no_rule');
    END IF;
    -- no rules at all: 014/020 routing (prefix trunk, else default trunk)
    SELECT t.id, t.name, t.outbound_prefix INTO rt FROM sip_trunks t
     WHERE t.tenant_id = p_tenant AND t.enabled AND t.outbound_prefix IS NOT NULL AND left(v_digits, length(t.outbound_prefix)) = t.outbound_prefix
     ORDER BY length(t.outbound_prefix) DESC LIMIT 1;
    IF rt.id IS NULL THEN
      SELECT t.id, t.name, ''::text AS outbound_prefix INTO rt FROM sip_trunks t WHERE t.tenant_id = p_tenant AND t.enabled AND t.is_default_outbound;
    END IF;
    IF rt.id IS NULL THEN
      RETURN jsonb_build_object('allow', false, 'reason', 'no_route');
    END IF;
    v_e164 := normalize_dialed(p_tenant, substr(v_digits, length(rt.outbound_prefix) + 1), false);
    v_first_trunk := rt.id;
    v_routes := jsonb_build_array(jsonb_build_object('position', 1, 'trunk_id', rt.id, 'trunk_name', rt.name,
                                                      'trunk_enabled', true, 'number', v_e164));
  END IF;
  IF v_e164 IS NULL THEN
    RETURN jsonb_build_object('allow', false, 'reason', 'address_incomplete', 'routes', v_routes);
  END IF;
  v_class := classify_number(p_tenant, v_e164);
  v_out := jsonb_build_object('e164', v_e164, 'class', v_class, 'rule_id', r.id, 'rule_name', r.name, 'routes', v_routes);
  SELECT to_jsonb(x) INTO rt FROM (SELECT * FROM rate_lookup(p_tenant, v_first_trunk, v_e164)) x;
  v_out := v_out || jsonb_build_object('rate', (SELECT to_jsonb(x) FROM rate_lookup(p_tenant, v_first_trunk, v_e164) x));
  -- 4. number lists
  IF EXISTS (SELECT 1 FROM call_number_lists WHERE tenant_id = p_tenant AND direction = 'out' AND kind = 'block'
               AND (expires_at IS NULL OR expires_at > now()) AND call_pattern_match(pattern, v_e164)) THEN
    RETURN v_out || jsonb_build_object('allow', false, 'reason', 'number_blocked');
  END IF;
  v_allowed_list := EXISTS (SELECT 1 FROM call_number_lists WHERE tenant_id = p_tenant AND direction = 'out' AND kind = 'allow'
                              AND (expires_at IS NULL OR expires_at > now()) AND call_pattern_match(pattern, v_e164));
  -- 5. profile
  v_pid := call_profile_for(p_tenant, p_ext);
  SELECT * INTO v_prof FROM call_permission_profiles WHERE id = v_pid;
  v_out := v_out || jsonb_build_object('profile_id', v_prof.id, 'profile_name', v_prof.name,
                                       'max_seconds', v_prof.max_call_seconds, 'max_concurrent', v_prof.max_concurrent,
                                       'number_allow_listed', v_allowed_list);
  SELECT coalesce(es.external_calls, true) INTO v_ext_ok FROM sip_subscribers s
    LEFT JOIN extension_settings es ON es.subscriber_id = s.id WHERE s.tenant_id = p_tenant AND s.username = p_ext;
  IF p_ext IS NOT NULL AND v_ext_ok IS FALSE AND NOT v_allowed_list THEN
    RETURN v_out || jsonb_build_object('allow', false, 'reason', 'external_calls_off');
  END IF;
  IF NOT v_allowed_list AND NOT (v_class = ANY (coalesce(v_prof.allowed_classes,
        ARRAY['local', 'national', 'mobile', 'tollfree', 'international']))) THEN
    RETURN v_out || jsonb_build_object('allow', false, 'reason', 'class_not_allowed');
  END IF;
  -- 6. blocks
  b := call_active_block(p_tenant, p_ext, v_class);
  IF b.id IS NOT NULL THEN
    RETURN v_out || jsonb_build_object('allow', false, 'reason', 'blocked_' || b.reason,
                                       'block', jsonb_build_object('id', b.id, 'message', b.message, 'until', b.until));
  END IF;
  RETURN v_out || jsonb_build_object('allow', true, 'reason', 'ok');
END $$;
ALTER FUNCTION call_policy_check(uuid, text, text) OWNER TO zen_call_policy;
GRANT EXECUTE ON FUNCTION call_policy_check(uuid, text, text) TO zen_app, zen_pbx_provisioner;
GRANT EXECUTE ON FUNCTION normalize_dialed(uuid, text, boolean), classify_number(uuid, text) TO zen_app, zen_pbx_provisioner;

-- --------------------------------------------------------------------------- pricing trigger
CREATE FUNCTION call_raise_alert(p_tenant uuid, p_kind text, p_stype text, p_sid text, p_quota uuid, p_key text,
                                 p_msg text, p_data jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO call_policy_alerts (tenant_id, kind, subject_type, subject_id, quota_id, dedupe_key, message, data)
  VALUES (p_tenant, p_kind, p_stype, p_sid, p_quota, p_key, left(p_msg, 500), coalesce(p_data, '{}'))
  ON CONFLICT (tenant_id, kind, dedupe_key) DO NOTHING
  RETURNING id INTO v;
  IF v IS NOT NULL THEN
    PERFORM pg_notify('zc_call_policy', jsonb_build_object('tenant_id', p_tenant, 'alert_id', v, 'kind', p_kind)::text);
  END IF;
  RETURN v;
END $$;
ALTER FUNCTION call_raise_alert(uuid, text, text, text, uuid, text, text, jsonb) OWNER TO zen_call_policy;

CREATE FUNCTION call_add_block(p_tenant uuid, p_stype text, p_sid text, p_classes text[], p_reason text, p_quota uuid,
                               p_msg text, p_until timestamptz) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v uuid;
BEGIN
  IF p_quota IS NOT NULL AND EXISTS (SELECT 1 FROM call_policy_blocks WHERE quota_id = p_quota AND until IS NOT DISTINCT FROM p_until) THEN
    RETURN NULL;  -- already blocked (or lifted by an admin) for this period
  END IF;
  IF p_quota IS NULL AND EXISTS (SELECT 1 FROM call_policy_blocks WHERE tenant_id = p_tenant AND reason = p_reason
                                   AND subject_type = p_stype AND subject_id = p_sid AND lifted_at IS NULL
                                   AND (until IS NULL OR until > now())) THEN
    RETURN NULL;
  END IF;
  INSERT INTO call_policy_blocks (tenant_id, subject_type, subject_id, classes, reason, quota_id, message, until)
  VALUES (p_tenant, p_stype, p_sid, coalesce(p_classes, '{}'), p_reason, p_quota, left(p_msg, 300), p_until)
  RETURNING id INTO v;
  PERFORM pg_notify('zc_call_policy', jsonb_build_object('tenant_id', p_tenant, 'block_id', v, 'kind', 'blocked')::text);
  RETURN v;
END $$;
ALTER FUNCTION call_add_block(uuid, text, text, text[], text, uuid, text, timestamptz) OWNER TO zen_call_policy;

-- Price one CDR row and run quotas and the fraud guard. Returns the charge's cost (NULL = not an outside
-- call or no rate). Never raises: a failure is a WARNING, so FreeSWITCH's CDR insert always succeeds.
CREATE FUNCTION call_price_cdr(c cdrs) RETURNS numeric
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  s tenant_call_settings%ROWTYPE;
  v_tz text;
  v_ext text;
  v_e164 text;
  v_class text;
  v_trunk uuid := c.trunk_id;
  rt record;
  v_billed integer := 0;
  v_cost numeric;
  v_cur text;
  v_day date;
  v_month date;
  v_subjects text[][];
  sub text[];
  q call_quotas%ROWTYPE;
  v_pstart date;
  v_pend timestamptz;
  v_used_cost numeric;
  v_used_sec bigint;
  v_pct numeric;
  v_n integer;
  v_sum numeric;
  v_label text;
BEGIN
  IF c.tenant_id IS NULL OR c.billsec IS NULL OR c.billsec <= 0 THEN RETURN NULL; END IF;
  IF c.route_tag = 'emergency' OR c.call_class = 'emergency' THEN RETURN NULL; END IF;
  -- outside call? the dial plan sets dialed_e164 and caller_extension; older dial plans: guess from the
  -- caller (an extension) and the destination (not an extension, normalisable).
  v_ext := coalesce(c.caller_extension,
                    (SELECT username FROM sip_subscribers WHERE tenant_id = c.tenant_id AND username = c.caller_id_number));
  v_e164 := c.dialed_e164;
  IF v_e164 IS NULL THEN
    IF v_ext IS NULL OR c.route_tag IS NOT NULL
       OR EXISTS (SELECT 1 FROM sip_subscribers WHERE tenant_id = c.tenant_id AND username = c.destination_number) THEN
      RETURN NULL;
    END IF;
    v_e164 := normalize_dialed(c.tenant_id, c.destination_number, true);
    IF v_e164 IS NULL THEN RETURN NULL; END IF;
  END IF;
  IF v_e164 !~ '^\+[1-9][0-9]{4,14}$' THEN RETURN NULL; END IF;
  v_class := coalesce(nullif(c.call_class, ''), classify_number(c.tenant_id, v_e164));
  IF NOT call_class_ok(v_class) THEN v_class := classify_number(c.tenant_id, v_e164); END IF;

  SELECT * INTO s FROM tenant_call_settings WHERE tenant_id = c.tenant_id;
  v_tz := coalesce(s.time_zone, 'Asia/Dubai');
  v_cur := coalesce(s.currency, 'AED');
  IF v_trunk IS NULL THEN
    SELECT id INTO v_trunk FROM sip_trunks WHERE tenant_id = c.tenant_id AND enabled AND is_default_outbound;
  END IF;
  SELECT * INTO rt FROM rate_lookup(c.tenant_id, v_trunk, v_e164);
  IF rt.rate_id IS NOT NULL THEN
    v_billed := call_billed_seconds(c.billsec, rt.first_increment, rt.next_increment, rt.min_seconds);
    v_cost := round(rt.connection_fee + rt.per_minute * v_billed / 60.0, 4);
    v_cur := rt.currency;
  ELSE
    v_billed := c.billsec;
  END IF;
  INSERT INTO call_charges (cdr_id, tenant_id, call_uuid, start_stamp, extension, dialed_e164, call_class, trunk_id,
                            rate_table_id, rate_id, rate_prefix, billsec, billed_seconds, cost, currency)
  VALUES (c.id, c.tenant_id, c.call_uuid, c.start_stamp, v_ext, v_e164, v_class, v_trunk,
          rt.rate_table_id, rt.rate_id, rt.prefix, c.billsec, v_billed, v_cost, v_cur)
  ON CONFLICT (cdr_id) DO NOTHING;
  IF NOT FOUND THEN RETURN v_cost; END IF;

  -- totals: the extension, each of its departments, the company; per day and month (company time zone)
  v_day := (c.start_stamp AT TIME ZONE v_tz)::date;
  v_month := date_trunc('month', c.start_stamp AT TIME ZONE v_tz)::date;
  v_subjects := ARRAY[ARRAY['company', '']];
  IF v_ext IS NOT NULL THEN
    v_subjects := v_subjects || ARRAY[ARRAY['extension', v_ext]];
    v_subjects := v_subjects || coalesce((SELECT array_agg(ARRAY['department', x::text]) FROM unnest(call_departments_of(c.tenant_id, v_ext)) x), '{}');
  END IF;
  FOREACH sub SLICE 1 IN ARRAY v_subjects LOOP
    INSERT INTO call_usage AS u (tenant_id, subject_type, subject_id, period, period_start, call_class, calls, seconds, cost)
    VALUES (c.tenant_id, sub[1], sub[2], 'day', v_day, v_class, 1, v_billed, coalesce(v_cost, 0)),
           (c.tenant_id, sub[1], sub[2], 'month', v_month, v_class, 1, v_billed, coalesce(v_cost, 0))
    ON CONFLICT (tenant_id, subject_type, subject_id, period, period_start, call_class)
    DO UPDATE SET calls = u.calls + 1, seconds = u.seconds + EXCLUDED.seconds, cost = u.cost + EXCLUDED.cost;
  END LOOP;

  -- quotas of those subjects
  FOR q IN SELECT * FROM call_quotas qq
            WHERE qq.tenant_id = c.tenant_id AND qq.enabled
              AND (cardinality(qq.classes) = 0 OR v_class = ANY (qq.classes))
              AND EXISTS (SELECT 1 FROM unnest(v_subjects[:][1:1]) WITH ORDINALITY a(t, i)
                           WHERE a.t = qq.subject_type AND v_subjects[a.i][2] = qq.subject_id) LOOP
    v_pstart := CASE q.period WHEN 'day' THEN v_day ELSE v_month END;
    v_pend := (CASE q.period WHEN 'day' THEN v_pstart + 1 ELSE (v_pstart + interval '1 month')::date END)::timestamp AT TIME ZONE v_tz;
    SELECT coalesce(sum(cost), 0), coalesce(sum(seconds), 0) INTO v_used_cost, v_used_sec FROM call_usage
     WHERE tenant_id = c.tenant_id AND subject_type = q.subject_type AND subject_id = q.subject_id
       AND period = q.period AND period_start = v_pstart
       AND (cardinality(q.classes) = 0 OR call_class = ANY (q.classes));
    v_pct := greatest(CASE WHEN q.max_cost IS NOT NULL THEN v_used_cost * 100 / q.max_cost ELSE 0 END,
                      CASE WHEN q.max_minutes IS NOT NULL THEN v_used_sec * 100.0 / (q.max_minutes * 60) ELSE 0 END);
    v_label := q.name || ' (' || CASE q.subject_type WHEN 'company' THEN 'company'
                                   WHEN 'extension' THEN 'extension ' || q.subject_id ELSE 'department' END || ')';
    IF v_pct >= 100 THEN
      PERFORM call_raise_alert(c.tenant_id, 'quota_reached', q.subject_type, q.subject_id, q.id, q.id || '/' || v_pstart,
        'Quota ' || v_label || ' reached: ' || round(v_used_cost, 2) || ' ' || v_cur || ', ' || round(v_used_sec / 60.0) || ' min'
          || CASE WHEN q.action = 'block' THEN '. Outside calls are blocked until ' || to_char(v_pend AT TIME ZONE v_tz, 'YYYY-MM-DD HH24:MI') || '.' ELSE '.' END,
        jsonb_build_object('used_cost', v_used_cost, 'used_seconds', v_used_sec, 'max_cost', q.max_cost,
                           'max_minutes', q.max_minutes, 'period_start', v_pstart, 'percent', round(v_pct)));
      IF q.action = 'block' THEN
        PERFORM call_add_block(c.tenant_id, q.subject_type, q.subject_id, q.classes, 'quota', q.id,
                               'Quota ' || v_label || ' reached', v_pend);
      END IF;
    ELSIF v_pct >= q.warn_percent THEN
      PERFORM call_raise_alert(c.tenant_id, 'quota_warning', q.subject_type, q.subject_id, q.id, q.id || '/' || v_pstart,
        'Quota ' || v_label || ' at ' || round(v_pct) || '%: ' || round(v_used_cost, 2) || ' ' || v_cur || ', ' || round(v_used_sec / 60.0) || ' min',
        jsonb_build_object('used_cost', v_used_cost, 'used_seconds', v_used_sec, 'percent', round(v_pct), 'period_start', v_pstart));
    END IF;
  END LOOP;

  -- fraud guard
  IF v_class IN ('international', 'premium', 'high_risk') THEN
    IF v_class = 'high_risk' AND coalesce(s.fraud_high_risk_alert, true) THEN
      PERFORM call_raise_alert(c.tenant_id, 'fraud_high_risk', 'extension', v_ext, NULL, c.call_uuid::text,
        'Call to a high-risk destination ' || v_e164 || ' from ' || coalesce('extension ' || v_ext, 'a forwarded call')
          || ' (' || c.billsec || ' s)', jsonb_build_object('e164', v_e164, 'call_uuid', c.call_uuid));
    END IF;
    IF s.fraud_intl_calls_per_hour IS NOT NULL THEN
      SELECT count(*) INTO v_n FROM call_charges
       WHERE tenant_id = c.tenant_id AND call_class IN ('international', 'premium', 'high_risk')
         AND start_stamp > c.start_stamp - interval '1 hour' AND start_stamp <= c.start_stamp;
      IF v_n >= s.fraud_intl_calls_per_hour THEN
        PERFORM call_raise_alert(c.tenant_id, 'fraud_intl_rate', 'company', '', NULL,
          to_char(c.start_stamp AT TIME ZONE v_tz, 'YYYY-MM-DD HH24'),
          v_n || ' international calls in the last hour (limit ' || s.fraud_intl_calls_per_hour || ')',
          jsonb_build_object('calls', v_n, 'limit', s.fraud_intl_calls_per_hour));
        IF s.fraud_action = 'block' THEN
          PERFORM call_add_block(c.tenant_id, 'company', '', ARRAY['international', 'premium', 'high_risk'], 'fraud', NULL,
            'Fraud guard: ' || v_n || ' international calls in an hour', NULL);
        END IF;
      END IF;
    END IF;
    IF s.fraud_intl_cost_per_day IS NOT NULL THEN
      SELECT coalesce(sum(cost), 0) INTO v_sum FROM call_usage
       WHERE tenant_id = c.tenant_id AND subject_type = 'company' AND period = 'day' AND period_start = v_day
         AND call_class IN ('international', 'premium', 'high_risk');
      IF v_sum >= s.fraud_intl_cost_per_day THEN
        PERFORM call_raise_alert(c.tenant_id, 'fraud_intl_cost', 'company', '', NULL, v_day::text,
          'International spend today ' || round(v_sum, 2) || ' ' || v_cur || ' (limit ' || s.fraud_intl_cost_per_day || ')',
          jsonb_build_object('cost', v_sum, 'limit', s.fraud_intl_cost_per_day));
        IF s.fraud_action = 'block' THEN
          PERFORM call_add_block(c.tenant_id, 'company', '', ARRAY['international', 'premium', 'high_risk'], 'fraud', NULL,
            'Fraud guard: international spend ' || round(v_sum, 2) || ' ' || v_cur || ' today', NULL);
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN v_cost;
END $$;
ALTER FUNCTION call_price_cdr(cdrs) OWNER TO zen_call_policy;

CREATE FUNCTION cdrs_price_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  BEGIN
    PERFORM call_price_cdr(NEW);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'call pricing failed for cdr % (%): %', NEW.id, NEW.call_uuid, SQLERRM;
  END;
  RETURN NULL;
END $$;
ALTER FUNCTION cdrs_price_trigger() OWNER TO zen_call_policy;
CREATE TRIGGER cdrs_price AFTER INSERT ON cdrs FOR EACH ROW EXECUTE FUNCTION cdrs_price_trigger();

-- Price stored calls again (after a rate change), oldest first: the window's charges are taken out of the
-- usage totals and deleted, then every call in the window is priced as if it had just ended.
CREATE FUNCTION call_reprice(p_tenant uuid, p_from timestamptz, p_to timestamptz) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE c cdrs; ch call_charges; n integer := 0; v_tz text; sub text[]; v_subjects text[][];
BEGIN
  IF p_tenant IS DISTINCT FROM app_current_tenant() THEN
    RAISE EXCEPTION 'wrong tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_tz := coalesce((SELECT time_zone FROM tenant_call_settings WHERE tenant_id = p_tenant), 'Asia/Dubai');
  -- take the window's priced calls out of the totals (the same subjects call_price_cdr added them to), then price again
  FOR ch IN SELECT * FROM call_charges WHERE tenant_id = p_tenant AND start_stamp >= p_from AND start_stamp < p_to LOOP
    v_subjects := ARRAY[ARRAY['company', '']];
    IF ch.extension IS NOT NULL THEN
      v_subjects := v_subjects || ARRAY[ARRAY['extension', ch.extension]];
      v_subjects := v_subjects || coalesce((SELECT array_agg(ARRAY['department', x::text]) FROM unnest(call_departments_of(p_tenant, ch.extension)) x), '{}');
    END IF;
    FOREACH sub SLICE 1 IN ARRAY v_subjects LOOP
      UPDATE call_usage u SET calls = greatest(u.calls - 1, 0), seconds = greatest(u.seconds - ch.billed_seconds, 0),
                              cost = greatest(u.cost - coalesce(ch.cost, 0), 0)
       WHERE u.tenant_id = p_tenant AND u.subject_type = sub[1] AND u.subject_id = sub[2] AND u.call_class = ch.call_class
         AND ((u.period = 'day' AND u.period_start = (ch.start_stamp AT TIME ZONE v_tz)::date)
           OR (u.period = 'month' AND u.period_start = date_trunc('month', ch.start_stamp AT TIME ZONE v_tz)::date));
    END LOOP;
    DELETE FROM call_charges WHERE cdr_id = ch.cdr_id;
  END LOOP;
  FOR c IN SELECT * FROM cdrs WHERE tenant_id = p_tenant AND start_stamp >= p_from AND start_stamp < p_to ORDER BY start_stamp LOOP
    PERFORM call_price_cdr(c);
  END LOOP;
  SELECT count(*) INTO n FROM call_charges WHERE tenant_id = p_tenant AND start_stamp >= p_from AND start_stamp < p_to;
  RETURN n;
END $$;
ALTER FUNCTION call_reprice(uuid, timestamptz, timestamptz) OWNER TO zen_call_policy;
GRANT EXECUTE ON FUNCTION call_reprice(uuid, timestamptz, timestamptz) TO zen_app;
CREATE POLICY call_policy_read ON cdrs FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT ON cdrs TO zen_call_policy;

-- Companies with alerts not yet published (web-admin's sweep, which runs without a tenant).
CREATE FUNCTION call_policy_pending_alerts() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT DISTINCT a.tenant_id FROM call_policy_alerts a WHERE a.notified_at IS NULL $$;
ALTER FUNCTION call_policy_pending_alerts() OWNER TO zen_call_policy;
GRANT EXECUTE ON FUNCTION call_policy_pending_alerts() TO zen_app;
