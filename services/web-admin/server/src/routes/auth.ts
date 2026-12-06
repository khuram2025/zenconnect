import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password.js";
import { isPlatformAdmin, requireUser, type Principal } from "../auth/principal.js";
import { Problem, badRequest } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

export const SESSION_COOKIE = "zc_session";

/**
 * Sign-in by e-mail, or by phone extension within a company (tenant slug or SIP domain, e.g. "acme" or
 * "acme.local"). Both check the person's own web password. `tenant` with an e-mail is optional and, when
 * given, must be the account's own tenant.
 */
const Login = z
  .object({
    email: z.string().trim().min(3).max(254).optional(),
    extension: z.string().trim().regex(/^[0-9]{3,6}$/, "Enter your extension number (3 to 6 digits)").optional(),
    tenant: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/, "Enter your company code or phone domain").optional(),
    password: z.string().min(1).max(256),
  })
  .superRefine((b, c) => {
    if (b.extension && b.email) c.addIssue({ code: "custom", path: ["email"], message: "Use an e-mail address or an extension, not both" });
    else if (!b.extension && !b.email) c.addIssue({ code: "custom", path: ["email"], message: "Enter your e-mail address or extension" });
  });
export type LoginInput = z.infer<typeof Login>;
/** Native clients that may ask for a bearer token. */
export const TOKEN_CLIENTS = ["chrome-extension", "android", "desktop"] as const;
const TokenLogin = Login.and(
  z.object({
    client: z.enum(TOKEN_CLIENTS),
    device_name: z.string().trim().max(120).optional(),
  }),
);
const ChangePassword = z.object({ current_password: z.string().min(1), new_password: z.string() });

export async function authRoutes(api: FastifyInstance, ctx: Ctx) {
  const cookieOpts = {
    path: "/",
    httpOnly: true,
    secure: ctx.cfg.cookieSecure,
    sameSite: "strict" as const,
    maxAge: ctx.cfg.sessionTtlSeconds,
  };

  /**
   * Checks e-mail (or company + extension) and password; returns the user id. Same answer for every
   * kind of failure (unknown account, wrong company, wrong password, disabled), and the password hash is
   * always verified (a dummy one for unknown accounts) so timing does not tell them apart either.
   */
  const checkLogin = async (b: LoginInput): Promise<string> => {
    // On an appliance there is one company, so an extension alone is enough.
    if (b.extension && !b.tenant) {
      const site = await ctx.site.company();
      if (!site) throw badRequest("Enter your company code to sign in with an extension", [{ field: "tenant", message: "Enter your company code to sign in with an extension" }]);
      b = { ...b, tenant: site.slug };
    }
    const r = await ctx.db.platform((c) =>
      b.extension
        ? c.query("SELECT * FROM auth_find_user_by_extension($1, $2)", [b.tenant, b.extension])
        : c.query("SELECT * FROM auth_find_user($1)", [b.email]),
    );
    const u = r.rows[0];
    const ok = await verifyPassword(u?.password_hash ?? null, b.password);
    // E-mail with a company: the account must belong to that company (platform admins belong to none).
    let tenantOk = true;
    if (u && ok && b.email && b.tenant) {
      if (!u.tenant_id) tenantOk = false;
      else {
        const t = await ctx.db.tenant(u.tenant_id, (c) => c.query("SELECT slug, sip_domain FROM tenants WHERE id = $1", [u.tenant_id]));
        tenantOk = !!t.rows[0] && (t.rows[0].slug === b.tenant || String(t.rows[0].sip_domain ?? "").toLowerCase() === b.tenant);
      }
    }
    if (!u || !ok || u.disabled || !tenantOk) {
      const what = b.extension ? "The company, extension or password is not correct" : "The e-mail or password is not correct";
      throw new Problem(401, "invalid_credentials", "Sign-in failed", what);
    }
    await ctx.db.platform((c) => c.query("SELECT auth_record_login($1)", [u.id]));
    return u.id as string;
  };

  /** The signed-in user (with their own extension number) and the tenants they can open. */
  const whoAmI = async (p: Principal) => {
    let tenants: Array<{ id: string; slug: string; name: string; sip_domain: string | null }>;
    const site = await ctx.site.company();
    if (isPlatformAdmin(p)) {
      if (ctx.site.appliance) {
        // The system admin of an appliance sees only its company (none before setup).
        tenants = site ? [{ id: site.id, slug: site.slug, name: site.name, sip_domain: site.sip_domain }] : [];
      } else {
        const r = await ctx.db.platform((c) =>
          c.query("SELECT id, slug, name, sip_domain FROM platform_list_tenants($1)", [p.id]),
        );
        tenants = r.rows;
      }
    } else {
      const r = await ctx.db.tenant(p.tenant_id!, (c) => c.query("SELECT id, slug, name, sip_domain FROM tenants"));
      tenants = r.rows;
    }
    let extension: string | null = null;
    if (p.sip_subscriber_id && p.tenant_id) {
      const r = await ctx.db.tenant(p.tenant_id, (c) =>
        c.query("SELECT username FROM sip_subscribers WHERE id = $1", [p.sip_subscriber_id]),
      );
      extension = r.rows[0]?.username ?? null;
    }
    // site.company_id: the company whose pages the console shows without a company in the URL
    // (appliance), the person's own company for company accounts; null when there is none yet or
    // with ZC_DEPLOYMENT=multi.
    const companyId = ctx.site.appliance ? (p.tenant_id ?? site?.id ?? null) : null;
    return {
      user: { ...p, extension },
      tenants,
      site: { deployment: ctx.cfg.deployment, company_id: companyId, setup_needed: ctx.site.appliance && !site },
    };
  };

  const loginLimit = { config: { rateLimit: { max: 10, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } } };

  api.post("/auth/login", loginLimit, async (req, reply) => {
    const body = parse(Login, req.body);
    const userId = await checkLogin(body);
    const token = await ctx.sessions.create({ user_id: userId, created_at: Date.now() });
    reply.setCookie(SESSION_COOKIE, token, cookieOpts);
    return { ok: true };
  });

  // Sign-in for native clients (Chrome extension, Android, desktop): a bearer token instead of
  // the browser cookie. It is the same kind of session (same store, roles and sign-out on
  // disable) with a longer sliding idle lifetime, so a phone stays registered for calls.
  api.post("/auth/token", loginLimit, async (req, reply) => {
    const body = parse(TokenLogin, req.body);
    const userId = await checkLogin(body);
    const ttl = ctx.cfg.clientTokenTtlSeconds;
    const token = await ctx.sessions.create({ user_id: userId, created_at: Date.now(), client: body.client, device_name: body.device_name, ttl });
    const r = await ctx.db.platform((c) => c.query("SELECT * FROM auth_load_user($1)", [userId]));
    const u = r.rows[0];
    const p: Principal = { id: u.id, tenant_id: u.tenant_id, email: u.email, display_name: u.display_name, roles: u.roles, sip_subscriber_id: u.sip_subscriber_id };
    req.log.info({ user: userId, client: body.client, by: body.extension ? "extension" : "email" }, "client token issued");
    reply.header("Cache-Control", "no-store");
    return { access_token: token, token_type: "Bearer", expires_in: ttl, ...(await whoAmI(p)) };
  });

  // Ends the session of the bearer token (or cookie) the request carries.
  api.post("/auth/token/revoke", async (req, reply) => {
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    return reply.status(204).send();
  });

  api.post("/auth/logout", async (req, reply) => {
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.status(204).send();
  });

  // The signed-in user and the tenants they can open.
  api.get("/auth/me", async (req) => whoAmI(requireUser(req)));

  // The console's start-up check: like /auth/me, but "not signed in" is an answer (204), not an
  // error, so loading the sign-in page doesn't log a failed request in the browser console.
  api.get("/auth/session", async (req, reply) => (req.principal ? whoAmI(req.principal) : reply.status(204).send()));

  api.post(
    "/auth/password",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const p = requireUser(req);
      const body = parse(ChangePassword, req.body);
      const r = await ctx.db.platform((c) => c.query("SELECT password_hash FROM auth_find_user($1)", [p.email]));
      if (!(await verifyPassword(r.rows[0]?.password_hash ?? null, body.current_password))) {
        throw badRequest("Current password is not correct", [{ field: "current_password", message: "Not correct" }]);
      }
      const why = passwordProblem(body.new_password);
      if (why) throw badRequest(why, [{ field: "new_password", message: why }]);
      const h = await hashPassword(body.new_password);
      await ctx.db.platform((c) => c.query("SELECT auth_set_own_password($1, $2)", [p.id, h]));
      return reply.status(204).send();
    },
  );

  api.get("/auth/jwks.json", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=600");
    return ctx.issuer.jwks();
  });
}
