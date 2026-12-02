import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password.js";
import { isPlatformAdmin, requireUser } from "../auth/principal.js";
import { Problem, badRequest } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

export const SESSION_COOKIE = "zc_session";

const Login = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(256) });
const ChangePassword = z.object({ current_password: z.string().min(1), new_password: z.string() });

export async function authRoutes(api: FastifyInstance, ctx: Ctx) {
  const cookieOpts = {
    path: "/",
    httpOnly: true,
    secure: ctx.cfg.cookieSecure,
    sameSite: "strict" as const,
    maxAge: ctx.cfg.sessionTtlSeconds,
  };

  api.post(
    "/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute", keyGenerator: (r) => r.ip } } },
    async (req, reply) => {
      const body = parse(Login, req.body);
      const r = await ctx.db.platform((c) => c.query("SELECT * FROM auth_find_user($1)", [body.email]));
      const u = r.rows[0];
      const ok = await verifyPassword(u?.password_hash ?? null, body.password);
      if (!u || !ok || u.disabled) {
        throw new Problem(401, "invalid_credentials", "Sign-in failed", "The e-mail or password is not correct");
      }
      await ctx.db.platform((c) => c.query("SELECT auth_record_login($1)", [u.id]));
      const token = await ctx.sessions.create({ user_id: u.id, created_at: Date.now() });
      reply.setCookie(SESSION_COOKIE, token, cookieOpts);
      return { ok: true };
    },
  );

  api.post("/auth/logout", async (req, reply) => {
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.status(204).send();
  });

  // The signed-in user and the tenants they can open.
  api.get("/auth/me", async (req) => {
    const p = requireUser(req);
    let tenants: Array<{ id: string; slug: string; name: string; sip_domain: string | null }>;
    if (isPlatformAdmin(p)) {
      const r = await ctx.db.platform((c) =>
        c.query("SELECT id, slug, name, sip_domain FROM platform_list_tenants($1)", [p.id]),
      );
      tenants = r.rows;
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
    return { user: { ...p, extension }, tenants };
  });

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
