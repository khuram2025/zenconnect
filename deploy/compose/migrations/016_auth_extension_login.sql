-- 016 (owner: services/web-admin): sign in with a phone extension instead of an e-mail address.
-- The person gives their company (tenant slug or SIP domain), their extension and their own web
-- password (never the SIP password). This finds the web user linked to that extension in that tenant,
-- before any tenant is known, so it is a SECURITY DEFINER function like auth_find_user (003): owned by
-- the NOLOGIN role zen_definer (no BYPASSRLS; it reads rows through the definer policies of 003),
-- callable only by zen_app, and it returns the same columns, so the password check, the disabled
-- check, the rate limit and the audit row are the ones e-mail sign-in uses.

-- auth_find_user_by_extension joins on the extension number; zen_definer could already read
-- sip_subscribers (id, tenant_id) through policy definer_read.
GRANT SELECT (username) ON sip_subscribers TO zen_definer;

CREATE FUNCTION auth_find_user_by_extension(p_tenant text, p_extension text)
RETURNS TABLE (id uuid, tenant_id uuid, password_hash text, roles text[], disabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.password_hash, u.roles, u.disabled
    FROM tenants t
    JOIN sip_subscribers s ON s.tenant_id = t.id AND s.username = p_extension
    JOIN web_users u ON u.tenant_id = t.id AND u.sip_subscriber_id = s.id
   WHERE p_extension ~ '^[0-9]{3,6}$'
     AND (t.slug = lower(p_tenant) OR lower(t.sip_domain) = lower(p_tenant))
   LIMIT 1
$$;

ALTER FUNCTION auth_find_user_by_extension(text, text) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION auth_find_user_by_extension(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user_by_extension(text, text) TO zen_app;
