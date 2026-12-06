-- 040: the starting default permission profile is "International" (premium-rate and high-risk numbers
-- stay blocked), so international calls that worked before call rules keep working once the dial plan
-- enforces profiles. Companies that already changed their profiles keep their choice: only the seeded,
-- untouched "National" default moves.

CREATE OR REPLACE FUNCTION call_profiles_seed(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM call_permission_profiles WHERE tenant_id = p_tenant) THEN
    RETURN 0;
  END IF;
  INSERT INTO call_permission_profiles (tenant_id, name, description, allowed_classes, is_default) VALUES
    (p_tenant, 'Internal only', 'Extensions and emergency numbers only', '{}', false),
    (p_tenant, 'Local and mobile', 'Local, mobile and toll-free numbers', '{local,mobile,tollfree}', false),
    (p_tenant, 'National', 'Every number in the country, no premium rate', '{local,national,mobile,tollfree}', false),
    (p_tenant, 'International', 'National and international, no premium rate or high-risk destinations',
               '{local,national,mobile,tollfree,international}', true),
    (p_tenant, 'Unrestricted', 'Every number, including premium rate and high-risk destinations',
               '{local,national,mobile,tollfree,international,premium,high_risk}', false);
  RETURN 5;
END $$;

-- untouched seeds: "National" is still the default and was never edited
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT n.tenant_id, n.id AS national_id, i.id AS intl_id
             FROM call_permission_profiles n
             JOIN call_permission_profiles i ON i.tenant_id = n.tenant_id AND i.name = 'International'
                  AND i.allowed_classes = '{local,national,mobile,tollfree,international}'
            WHERE n.name = 'National' AND n.is_default AND n.updated_at = n.created_at
              AND n.allowed_classes = '{local,national,mobile,tollfree}' LOOP
    UPDATE call_permission_profiles SET is_default = false WHERE id = r.national_id;
    UPDATE call_permission_profiles SET is_default = true WHERE id = r.intl_id;
  END LOOP;
END $$;
