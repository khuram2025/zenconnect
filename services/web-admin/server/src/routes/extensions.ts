import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { generatePassword, sipPasswordProblem } from "../auth/password.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/problem.js";
import type { Tx } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

type P = { Params: { tid: string; id: string } };
const md5 = (s: string) => createHash("md5").update(s).digest("hex");

const NewExt = z.object({
  extension: z.string().trim().regex(/^[0-9]{3,6}$/, "3 to 6 digits"),
  display_name: z.string().trim().min(1).max(80),
  record_calls: z.boolean().default(false),
  sip_password: z.string().max(64).optional(),
});
const ResetSip = z.object({ sip_password: z.string().max(64).optional() });
const EditExt = z.object({
  display_name: z.string().trim().min(1).max(80).optional(),
  record_calls: z.boolean().optional(),
});

const COLS = `s.id::text, s.username AS extension, s.domain, s.display_name, s.record_calls, s.created_at,
              u.id AS user_id, u.display_name AS user_name, u.email AS user_email`;

export async function domainOf(c: Tx, tid: string): Promise<string> {
  const r = await c.query("SELECT sip_domain FROM tenants WHERE id = $1", [tid]);
  const d = r.rows[0]?.sip_domain;
  if (!d) throw notFound("Tenant SIP domain");
  return d;
}

/** A typed SIP password must pass the rules; an empty one means "generate one". */
function customSip(p: string | undefined): string | null {
  if (!p) return null;
  const why = sipPasswordProblem(p);
  if (why) throw badRequest(why, [{ field: "sip_password", message: why }]);
  return p;
}

/**
 * HA1 hashes only (ADR 0002): the plain SIP password is never stored. A generated one is returned once;
 * a custom one the admin typed is not echoed back.
 */
export function credentials(ext: string, domain: string, custom: string | null = null) {
  const password = custom ?? generatePassword(20);
  return { password, ha1: md5(`${ext}:${domain}:${password}`), ha1b: md5(`${ext}@${domain}:${domain}:${password}`) };
}

export async function extensionRoutes(api: FastifyInstance, ctx: Ctx) {
  const publish = async (tid: string, event: string, data: Record<string, unknown>, actor: string) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event, subject: `extension/${data.extension}`, data: { ...data, actor_user_id: actor } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };

  api.get<P>("/tenants/:tid/extensions", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(`SELECT ${COLS} FROM sip_subscribers s LEFT JOIN web_users u ON u.sip_subscriber_id = s.id ORDER BY s.username`),
    );
    return { items: r.rows, next_cursor: null };
  });

  api.post<P>("/tenants/:tid/extensions", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(NewExt, req.body);
    const custom = customSip(b.sip_password);
    const out = await ctx.db.tenant(tid, async (c) => {
      const domain = await domainOf(c, tid);
      const used = await c.query("SELECT 'Ring group' AS kind, name FROM ring_groups WHERE number = $1 UNION ALL SELECT 'Paging group', name FROM paging_groups WHERE number = $1", [b.extension]);
      if (used.rows[0]) throw badRequest(`${used.rows[0].kind} \u201c${used.rows[0].name}\u201d already uses ${b.extension}`, [{ field: "extension", message: "Number in use" }]);
      const cr = credentials(b.extension, domain, custom);
      const r = await c.query(
        `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name, record_calls)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text, username AS extension, domain, display_name, record_calls, created_at`,
        [tid, b.extension, domain, cr.ha1, cr.ha1b, b.display_name, b.record_calls],
      );
      await audit(c, tid, principal.id, "pbx.extension_created", `extension/${b.extension}`, { display_name: b.display_name, custom_password: !!custom });
      return { ...r.rows[0], ...(custom ? { custom_password: true } : { sip_password: cr.password }) };
    });
    await publish(tid, "extension.created", { extension: out.extension, domain: out.domain, display_name: out.display_name, record_calls: out.record_calls }, principal.id);
    reply.status(201);
    return out;
  });

  api.patch<P>("/tenants/:tid/extensions/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const b = parse(EditExt, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `UPDATE sip_subscribers SET display_name = coalesce($2, display_name), record_calls = coalesce($3, record_calls)
          WHERE id = $1 RETURNING id::text, username AS extension, domain, display_name, record_calls, created_at`,
        [id, b.display_name ?? null, b.record_calls ?? null],
      );
      if (!r.rows[0]) throw notFound("Extension");
      await audit(c, tid, principal.id, "pbx.extension_updated", `extension/${r.rows[0].extension}`, b);
      return r.rows[0];
    });
    await publish(tid, "extension.updated", { extension: row.extension, domain: row.domain, display_name: row.display_name, record_calls: row.record_calls }, principal.id);
    return row;
  });

  api.post<P>("/tenants/:tid/extensions/:id/reset_password", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const custom = customSip(parse(ResetSip, req.body).sip_password);
    const out = await ctx.db.tenant(tid, async (c) => {
      const cur = await c.query("SELECT username, domain FROM sip_subscribers WHERE id = $1", [id]);
      const s = cur.rows[0];
      if (!s) throw notFound("Extension");
      const cr = credentials(s.username, s.domain, custom);
      await c.query("UPDATE sip_subscribers SET ha1 = $2, ha1b = $3 WHERE id = $1", [id, cr.ha1, cr.ha1b]);
      await audit(c, tid, principal.id, "pbx.extension_password_reset", `extension/${s.username}`, { custom: !!custom });
      return { extension: s.username as string, domain: s.domain as string, password: cr.password };
    });
    await publish(tid, "extension.updated", { extension: out.extension, domain: out.domain, credentials_changed: true }, principal.id);
    return { extension: out.extension, domain: out.domain, ...(custom ? { custom_password: true } : { sip_password: out.password }) };
  });

  api.delete<P>("/tenants/:tid/extensions/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM sip_subscribers WHERE id = $1 RETURNING username AS extension, domain", [id]);
      if (!r.rows[0]) throw notFound("Extension");
      await audit(c, tid, principal.id, "pbx.extension_deleted", `extension/${r.rows[0].extension}`);
      return r.rows[0];
    });
    await publish(tid, "extension.deleted", { extension: row.extension, domain: row.domain }, principal.id);
    return reply.status(204).send();
  });
}
