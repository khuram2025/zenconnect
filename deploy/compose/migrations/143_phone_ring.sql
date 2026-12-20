-- Give the dialplan renderer only subscriber IDs, never push endpoints or keys.
CREATE FUNCTION pbx_phone_lines() RETURNS TABLE (subscriber bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT DISTINCT d.push_subscriber
  FROM public.mobile_devices d
  JOIN public.web_users u ON u.tenant_id=d.tenant_id AND u.id=d.user_id
  WHERE d.web_push IS NOT NULL AND d.push_until>now() AND d.push_epoch=u.session_epoch
    AND u.sip_subscriber_id=d.push_subscriber AND NOT u.disabled
    AND (u.locked_until IS NULL OR u.locked_until<=now())
    AND d.session_hash IS NOT NULL AND d.signed_out_at IS NULL;
$$;
ALTER FUNCTION pbx_phone_lines() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION pbx_phone_lines() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pbx_phone_lines() TO zen_pbx_provisioner;
