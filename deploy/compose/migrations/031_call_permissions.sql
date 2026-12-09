-- 031: who may call what. Every outside number is put in a class by the company's class prefixes;
-- permission profiles allow classes and set limits; a profile is given to an extension, a department or
-- the whole company (default). Owners: web-admin writes (zen_app) and announces changes as
-- zc.<tid>.pbx.routing.updated; pbx-provisioner renders the checks into the dial plan; the CDR pricing
-- trigger (032) and call_policy_check() run as the role zen_call_policy created here.
-- Classes: internal (extensions, never checked), emergency (020, never checked), and for outside
-- numbers local, national, mobile, tollfree, international, premium, high_risk.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 003, 008, 020, 023, 030.

-- Owner of the SECURITY DEFINER functions of 031/032. Not a superuser and no BYPASSRLS: it reaches rows
-- only through the policies granted to it below (and by 033 for departments).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_call_policy') THEN
    CREATE ROLE zen_call_policy NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_call_policy;

CREATE FUNCTION call_class_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$ SELECT c IN ('local', 'national', 'mobile', 'tollfree', 'international', 'premium', 'high_risk') $$;

CREATE FUNCTION call_classes_ok(cs text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public
AS $$ SELECT call_all_match(cs, '^(local|national|mobile|tollfree|international|premium|high_risk)$') $$;

-- --------------------------------------------------------------------------- class prefixes
-- Built-in starting points by country (country_code NULL = every country). Copied into a company by
-- call_classes_seed(); the company's copy is what counts and can be edited.
CREATE TABLE dial_class_defaults (
  country_code text,
  class        text NOT NULL CHECK (call_class_ok(class)),
  prefix       text NOT NULL CHECK (prefix ~ '^\+[0-9]{1,14}$'),
  note         text,
  UNIQUE (country_code, prefix)
);
GRANT SELECT ON dial_class_defaults TO zen_app, zen_pbx_provisioner, zen_call_policy;

INSERT INTO dial_class_defaults (country_code, class, prefix, note) VALUES
  -- United Arab Emirates: 05x mobile, 800 toll free, 900 premium, 600 shared cost (national).
  ('971', 'mobile',   '+9715',    'UAE mobile (050, 052-058)'),
  ('971', 'tollfree', '+971800',  'UAE toll free'),
  ('971', 'premium',  '+971900',  'UAE premium rate'),
  ('971', 'premium',  '+971700',  'UAE premium/content'),
  ('971', 'national', '+971600',  'UAE shared cost'),
  -- Saudi Arabia: 05x mobile, 800 toll free, 700 premium, 9200 unified (national).
  ('966', 'mobile',   '+9665',    'Saudi mobile'),
  ('966', 'tollfree', '+966800',  'Saudi toll free'),
  ('966', 'premium',  '+966700',  'Saudi premium rate'),
  ('966', 'national', '+9669200', 'Saudi unified number'),
  -- Destinations often used for toll fraud (international revenue share): satellite and global
  -- networks, and small island and remote networks with very high termination rates.
  (NULL, 'high_risk', '+881',  'Global mobile satellite'),
  (NULL, 'high_risk', '+882',  'International networks'),
  (NULL, 'high_risk', '+883',  'International networks'),
  (NULL, 'high_risk', '+870',  'Inmarsat'),
  (NULL, 'high_risk', '+979',  'International premium rate'),
  (NULL, 'high_risk', '+808',  'International shared cost'),
  (NULL, 'high_risk', '+239',  'Sao Tome and Principe'),
  (NULL, 'high_risk', '+247',  'Ascension Island'),
  (NULL, 'high_risk', '+290',  'Saint Helena'),
  (NULL, 'high_risk', '+252',  'Somalia'),
  (NULL, 'high_risk', '+53',   'Cuba'),
  (NULL, 'high_risk', '+675',  'Papua New Guinea'),
  (NULL, 'high_risk', '+677',  'Solomon Islands'),
  (NULL, 'high_risk', '+678',  'Vanuatu'),
  (NULL, 'high_risk', '+682',  'Cook Islands'),
  (NULL, 'high_risk', '+683',  'Niue'),
  (NULL, 'high_risk', '+686',  'Kiribati'),
  (NULL, 'high_risk', '+688',  'Tuvalu'),
  (NULL, 'high_risk', '+690',  'Tokelau'),
  (NULL, 'high_risk', '+691',  'Micronesia'),
  (NULL, 'high_risk', '+692',  'Marshall Islands');

CREATE TABLE dial_class_prefixes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  class       text NOT NULL CHECK (call_class_ok(class)),
  -- +E.164 prefix; the longest matching prefix decides. A number with no match is national when it
  -- starts with the company's country code (020 tenant_dialing), else international.
  prefix      text NOT NULL CHECK (prefix ~ '^\+[0-9]{1,14}$'),
  note        text CHECK (length(note) <= 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, prefix)
);

-- --------------------------------------------------------------------------- profiles
CREATE TABLE call_permission_profiles (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description       text CHECK (length(description) <= 300),
  -- Outside classes this profile may call. Empty = internal and emergency only.
  allowed_classes   text[] NOT NULL DEFAULT '{}'
                    CHECK (cardinality(allowed_classes) <= 7 AND call_classes_ok(allowed_classes)),
  -- Outside calls are hung up after this long; NULL = no limit.
  max_call_seconds  integer CHECK (max_call_seconds BETWEEN 60 AND 86400),
  -- Outside calls at once per extension; NULL = no limit.
  max_concurrent    integer CHECK (max_concurrent BETWEEN 1 AND 100),
  -- The company's default, for extensions with no profile of their own or from a department.
  is_default        boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);
CREATE UNIQUE INDEX call_permission_profiles_default_key ON call_permission_profiles (tenant_id) WHERE is_default;

-- An extension's own profile (wins over its departments and the default).
CREATE TABLE extension_call_policy (
  subscriber_id  bigint PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  profile_id     uuid NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subscriber_id, tenant_id) REFERENCES sip_subscribers (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, profile_id) REFERENCES call_permission_profiles (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX extension_call_policy_tenant_idx ON extension_call_policy (tenant_id);

-- A department's profile, for members without their own. A member of several departments gets the one
-- with the lowest priority. The foreign key to departments is added by 033.
CREATE TABLE department_call_policy (
  department_id  uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  profile_id     uuid NOT NULL,
  priority       integer NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 100000),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES call_permission_profiles (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX department_call_policy_tenant_idx ON department_call_policy (tenant_id);

-- --------------------------------------------------------------------------- security
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dial_class_prefixes', 'call_permission_profiles', 'extension_call_policy', 'department_call_policy']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_app', t);
    EXECUTE format('CREATE POLICY pbx_provisioner_read ON %I FOR SELECT TO zen_pbx_provisioner USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_pbx_provisioner', t);
    EXECUTE format('CREATE POLICY call_policy_read ON %I FOR SELECT TO zen_call_policy USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_call_policy', t);
  END LOOP;
  -- 030's tables, for the same role
  FOREACH t IN ARRAY ARRAY['tenant_call_settings', 'outbound_rules', 'outbound_rule_routes', 'number_rewrite_rules',
                           'inbound_rules', 'call_number_lists']
  LOOP
    EXECUTE format('CREATE POLICY call_policy_read ON %I FOR SELECT TO zen_call_policy USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_call_policy', t);
  END LOOP;
END $$;
-- 030 granted zen_definer; this role replaces it for call rules.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_call_settings', 'outbound_rules', 'outbound_rule_routes', 'number_rewrite_rules',
                           'inbound_rules', 'call_number_lists']
  LOOP
    EXECUTE format('DROP POLICY definer_read ON %I', t);
    EXECUTE format('REVOKE SELECT ON %I FROM zen_definer', t);
  END LOOP;
END $$;

-- What the policy functions read from other services' tables.
CREATE POLICY call_policy_read ON tenant_dialing FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT ON tenant_dialing TO zen_call_policy;
CREATE POLICY call_policy_read ON sip_subscribers FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT (id, tenant_id, username, domain) ON sip_subscribers TO zen_call_policy;
CREATE POLICY call_policy_read ON web_users FOR SELECT TO zen_call_policy USING (tenant_id IS NOT NULL);
GRANT SELECT (id, tenant_id, sip_subscriber_id) ON web_users TO zen_call_policy;
CREATE POLICY call_policy_read ON extension_settings FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT (subscriber_id, tenant_id, external_calls) ON extension_settings TO zen_call_policy;
CREATE POLICY call_policy_read ON sip_trunks FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT (id, tenant_id, name, enabled, outbound_prefix, is_default_outbound, failover_order) ON sip_trunks TO zen_call_policy;
CREATE POLICY call_policy_read ON tenants FOR SELECT TO zen_call_policy USING (true);
GRANT SELECT (id, slug, name) ON tenants TO zen_call_policy;

-- --------------------------------------------------------------------------- functions
-- Class of a +E.164 number for a company. Internal and emergency numbers are decided before this.
CREATE FUNCTION classify_number(p_tenant uuid, p_e164 text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    (SELECT class FROM dial_class_prefixes
      WHERE tenant_id = p_tenant AND p_e164 LIKE prefix || '%'
      ORDER BY length(prefix) DESC LIMIT 1),
    CASE WHEN EXISTS (SELECT 1 FROM tenant_dialing d WHERE d.tenant_id = p_tenant AND p_e164 LIKE '+' || d.country_code || '%')
         THEN 'national' ELSE 'international' END)
$$;
ALTER FUNCTION classify_number(uuid, text) OWNER TO zen_call_policy;

-- Copies the built-in class prefixes for the company's country (and the global high-risk list) into the
-- company; existing prefixes are kept. Returns how many were added.
CREATE FUNCTION call_classes_seed(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public
AS $$
DECLARE n integer;
BEGIN
  INSERT INTO dial_class_prefixes (tenant_id, class, prefix, note)
  SELECT p_tenant, x.class, x.prefix, x.note
    FROM dial_class_defaults x
   WHERE x.country_code IS NULL
      OR x.country_code = (SELECT country_code FROM tenant_dialing WHERE tenant_id = p_tenant)
  ON CONFLICT (tenant_id, prefix) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
GRANT EXECUTE ON FUNCTION call_classes_seed(uuid) TO zen_app;

-- The starting profiles of a company (only when it has none).
CREATE FUNCTION call_profiles_seed(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM call_permission_profiles WHERE tenant_id = p_tenant) THEN
    RETURN 0;
  END IF;
  INSERT INTO call_permission_profiles (tenant_id, name, description, allowed_classes, is_default) VALUES
    (p_tenant, 'Internal only', 'Extensions and emergency numbers only', '{}', false),
    (p_tenant, 'Local and mobile', 'Local, mobile and toll-free numbers', '{local,mobile,tollfree}', false),
    (p_tenant, 'National', 'Every number in the country, no premium rate', '{local,national,mobile,tollfree}', true),
    (p_tenant, 'International', 'National and international, no premium rate or high-risk destinations',
               '{local,national,mobile,tollfree,international}', false),
    (p_tenant, 'Unrestricted', 'Every number, including premium rate and high-risk destinations',
               '{local,national,mobile,tollfree,international,premium,high_risk}', false);
  RETURN 5;
END $$;
GRANT EXECUTE ON FUNCTION call_profiles_seed(uuid) TO zen_app;

-- Profile for an extension: its own, else its departments' (lowest priority), else the default.
-- Departments come from 033's department_members; before 033 exists only the extension's own
-- profile and the default count.
CREATE FUNCTION call_profile_for(p_tenant uuid, p_ext text) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v uuid;
BEGIN
  SELECT e.profile_id INTO v FROM extension_call_policy e JOIN sip_subscribers s ON s.id = e.subscriber_id
   WHERE e.tenant_id = p_tenant AND s.tenant_id = p_tenant AND s.username = p_ext;
  IF v IS NOT NULL THEN RETURN v; END IF;
  IF to_regclass('public.department_members') IS NOT NULL THEN
    -- 033's view department_extensions, spelled out (the view's grants are 033's)
    EXECUTE 'SELECT d.profile_id FROM department_call_policy d
               JOIN department_members m ON m.department_id = d.department_id AND m.tenant_id = d.tenant_id
               JOIN web_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
               JOIN sip_subscribers s ON s.id = u.sip_subscriber_id AND s.tenant_id = m.tenant_id
              WHERE d.tenant_id = $1 AND s.username = $2 ORDER BY d.priority, d.department_id LIMIT 1'
      INTO v USING p_tenant, p_ext;
    IF v IS NOT NULL THEN RETURN v; END IF;
  END IF;
  SELECT id INTO v FROM call_permission_profiles WHERE tenant_id = p_tenant AND is_default;
  RETURN v;
END $$;
ALTER FUNCTION call_profile_for(uuid, text) OWNER TO zen_call_policy;

-- Seed every existing company.
SELECT call_profiles_seed(id) FROM tenants;
SELECT call_classes_seed(tenant_id) FROM tenant_dialing;

-- 033 (departments) may already be applied (it can reach an install before this file). Then add what
-- 033 adds when it runs after this file: the department foreign key and this role's read policies.
DO $$
BEGIN
  IF to_regclass('public.departments') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'department_call_policy_department_fkey') THEN
      ALTER TABLE department_call_policy ADD CONSTRAINT department_call_policy_department_fkey
        FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'departments' AND policyname = 'call_policy_read') THEN
      CREATE POLICY call_policy_read ON departments FOR SELECT TO zen_call_policy USING (true);
      GRANT SELECT ON departments TO zen_call_policy;
    END IF;
    IF to_regclass('public.department_members') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'department_members' AND policyname = 'call_policy_read') THEN
      CREATE POLICY call_policy_read ON department_members FOR SELECT TO zen_call_policy USING (true);
      GRANT SELECT ON department_members TO zen_call_policy;
    END IF;
  END IF;
END $$;
