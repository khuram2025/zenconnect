import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { makeEvent } from "../events/envelope.js";
import { audit } from "../lib/audit.js";
import { parse, z } from "../lib/validate.js";

// The language the phone system speaks in this company (migration 158): voicemail phrases and the short messages
// before a call ends. pbx-provisioner renders it (features.spoken_language). A department's callers and a person's own
// mailbox can have another one (departments.language, web_users.language).

type P = { Params: { tid: string } };
const Body = z.object({ language: z.enum(["en", "ar"]) });

export async function spokenLanguageRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P>("/tenants/:tid/spoken-language", async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, ["tenant_admin", "supervisor"]);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query<{ language: string }>("SELECT language FROM pbx_spoken_language WHERE tenant_id = $1", [tid]);
      return { language: r.rows[0]?.language ?? "en" };
    });
  });

  api.put<P>("/tenants/:tid/spoken-language", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, ["tenant_admin"]);
    const { language } = parse(Body, req.body);
    await ctx.db.tenant(tid, async (c) => {
      await c.query(
        `INSERT INTO pbx_spoken_language (tenant_id, language, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET language = EXCLUDED.language, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, language, principal.id]);
      await audit(c, tid, principal.id, "spoken_language.updated", "spoken_language", { language });
    });
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "routing.updated", subject: "routing/spoken_language",
      data: { tenant_id: tid, what: "spoken_language" } });
    await ctx.bus.publish(ev.subject, ev.envelope);
    return { language };
  });
}
