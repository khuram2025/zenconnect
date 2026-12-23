import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { AI_TOOLS, aiOff } from "../public/ai-tools.js";
import { AI_SCOPE, newKey, type ApiKeyAuth } from "../public/keys.js";
import { RATE } from "../public/oauth.js";

/**
 * Outside AI tools a company approved (ADR 0174): administrators approve a tool, choose what it may do, change
 * that, and end the connection. Each has its own key for /api/public/mcp, shown once.
 */

export const allowed = z.array(z.enum(AI_TOOLS.map((t) => t.name) as [string, ...string[]])).min(1, "choose at least one").max(AI_TOOLS.length);
const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  allowed,
  expires_in_days: z.number().int().min(1).max(730).optional(),
}).strict();
const patchBody = z.object({ allowed }).strict();

const LIST = `
  SELECT a.id, k.name, CASE WHEN a.client_id IS NULL THEN 'zck_' || k.prefix || '_…' END AS key_hint,
         substring(a.client_id FROM '^https://([^/]+)/') AS signs_in_from,
         a.client_id IS NOT NULL AND NOT ai_tool_sign_in_ok(a.tenant_id, a.client_id, a.person_id) AS paused, a.allowed, k.expires_at, k.revoked_at, k.last_used_at, a.created_at,
         coalesce(u.display_name, u.email::text) AS approved_by, k.prefix
    FROM ai_tool_connections a JOIN api_keys k ON k.id = a.api_key_id LEFT JOIN web_users u ON u.id = a.approved_by`;
interface Row {
  id: string; name: string; key_hint: string | null; signs_in_from: string | null; paused: boolean; allowed: string[]; expires_at: Date | null; revoked_at: Date | null;
  last_used_at: Date | null; created_at: Date; approved_by: string | null; prefix: string;
}
const out = ({ prefix: _p, revoked_at, paused, ...r }: Row) => ({
  ...r, status: revoked_at ? "ended" : r.expires_at && r.expires_at.getTime() <= Date.now() ? "expired" : paused ? "paused" : "active",
});
export const inOrder = (names: string[]) => AI_TOOLS.map((t) => t.name).filter((n) => names.includes(n));

export async function aiToolRoutes(app: FastifyInstance, ctx: Ctx & { apiKeys: ApiKeyAuth }) {
  app.get<{ Params: { tid: string } }>("/tenants/:tid/ai-tools", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    return ctx.db.tenant(tid, async (c) => ({
      items: (await c.query<Row>(`${LIST} ORDER BY k.revoked_at NULLS FIRST, a.created_at DESC LIMIT 200`)).rows.map(out),
      permissions: AI_TOOLS.map(({ name, title, kind, plain }) => ({ name, title, kind, description: plain })),
      path: "/api/public/mcp",
      ai_off: await aiOff(c),
    }));
  });

  app.post<{ Params: { tid: string } }>("/tenants/:tid/ai-tools", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(createBody, req.body);
    const k = newKey();
    const row = await ctx.db.tenant(tid, async (c) => {
      const key = (await c.query<{ id: string }>(
        `INSERT INTO api_keys (tenant_id, name, prefix, secret_sha256, scopes, rate_per_minute, expires_at, created_by)
         VALUES ($1, $2, $3, $4, ARRAY[$5::text], $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7::int) END, $8) RETURNING id`,
        [tid, b.name, k.prefix, k.sha256, AI_SCOPE, RATE, b.expires_in_days ?? null, principal.id])).rows[0]!;
      const a = (await c.query<{ id: string }>(
        "INSERT INTO ai_tool_connections (tenant_id, api_key_id, allowed, approved_by) VALUES ($1, $2, $3, $4) RETURNING id",
        [tid, key.id, inOrder(b.allowed), principal.id])).rows[0]!;
      await audit(c, tid, principal.id, "ai_tool.approved", a.id, { name: b.name, allowed: inOrder(b.allowed) });
      return (await c.query<Row>(`${LIST} WHERE a.id = $1`, [a.id])).rows[0]!;
    });
    reply.status(201);
    return { ...out(row), key: k.key };
  });

  /** The connection, for a change; refuses one that has ended. */
  const load = async (c: { query: any }, id: string): Promise<Row> => {
    const row = isUuid(id) ? ((await c.query(`${LIST} WHERE a.id = $1`, [id])).rows[0] as Row | undefined) : undefined;
    if (!row) throw notFound("AI tool");
    return row;
  };

  app.patch<{ Params: { tid: string; id: string } }>("/tenants/:tid/ai-tools/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(patchBody, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const old = await load(c, id);
      if (old.revoked_at) throw conflict("ended", "This connection has ended. Approve the tool again");
      const names = inOrder(b.allowed);
      await c.query("UPDATE ai_tool_connections SET allowed = $2, approved_by = $3, updated_at = now() WHERE id = $1", [id, names, principal.id]);
      await audit(c, tid, principal.id, "ai_tool.changed", id, { name: old.name, allowed: names, before: old.allowed });
      return out(await load(c, id));
    });
  });

  app.post<{ Params: { tid: string; id: string } }>("/tenants/:tid/ai-tools/:id/revoke", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const row = await ctx.db.tenant(tid, async (c) => {
      const old = await load(c, id);
      if (old.revoked_at) return old; // already ended: same answer again
      await c.query("UPDATE api_keys SET revoked_at = now(), revoked_by = $2 WHERE id = (SELECT api_key_id FROM ai_tool_connections WHERE id = $1)", [id, principal.id]);
      await audit(c, tid, principal.id, "ai_tool.ended", id, { name: old.name });
      return load(c, id);
    });
    ctx.apiKeys.forget(row.prefix);
    return out(row);
  });
}
