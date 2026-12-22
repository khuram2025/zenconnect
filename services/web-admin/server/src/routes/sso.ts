import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import type { Ctx } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { rulesFor, sessionFields } from "../auth/policy.js";
import { SECURITY_READERS, requireTenant } from "../auth/principal.js";
import { authorizeUrl, discover, emailOf, finish, forgetProvider, groupsOf, randomToken, rolesFor, type TenantRole } from "../auth/oidc.js";
import { certificateInfo, samlFinish, samlMetadata, samlStart, type SamlPerson } from "../auth/saml.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { Problem, badRequest, notFound } from "../lib/problem.js";
import { SESSIONS_FULL } from "../auth/sessions.js";
import { parse, z } from "../lib/validate.js";
import { publicOrigin } from "./meetings.js";
import { SESSION_COOKIE } from "./auth.js";

// Single sign-on over OpenID Connect (build plan P6-05 second part, ADR 0035 section 6, migration 112).
// Sign-in: GET /auth/sso/:id/start sends the browser to the company's identity provider with state, nonce and
// PKCE; GET /auth/sso/callback checks the answer (state bound to a short cookie, code exchange with the client
// secret, ID token signature, issuer, audience, expiry, nonce), maps the person's groups to roles and creates the
// session. The provider's own sign-in (and its second factor) replaces the password here; ZenConnect's own
// two-step sign-in applies to password sign-ins only.
//
// SAML 2.0 (migration 118, ADR 0035 s14): the same start address sends an AuthnRequest (HTTP-Redirect) with the
// pending sign-in as RelayState. The provider posts the signed answer from its own site to /auth/sso/saml/acs,
// where the Lax zc_sso cookie is not sent; the answer is checked there (signature, issuer, audience, time, and
// that it answers this sign-in's request, once) and kept for two minutes. A same-site page then moves the browser
// to /auth/sso/saml/finish, which signs in only when the browser's zc_sso cookie is the one that started it.

const SSO_COOKIE = "zc_sso";
const PENDING_SECONDS = 600;
const ROLE = z.enum(["tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"]);
const SAML_CERT = /^-----BEGIN (CERTIFICATE|PUBLIC KEY)-----[A-Za-z0-9+/=\s]+-----END (CERTIFICATE|PUBLIC KEY)-----$/;
const Provider = z.object({
  name: z.string().trim().min(1).max(80),
  protocol: z.enum(["oidc", "saml"]).optional(),
  // OpenID Connect: the https:// issuer. SAML: the provider's entity ID, often a URN, kept exactly as given.
  issuer: z.string().trim().min(1).max(400).regex(/^(https?:\/\/|urn:)\S+$/, "Use the provider's https:// issuer address or entity ID"),
  // OpenID Connect: the client ID. SAML: ZenConnect's entity ID at the provider (the audience it must name).
  client_id: z.string().trim().min(1).max(300),
  saml_sso_url: z.string().trim().max(1000).regex(/^https?:\/\/\S+$/, "The provider's sign-in address (https://…)").optional(),
  saml_certificate: z.string().trim().max(20000).regex(SAML_CERT, "Paste the provider's signing certificate (PEM)").optional(),
  // Write-only: absent keeps the stored secret, "" removes it (public client, PKCE only).
  client_secret: z.string().max(2000).optional(),
  scopes: z.string().trim().regex(/^openid( [A-Za-z0-9_.:/-]+){0,20}$/, "Must start with openid").optional(),
  groups_claim: z.string().trim().regex(/^[A-Za-z0-9_.:/-]{1,100}$/).optional(),
  role_map: z.array(z.object({ group: z.string().trim().min(1).max(200), roles: z.array(ROLE).min(1).max(7) })).max(200).optional(),
  default_roles: z.array(ROLE).max(7).optional(),
  create_users: z.boolean().optional(),
  email_domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "A domain such as example.com")).max(20).optional(),
  enabled: z.boolean().optional(),
}).superRefine((b, ctx) => {
  if (b.protocol === "saml") {
    if (!b.saml_sso_url) ctx.addIssue({ code: "custom", path: ["saml_sso_url"], message: "Required for SAML" });
    if (!b.saml_certificate) ctx.addIssue({ code: "custom", path: ["saml_certificate"], message: "Required for SAML" });
    else {
      try {
        certificateInfo(b.saml_certificate);
      } catch {
        ctx.addIssue({ code: "custom", path: ["saml_certificate"], message: "Not a readable certificate or public key" });
      }
    }
  } else if (!/^https?:\/\//.test(b.issuer)) {
    ctx.addIssue({ code: "custom", path: ["issuer"], message: "Use the provider's https:// issuer address" });
  }
}).transform((b) => ({ ...b, issuer: b.protocol === "saml" ? b.issuer : b.issuer.replace(/\/+$/, "") }));
const COLS = `id, name, protocol, issuer, client_id, saml_sso_url, saml_certificate, scopes, groups_claim, role_map, default_roles, create_users, email_domains, enabled, created_at, updated_at`;

/** Messages the sign-in page shows for ?sso_error=<code>. */
export const SSO_ERRORS = ["refused_no_role", "refused_disabled", "refused_no_account", "refused_domain", "refused_other_company", "denied", "expired", "busy", "failed"] as const;

export async function ssoRoutes(api: FastifyInstance, ctx: Ctx) {
  const origin = (req: FastifyRequest) => ctx.cfg.publicUrl ?? publicOrigin(req);
  const callbackUrl = (req: FastifyRequest) => `${origin(req)}/api/v1/auth/sso/callback`;
  const acsUrl = (req: FastifyRequest) => `${origin(req)}/api/v1/auth/sso/saml/acs`;
  const metadataUrl = (req: FastifyRequest, id: string) => `${origin(req)}/api/v1/auth/sso/${id}/metadata`;
  const refused = (p: { id: string; tenant_id: string; name: string }, reason: string) =>
    ctx.db.tenant(p.tenant_id, (c) => audit(c, p.tenant_id, null, "auth.sso_refused", `sso_provider/${p.id}`, { provider: p.name, outcome: "token_rejected", reason: reason.slice(0, 120) }));
  // A small same-site page that moves the browser on (see the notes at the top).
  const moveOn = (reply: FastifyReply, to: string, title: string) =>
    reply.type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${encodeURI(to)}"><title>${title}</title><p>${title}… <a href="${encodeURI(to)}">Continue</a></p>`);

  // Group rules, creating people and the session, for both protocols.
  async function signIn(req: FastifyRequest, reply: FastifyReply, p: { id: string; groups_claim: string; role_map: unknown; default_roles: unknown },
    person: SamlPerson, next: string) {
    const roles = rolesFor(person.groups, (p.role_map as Parameters<typeof rolesFor>[1]) ?? [], (p.default_roles as TenantRole[]) ?? []);
    // People created by sign-on get a password nobody knows (web_users needs one); they sign in through the provider.
    const unusable = await hashPassword(randomBytes(32).toString("base64url"));
    const r = (await ctx.db.platform((c) => c.query("SELECT user_id, outcome FROM auth_sso_sign_in($1, $2, $3, $4, $5, $6, $7)",
      [p.id, person.subject, person.email, person.name, person.groups, roles, unusable]))).rows[0];
    if (!r || (r.outcome !== "signed_in" && r.outcome !== "created")) return back(reply, (SSO_ERRORS as readonly string[]).includes(r?.outcome) ? r.outcome : "failed");
    const token = await ctx.sessions.create({ user_id: r.user_id, created_at: Date.now(), via: "sso", ...sessionFields(await rulesFor(ctx.db, r.user_id)) });
    reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, secure: ctx.cfg.cookieSecure, sameSite: "strict", maxAge: ctx.cfg.sessionTtlSeconds });
    req.log.info({ user: r.user_id, provider: p.id, outcome: r.outcome }, "sso sign-in");
    // The session cookie is SameSite=Strict, so a redirect that came from the provider's site would not send it
    // on this first navigation: a tiny same-site page moves on instead.
    return moveOn(reply, next, "Signing in");
  }
  const back = (reply: FastifyReply, err: (typeof SSO_ERRORS)[number]) => reply.redirect(`/login?sso_error=${err}`, 302);
  const limit = {
    config: { rateLimit: { max: 30, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } },
    // These pages are opened by the browser itself: a full session store is explained on the sign-in page.
    errorHandler: (err: unknown, _req: FastifyRequest, reply: FastifyReply) => {
      if (err instanceof Problem && err.code === SESSIONS_FULL) void back(reply, "busy");
      else void reply.send(err);
    },
  };

  // Providers for the sign-in page (name only). On an appliance, the one company's; else by ?company=.
  api.get<{ Querystring: { company?: string } }>("/auth/sso/providers", async (req) => {
    const company = ctx.site.appliance ? ((await ctx.site.company())?.slug ?? null) : (req.query.company?.trim() || null);
    if (!company) return { items: [] };
    const r = await ctx.db.platform((c) => c.query("SELECT id, name FROM auth_sso_list($1)", [company]));
    return { items: r.rows };
  });

  api.get<{ Params: { id: string }; Querystring: { next?: string; login_hint?: string } }>("/auth/sso/:id/start", limit, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) return back(reply, "failed");
    const p = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_sso_provider($1)", [id]))).rows[0];
    if (!p) return back(reply, "failed");
    const next = typeof req.query.next === "string" && req.query.next.startsWith("/") && !req.query.next.startsWith("//") ? req.query.next.slice(0, 500) : "/";
    // Binds the answer to this browser (login CSRF); Lax so the provider's top-level redirect back carries it.
    const bindCookie = (state: string) =>
      reply.setCookie(SSO_COOKIE, state, { path: "/api/v1/auth/sso", httpOnly: true, secure: ctx.cfg.cookieSecure, sameSite: "lax", maxAge: PENDING_SECONDS });
    reply.header("Cache-Control", "no-store");
    if (p.protocol === "saml") {
      let start;
      try {
        start = await samlStart(p, acsUrl(req));
      } catch (e) {
        req.log.warn({ provider: id, err: (e as Error).message }, "saml start failed");
        return back(reply, "failed");
      }
      const state = await ctx.sessions.create({ user_id: "", created_at: Date.now(), ttl: PENDING_SECONDS,
        sso: { provider: id, nonce: "", verifier: "", redirect_uri: acsUrl(req), next, saml_request: start.requestId } });
      // The request is not signed (HTTP-Redirect binding without a service-provider key), so RelayState is
      // simply added: the provider returns it with the answer.
      const url = new URL(start.url);
      url.searchParams.set("RelayState", state);
      bindCookie(state);
      return reply.redirect(url.toString(), 302);
    }
    let d;
    try {
      d = await discover(p.issuer);
    } catch (e) {
      req.log.warn({ provider: id, err: (e as Error).message }, "sso discovery failed");
      return back(reply, "failed");
    }
    const nonce = randomToken();
    const verifier = randomToken();
    const redirectUri = callbackUrl(req);
    const state = await ctx.sessions.create({
      user_id: "", created_at: Date.now(), ttl: PENDING_SECONDS,
      sso: { provider: id, nonce, verifier, redirect_uri: redirectUri, next },
    });
    bindCookie(state);
    const hint = typeof req.query.login_hint === "string" ? req.query.login_hint.slice(0, 254) : undefined;
    return reply.redirect(authorizeUrl(d, { clientId: p.client_id, redirectUri, scopes: p.scopes, state, nonce, verifier, loginHint: hint }), 302);
  });

  api.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/auth/sso/callback", limit, async (req, reply) => {
    const state = String(req.query.state ?? "");
    const cookie = req.cookies[SSO_COOKIE] ?? "";
    reply.clearCookie(SSO_COOKIE, { path: "/api/v1/auth/sso" });
    reply.header("Cache-Control", "no-store");
    if (!state || state !== cookie || !/^[A-Za-z0-9_-]{20,200}$/.test(state)) return back(reply, "expired");
    const s = await ctx.sessions.get(state);
    if (!s?.sso) return back(reply, "expired");
    await ctx.sessions.destroy(state);
    if (req.query.error || !req.query.code) return back(reply, "denied");
    const p = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_sso_provider($1)", [s.sso!.provider]))).rows[0];
    if (!p) return back(reply, "failed");
    let claims;
    try {
      const d = await discover(p.issuer);
      const secret = p.has_secret ? (await ctx.db.platform((c) => c.query("SELECT auth_sso_client_secret($1) AS s", [p.id]))).rows[0]?.s ?? null : null;
      claims = await finish(d, { clientId: p.client_id, clientSecret: secret, redirectUri: s.sso.redirect_uri, code: String(req.query.code), verifier: s.sso.verifier, nonce: s.sso.nonce });
    } catch (e) {
      req.log.warn({ provider: p.id, err: (e as Error).message }, "sso sign-in refused");
      await ctx.db.tenant(p.tenant_id, (c) => audit(c, p.tenant_id, null, "auth.sso_refused", `sso_provider/${p.id}`, { provider: p.name, outcome: "token_rejected", reason: (e as Error).message.slice(0, 120) }));
      return back(reply, "failed");
    }
    const person: SamlPerson = { subject: String(claims.sub), email: emailOf(claims), name: typeof claims.name === "string" ? claims.name : "", groups: groupsOf(claims, p.groups_claim) };
    return signIn(req, reply, p, person, s.sso.next);
  });

  // ----- SAML 2.0 -----
  // The provider posts the answer as a form from its own site: a form parser for this route only.
  await api.register(async (acs) => {
    acs.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 512 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
    acs.post<{ Body: { SAMLResponse?: string; RelayState?: string } }>("/auth/sso/saml/acs", limit, async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const relay = String(req.body?.RelayState ?? "");
      const answer = String(req.body?.SAMLResponse ?? "");
      if (!/^[A-Za-z0-9_-]{20,200}$/.test(relay) || !answer) return back(reply, "expired");
      // One use: a second post of the same answer finds nothing.
      const s = await ctx.sessions.take(relay);
      if (!s?.sso?.saml_request) return back(reply, "expired");
      const p = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_sso_provider($1)", [s.sso!.provider]))).rows[0];
      if (!p || p.protocol !== "saml") return back(reply, "failed");
      let person: SamlPerson;
      try {
        person = await samlFinish(p, acsUrl(req), s.sso.saml_request, answer);
      } catch (e) {
        const msg = (e as Error).message;
        req.log.warn({ provider: p.id, err: msg }, "saml sign-in refused");
        await refused(p, msg);
        return back(reply, /error: .*(AuthnFailed|RequestDenied|NoPassive)/.test(msg) ? "denied" : "failed");
      }
      const result = await ctx.sessions.create({ user_id: "", created_at: Date.now(), ttl: 120,
        sso_result: { bind: relay, provider: p.id, ...person, next: s.sso.next } });
      return moveOn(reply, `/api/v1/auth/sso/saml/finish?r=${result}`, "Signing in");
    });
  });

  api.get<{ Querystring: { r?: string } }>("/auth/sso/saml/finish", limit, async (req, reply) => {
    const cookie = req.cookies[SSO_COOKIE] ?? "";
    reply.clearCookie(SSO_COOKIE, { path: "/api/v1/auth/sso" });
    reply.header("Cache-Control", "no-store");
    const r = String(req.query.r ?? "");
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(r)) return back(reply, "expired");
    const s = await ctx.sessions.take(r);
    // Only the browser that started this sign-in may finish it (an answer for someone else's sign-in is refused).
    if (!s?.sso_result || !cookie || s.sso_result.bind !== cookie) return back(reply, "expired");
    const p = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_sso_provider($1)", [s.sso_result!.provider]))).rows[0];
    if (!p) return back(reply, "failed");
    const { subject, email, name, groups, next } = s.sso_result;
    return signIn(req, reply, p, { subject, email, name, groups }, next);
  });

  // ZenConnect's details for the provider's administrator (entity ID, assertion consumer service address).
  api.get<{ Params: { id: string } }>("/auth/sso/:id/metadata", async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Provider");
    const p = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_sso_provider($1)", [id]))).rows[0];
    if (!p || p.protocol !== "saml") throw notFound("Provider");
    return reply.type("application/samlmetadata+xml; charset=utf-8").send(samlMetadata(p, acsUrl(req)));
  });

  // ----- company administrators: the providers -----
  type P = { Params: { tid: string; id: string } };
  const shape = (row: Record<string, unknown>, hasSecret: boolean, req: FastifyRequest) => ({
    ...row, has_secret: hasSecret, callback_url: callbackUrl(req),
    ...(row.protocol === "saml" ? { acs_url: acsUrl(req), metadata_url: metadataUrl(req, String(row.id)) } : {}),
  });
  const secretOf = (tid: string, id: string) =>
    ctx.db.tenant(tid, async (c) => (await c.query("SELECT auth_sso_has_secret($1) AS s", [id])).rows[0]?.s === true);

  api.get<P>("/tenants/:tid/sso/providers", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const rows = (await ctx.db.tenant(tid, (c) => c.query(`SELECT ${COLS},
      (SELECT count(*)::int FROM auth_sso_identities i WHERE i.provider_id = p.id) AS people FROM auth_sso_providers p ORDER BY name`))).rows;
    // has_secret through a definer function: the app role cannot read the column.
    const items = [];
    for (const r of rows) items.push(shape(r, await secretOf(tid, r.id), req));
    return { items, callback_url: callbackUrl(req), acs_url: acsUrl(req) };
  });

  api.post<P>("/tenants/:tid/sso/providers", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Provider, req.body);
    const saml = b.protocol === "saml";
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `INSERT INTO auth_sso_providers (tenant_id, name, issuer, client_id, client_secret, scopes, groups_claim, role_map, default_roles, create_users, email_domains, enabled,
                                         protocol, saml_sso_url, saml_certificate)
         VALUES ($1, $2, $3, $4, $5, coalesce($6, 'openid email profile'), coalesce($7, 'groups'), $8, $9, $10, $11, $12, $13, $14, $15) RETURNING ${COLS}`,
        [tid, b.name, b.issuer, b.client_id, saml ? null : b.client_secret || null, b.scopes ?? null, b.groups_claim ?? null, JSON.stringify(b.role_map ?? []),
          b.default_roles ?? [], b.create_users ?? false, b.email_domains ?? [], b.enabled ?? true,
          saml ? "saml" : "oidc", saml ? b.saml_sso_url : null, saml ? b.saml_certificate : null]);
      await audit(c, tid, principal.id, "security.sso_provider_created", `sso_provider/${r.rows[0].id}`, { name: b.name, issuer: b.issuer, protocol: saml ? "saml" : "oidc" });
      return r.rows[0];
    });
    reply.status(201);
    return shape(row, !saml && !!b.client_secret, req);
  });

  api.put<P>("/tenants/:tid/sso/providers/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Provider");
    const old0 = await ctx.db.tenant(tid, async (c) => (await c.query("SELECT protocol FROM auth_sso_providers WHERE id = $1", [id])).rows[0]);
    if (!old0) throw notFound("Provider");
    // The protocol is fixed when the provider is added; the body is checked as that protocol.
    const b = parse(Provider, { ...(req.body as object), protocol: old0.protocol });
    const saml = old0.protocol === "saml";
    const row = await ctx.db.tenant(tid, async (c) => {
      const old = (await c.query("SELECT issuer FROM auth_sso_providers WHERE id = $1", [id])).rows[0];
      if (!old) throw notFound("Provider");
      const r = await c.query(
        `UPDATE auth_sso_providers SET name = $2, issuer = $3, client_id = $4,
                scopes = coalesce($5, scopes), groups_claim = coalesce($6, groups_claim), role_map = coalesce($7, role_map),
                default_roles = coalesce($8, default_roles), create_users = coalesce($9, create_users),
                email_domains = coalesce($10, email_domains), enabled = coalesce($11, enabled),
                saml_sso_url = coalesce($12, saml_sso_url), saml_certificate = coalesce($13, saml_certificate), updated_at = now()
          WHERE id = $1 RETURNING ${COLS}`,
        [id, b.name, b.issuer, b.client_id, b.scopes ?? null, b.groups_claim ?? null, b.role_map ? JSON.stringify(b.role_map) : null,
          b.default_roles ?? null, b.create_users ?? null, b.email_domains ?? null, b.enabled ?? null,
          saml ? b.saml_sso_url : null, saml ? b.saml_certificate : null]);
      // The app role may write the secret but not read it, so it is set on its own (no read of the old value).
      if (b.client_secret !== undefined && !saml) await c.query("UPDATE auth_sso_providers SET client_secret = $2 WHERE id = $1", [id, b.client_secret || null]);
      await audit(c, tid, principal.id, "security.sso_provider_changed", `sso_provider/${id}`,
        saml ? { name: b.name, issuer: b.issuer, protocol: "saml" }
          : { name: b.name, issuer: b.issuer, secret: b.client_secret === undefined ? "kept" : b.client_secret === "" ? "removed" : "replaced" });
      forgetProvider(old.issuer);
      return r.rows[0];
    });
    return shape(row, await secretOf(tid, id), req);
  });

  api.delete<P>("/tenants/:tid/sso/providers/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Provider");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM auth_sso_providers WHERE id = $1 RETURNING name, issuer", [id]);
      if (!r.rowCount) throw notFound("Provider");
      await audit(c, tid, principal.id, "security.sso_provider_deleted", `sso_provider/${id}`, { name: r.rows[0].name });
      forgetProvider(r.rows[0].issuer);
    });
    return reply.status(204).send();
  });

  // Reaches the provider: discovery and its signing keys. Nothing is signed in.
  api.post<P>("/tenants/:tid/sso/providers/:id/test", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Provider");
    const p = (await ctx.db.tenant(tid, (c) => c.query("SELECT issuer, protocol, saml_sso_url, saml_certificate FROM auth_sso_providers WHERE id = $1", [id]))).rows[0];
    if (!p) throw notFound("Provider");
    if (p.protocol === "saml") {
      // Nothing is fetched from the provider: SAML needs only its certificate, which is checked here.
      try {
        const info = certificateInfo(p.saml_certificate);
        if (info.expires && Date.parse(info.expires) < Date.now()) throw new Error(`the certificate expired on ${info.expires.slice(0, 10)}`);
        return { ok: true, protocol: "saml", sso_url: p.saml_sso_url, certificate: info.kind, certificate_expires: info.expires, certificate_subject: info.subject, encrypted: p.saml_sso_url.startsWith("https://") };
      } catch (e) {
        throw badRequest(`The provider's certificate cannot be used: ${(e as Error).message}`.slice(0, 300));
      }
    }
    forgetProvider(p.issuer);
    try {
      const d = await discover(p.issuer);
      const k = await fetch(d.jwks_uri, { signal: AbortSignal.timeout(8000), redirect: "error" });
      const keys = k.ok ? (((await k.json()) as { keys?: unknown[] }).keys ?? []).length : 0;
      if (!keys) throw new Error(`no signing keys at ${d.jwks_uri} (${k.status})`);
      return { ok: true, authorization_endpoint: d.authorization_endpoint, token_endpoint: d.token_endpoint, keys, encrypted: p.issuer.startsWith("https://") };
    } catch (e) {
      throw badRequest(`The provider could not be reached: ${(e as Error).message}`.slice(0, 300));
    }
  });
}

export type { TenantRole };
