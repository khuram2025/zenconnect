-- 118: single sign-on over SAML 2.0 (build plan P6-05 "SAML and OIDC sign-in"; ADR 0035 s14).
--
-- A sign-on provider (migration 112) now speaks OpenID Connect (protocol 'oidc', as before) or SAML 2.0 ('saml').
-- For SAML:
--   * issuer       the identity provider's entity ID (its Issuer in every response); may be a URN
--   * client_id    ZenConnect's entity ID at the provider (the audience the provider must name)
--   * saml_sso_url the provider's single sign-on address (HTTP-Redirect binding)
--   * saml_certificate  the provider's signing certificate or public key (PEM; public, so the app role reads it)
--   * groups_claim the attribute that lists the person's groups (Entra ID:
--                  http://schemas.microsoft.com/ws/2008/06/identity/claims/groups)
-- Group rules, default roles, creating people and e-mail domains work as for OpenID Connect, through the same
-- auth_sso_sign_in(): the subject is the assertion's NameID.

ALTER TABLE auth_sso_providers
  ADD COLUMN protocol          text NOT NULL DEFAULT 'oidc' CHECK (protocol IN ('oidc', 'saml')),
  ADD COLUMN saml_sso_url      text CHECK (saml_sso_url ~ '^https?://[^[:space:]]+$' AND length(saml_sso_url) <= 1000),
  ADD COLUMN saml_certificate  text CHECK (length(saml_certificate) BETWEEN 100 AND 20000
                                          AND saml_certificate ~ '-----BEGIN (CERTIFICATE|PUBLIC KEY)-----'),
  ADD CONSTRAINT auth_sso_providers_saml_complete
    CHECK (protocol = 'oidc' OR (saml_sso_url IS NOT NULL AND saml_certificate IS NOT NULL));

-- SAML entity IDs are often URNs.
ALTER TABLE auth_sso_providers DROP CONSTRAINT auth_sso_providers_issuer_check;
ALTER TABLE auth_sso_providers ADD CONSTRAINT auth_sso_providers_issuer_check
  CHECK (issuer ~ '^(https?://|urn:)[^[:space:]]+$' AND length(issuer) <= 400);

GRANT SELECT (protocol, saml_sso_url, saml_certificate) ON auth_sso_providers TO zen_app;

DROP FUNCTION auth_sso_provider(uuid);
CREATE FUNCTION auth_sso_provider(p_id uuid)
RETURNS TABLE (id uuid, tenant_id uuid, name text, issuer text, client_id text, has_secret boolean, scopes text,
               groups_claim text, role_map jsonb, default_roles text[], create_users boolean, email_domains text[],
               protocol text, saml_sso_url text, saml_certificate text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p.id, p.tenant_id, p.name, p.issuer, p.client_id, p.client_secret IS NOT NULL, p.scopes, p.groups_claim,
         p.role_map, p.default_roles, p.create_users, p.email_domains, p.protocol, p.saml_sso_url, p.saml_certificate
    FROM auth_sso_providers p WHERE p.id = p_id AND p.enabled
$$;
ALTER FUNCTION auth_sso_provider(uuid) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION auth_sso_provider(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_sso_provider(uuid) TO zen_app;
