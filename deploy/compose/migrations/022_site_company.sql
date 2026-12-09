-- 022 (owner: services/web-admin): the company of an on-site appliance.
-- An appliance serves one company (ZC_DEPLOYMENT=appliance, the default). The console shows no
-- company switcher and no company in its URLs, the sign-in page shows the company's name, and
-- people sign in with their extension without typing a company code. All of that needs the
-- company before anyone is signed in, when no tenant is set, so like auth_find_user (003) this is a
-- SECURITY DEFINER function owned by the NOLOGIN role zen_definer (no BYPASSRLS; it reads tenants
-- through the definer_all policy of 003) and callable only by zen_app.
--
-- It lists every company, oldest first; web-admin picks ZC_SITE_COMPANY or the oldest. Tables keep
-- tenant_id and row-level security unchanged, so a hosted edition with many companies stays possible.

CREATE FUNCTION site_list_companies()
RETURNS TABLE (id uuid, slug text, name text, sip_domain text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT t.id, t.slug, t.name, t.sip_domain, t.created_at
    FROM tenants t
   ORDER BY t.created_at, t.slug
$$;

ALTER FUNCTION site_list_companies() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION site_list_companies() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION site_list_companies() TO zen_app;
