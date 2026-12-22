-- 146: emergency numbers per country in one place, Saudi Arabia's added, and an e-mail kind for emergency calls.
--
-- A company without its own list (tenant_dialing.emergency_numbers IS NULL) gets the numbers of its country.
-- Until now only the United Arab Emirates had a list, so a company in Saudi Arabia got 112 and 911 while 997, 998
-- and 999 were refused as unknown numbers. Keep in step with pbx-provisioner's render.py (EMERGENCY_DEFAULTS) and
-- web-admin's dialing.ts (defaultEmergencyNumbers). A company's own list is not touched.

CREATE FUNCTION default_emergency_numbers(p_country text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_country
    WHEN '971' THEN ARRAY['999', '998', '997', '112']
    WHEN '966' THEN ARRAY['999', '998', '997', '112', '911']
    ELSE ARRAY['112', '911'] END
$$;
GRANT EXECUTE ON FUNCTION default_emergency_numbers(text) TO PUBLIC;

-- The policy check (032) had the list written into it. Only that expression changes; owner and grants stay.
DO $do$
DECLARE
  v_old constant text := $q$CASE WHEN d.country_code = '971' THEN ARRAY['999', '998', '997', '112'] ELSE ARRAY['112', '911'] END$q$;
  v_def text := pg_get_functiondef('call_policy_check(uuid, text, text)'::regprocedure);
BEGIN
  IF position(v_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'call_policy_check does not have the expected emergency number list';
  END IF;
  EXECUTE replace(v_def, v_old, 'public.default_emergency_numbers(d.country_code)');
END $do$;

-- Feature codes (048) may never take an emergency number.
CREATE OR REPLACE FUNCTION pbx_emergency_numbers(p_tenant uuid) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT ARRAY(SELECT DISTINCT x FROM unnest(
    coalesce((SELECT CASE WHEN d.emergency_numbers IS NOT NULL AND cardinality(d.emergency_numbers) > 0
                          THEN d.emergency_numbers
                          ELSE default_emergency_numbers(d.country_code) END
              FROM tenant_dialing d WHERE d.tenant_id = p_tenant), default_emergency_numbers(NULL))
    || ARRAY['999', '112', '911']) AS x)
$$;

-- pbx-control queues one e-mail per emergency call when the company turned it on (145).
ALTER TABLE zc_mail_outbox DROP CONSTRAINT zc_mail_outbox_kind_check;
ALTER TABLE zc_mail_outbox ADD CONSTRAINT zc_mail_outbox_kind_check CHECK (kind IN
  ('welcome','missed_call','voicemail','lost_call','sla_breach','callback_completed','callback_failed','trunk','emergency'));
