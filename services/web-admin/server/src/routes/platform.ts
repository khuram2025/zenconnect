import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requirePlatformAdmin } from "../auth/principal.js";
import { generatePassword, hashPassword, passwordProblem } from "../auth/password.js";
import { startSignInRules } from "../auth/policy.js";
import { badRequest, conflict, notFound } from "../lib/problem.js";
import { isUuid } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent, PLATFORM } from "../events/envelope.js";

/** Short names the console uses as its own top-level paths (/login, /platform, /api ...). The web app's
 * links are /<short name>/<page>, so a company may not take one of these. Keep in step with
 * web/src/lib/session.ts RESERVED_SLUGS (with COMPANY_SECTIONS). */
export const RESERVED_SLUGS = new Set([
  "account", "admin", "api", "app", "assets", "auth", "favicon", "healthz", "help", "login", "logout",
  "platform", "readyz", "settings", "setup", "static", "svc", "t", "design-system", "status", "connect-ai-tool",
  // A company's pages, which an appliance shows at the top level (/phone, /ai): COMPANY_SECTIONS there.
  "overview", "assistant", "extensions", "lines", "email", "users", "queues", "ivr", "receptionist", "hours", "integrations", "ai",
  "workforce", "schedule",
  "phones", "calls", "audit", "wallboard", "reports", "inbox", "campaigns", "channels", "agent", "team", "phone",
  "call-rules", "departments", "analytics", "quality", "intelligence", "meet", "live-team", "recording", "dial-codes", "ai-agents", "system",
]);

const domainRe = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export const NewTenant = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z.string().trim().regex(/^[a-z][a-z0-9-]{1,30}$/, "Lower-case letters, digits and dashes, starting with a letter")
    .refine((s) => !RESERVED_SLUGS.has(s), "This short name is used by the console itself; pick another"),
  sip_domain: z.string().trim().toLowerCase().regex(domainRe, "A domain such as acme.local or pbx.acme.com"),
});
const RenameTenant = z.object({ name: z.string().trim().min(2).max(80) });
const NewAdmin = z.object({
  email: z.email().max(254).transform((s) => s.toLowerCase()),
  display_name: z.string().trim().min(1).max(120),
  password: z.string().optional(),
});

export async function platformRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get("/platform/tenants", async (req) => {
    const p = requirePlatformAdmin(req);
    const r = await ctx.db.platform((c) => c.query("SELECT * FROM platform_list_tenants($1)", [p.id]));
    return { items: r.rows.map((t) => ({ ...t, extension_count: Number(t.extension_count), user_count: Number(t.user_count) })), next_cursor: null };
  });

  api.post("/platform/tenants", async (req, reply) => {
    const p = requirePlatformAdmin(req);
    // An appliance serves one company; the setup screen creates it.
    if (ctx.site.appliance && (ctx.site.forget(), await ctx.site.company())) {
      throw conflict("one_company", "This appliance serves one company. Set ZC_DEPLOYMENT=multi to host several.");
    }
    const b = parse(NewTenant, req.body);
    const r = await ctx.db.platform((c) =>
      c.query("SELECT platform_create_tenant($1, $2, $3, $4) AS id", [p.id, b.slug, b.name, b.sip_domain]),
    );
    const id = r.rows[0].id as string;
    await startSignInRules(ctx.db, id);
    ctx.site.forget();
    const ev = makeEvent({ tenantId: PLATFORM, domain: "admin", event: "tenant.created", subject: `tenant/${id}`, data: { tenant_id: id, slug: b.slug, name: b.name, sip_domain: b.sip_domain } });
    await ctx.bus.publish(ev.subject, ev.envelope);
    reply.status(201);
    return { id, ...b, extension_count: 0, user_count: 0 };
  });

  api.patch<{ Params: { id: string } }>("/platform/tenants/:id", async (req) => {
    const p = requirePlatformAdmin(req);
    if (!isUuid(req.params.id)) throw notFound("Tenant");
    const b = parse(RenameTenant, req.body);
    await ctx.db.platform((c) => c.query("SELECT platform_rename_tenant($1, $2, $3)", [p.id, req.params.id, b.name]));
    return { id: req.params.id, name: b.name };
  });

  api.get("/platform/admins", async (req) => {
    const p = requirePlatformAdmin(req);
    const r = await ctx.db.platform((c) => c.query("SELECT * FROM platform_list_admins($1)", [p.id]));
    return { items: r.rows, next_cursor: null };
  });

  api.post("/platform/admins", async (req, reply) => {
    const p = requirePlatformAdmin(req);
    const b = parse(NewAdmin, req.body);
    const password = b.password || generatePassword(16);
    const why = passwordProblem(password);
    if (why) throw badRequest(why, [{ field: "password", message: why }]);
    const h = await hashPassword(password);
    const r = await ctx.db.platform((c) =>
      c.query("SELECT platform_create_admin($1, $2, $3, $4) AS id", [p.id, b.email, b.display_name, h]),
    );
    reply.status(201);
    return { id: r.rows[0].id, email: b.email, display_name: b.display_name, ...(b.password ? {} : { initial_password: password }) };
  });
}
