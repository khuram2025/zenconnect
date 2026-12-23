import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requirePlatformAdmin } from "../auth/principal.js";
import { hashPassword } from "../auth/password.js";
import { NEW_COMPANY_RULES, passwordProblemFor, startSignInRules } from "../auth/policy.js";
import { audit } from "../lib/audit.js";
import { badRequest, conflict } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent, PLATFORM } from "../events/envelope.js";
import { NewTenant } from "./platform.js";
import { SESSION_COOKIE } from "./auth.js";

const Setup = NewTenant.extend({
  admin: z.object({
    email: z.email().max(254).transform((s) => s.toLowerCase()),
    display_name: z.string().trim().min(1).max(120),
    password: z.string().max(256),
  }),
});

/**
 * The install itself: one company (appliance, the default) or several (multi).
 *
 * GET /site is public, so the sign-in page can greet people with the company's name and drop the
 * company code. POST /site/setup is the first-run screen of an appliance: the system admin from the
 * installer (ZC_BOOTSTRAP_ADMIN_*) names the company and creates its first admin, and is then signed in
 * as that admin, who belongs to the company and so can have an extension like everyone else.
 */
export async function siteRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get("/site", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const company = await ctx.site.company();
    return {
      deployment: ctx.cfg.deployment,
      company: company ? { name: company.name, slug: company.slug } : null,
      setup_needed: ctx.site.appliance && !company,
    };
  });

  api.post("/site/setup", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const p = requirePlatformAdmin(req);
    if (!ctx.site.appliance) throw conflict("not_appliance", "This install serves several companies; add them under Companies");
    ctx.site.forget();
    if (await ctx.site.company()) throw conflict("already_set_up", "This appliance already has its company");
    const b = parse(Setup, req.body);
    const why = passwordProblemFor(b.admin.password, NEW_COMPANY_RULES, { ...b.admin, company: b.name });
    if (why) throw badRequest(why, [{ field: "admin.password", message: why }]);
    const taken = await ctx.db.platform((c) => c.query("SELECT 1 FROM auth_find_user($1)", [b.admin.email]));
    if (taken.rowCount) throw badRequest("An account with this e-mail already exists", [{ field: "admin.email", message: "Already in use" }]);

    const r = await ctx.db.platform((c) =>
      c.query("SELECT platform_create_tenant($1, $2, $3, $4) AS id", [p.id, b.slug, b.name, b.sip_domain]),
    );
    const tid = r.rows[0].id as string;
    await startSignInRules(ctx.db, tid);
    ctx.site.forget();
    const ev = makeEvent({ tenantId: PLATFORM, domain: "admin", event: "tenant.created", subject: `tenant/${tid}`, data: { tenant_id: tid, slug: b.slug, name: b.name, sip_domain: b.sip_domain } });
    await ctx.bus.publish(ev.subject, ev.envelope);

    const h = await hashPassword(b.admin.password);
    const uid = await ctx.db.tenant(tid, async (c) => {
      const u = await c.query(
        `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [tid, b.admin.email, b.admin.display_name, h, ["tenant_admin", "supervisor"]],
      );
      const id = u.rows[0].id as string;
      await audit(c, tid, p.id, "site.setup", `web_user/${id}`, { email: b.admin.email, company: b.slug });
      return id;
    });

    // Continue as the company's admin: the system account stays for recovery only.
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    const token = await ctx.sessions.create({ user_id: uid, created_at: Date.now() });
    reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, secure: ctx.cfg.cookieSecure, sameSite: "strict", maxAge: ctx.cfg.sessionTtlSeconds });
    reply.status(201);
    return { company: { id: tid, slug: b.slug, name: b.name, sip_domain: b.sip_domain }, admin: { id: uid, email: b.admin.email } };
  });
}
