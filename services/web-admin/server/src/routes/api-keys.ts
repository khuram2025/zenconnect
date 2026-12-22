import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { AI_SCOPE, newKey, SCOPES, type ApiKeyAuth } from "../public/keys.js";

/**
 * API keys for the public REST API (build plan P3-13, migration 085, ADR 0028): a company's
 * administrators and developers create keys with scopes and a per-minute limit, and revoke them.
 * The key is returned once; the server keeps only its hash.
 */

const MANAGERS: Role[] = ["tenant_admin", "developer", "integration_admin"];

const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(Object.keys(SCOPES) as [string, ...string[]])).min(1).max(10),
  rate_per_minute: z.number().int().min(1).max(6000).optional(),
  expires_in_days: z.number().int().min(1).max(730).optional(),
}).strict();

const patchBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  rate_per_minute: z.number().int().min(1).max(6000).optional(),
}).strict();

const COLS = `id, name, 'zck_' || prefix || '_…' AS key_hint, prefix, scopes, rate_per_minute, expires_at, revoked_at,
              last_used_at, created_at, created_by`;

interface KeyOut {
  id: string; name: string; key_hint: string; prefix: string; scopes: string[]; rate_per_minute: number;
  expires_at: Date | null; revoked_at: Date | null; last_used_at: Date | null; created_at: Date; created_by: string | null;
}

/** Keys of approved AI tools are the administrator's, on their own list (routes/ai-tools.ts). */
const ORDINARY = `NOT ('${AI_SCOPE}' = ANY (scopes))`;

const status = (k: KeyOut) =>
  k.revoked_at ? "revoked" : k.expires_at && k.expires_at.getTime() <= Date.now() ? "expired" : "active";
const out = ({ prefix: _p, ...k }: KeyOut) => ({ ...k, status: status({ prefix: _p, ...k }) });

export async function apiKeyRoutes(app: FastifyInstance, ctx: Ctx & { apiKeys: ApiKeyAuth }) {
  app.get("/api-scopes", async () => ({
    items: Object.entries(SCOPES).map(([scope, description]) => ({ scope, description })),
  }));

  app.get<{ Params: { tid: string } }>("/tenants/:tid/api-keys", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, MANAGERS);
    const rows = await ctx.db.tenant(tid, (c) =>
      c.query<KeyOut>(`SELECT ${COLS} FROM api_keys WHERE ${ORDINARY} ORDER BY created_at DESC LIMIT 500`));
    return { items: rows.rows.map(out), next_cursor: null };
  });

  app.post<{ Params: { tid: string } }>("/tenants/:tid/api-keys", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MANAGERS);
    const b = parse(createBody, req.body);
    const k = newKey();
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<KeyOut>(
        `INSERT INTO api_keys (tenant_id, name, prefix, secret_sha256, scopes, rate_per_minute, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7::int) END, $8)
         RETURNING ${COLS}`,
        [tid, b.name, k.prefix, k.sha256, [...new Set(b.scopes)].sort(), b.rate_per_minute ?? 120, b.expires_in_days ?? null, principal.id],
      );
      const x = r.rows[0]!;
      await audit(c, tid, principal.id, "api_key.created", x.id, { name: b.name, scopes: x.scopes, rate_per_minute: x.rate_per_minute });
      return x;
    });
    reply.status(201);
    // The key itself, once. It cannot be shown again.
    return { ...out(row), key: k.key };
  });

  app.patch<{ Params: { tid: string; id: string } }>("/tenants/:tid/api-keys/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MANAGERS);
    if (!isUuid(id)) throw notFound("API key");
    const b = parse(patchBody, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<KeyOut>(
        `UPDATE api_keys SET name = coalesce($2, name), rate_per_minute = coalesce($3, rate_per_minute)
          WHERE id = $1 AND revoked_at IS NULL AND ${ORDINARY} RETURNING ${COLS}`, [id, b.name ?? null, b.rate_per_minute ?? null]);
      const x = r.rows[0];
      if (!x) {
        const e = await c.query(`SELECT 1 FROM api_keys WHERE id = $1 AND ${ORDINARY}`, [id]);
        throw e.rowCount ? conflict("revoked", "A revoked key cannot be changed") : notFound("API key");
      }
      await audit(c, tid, principal.id, "api_key.updated", id, b);
      return x;
    });
    ctx.apiKeys.forget(row.prefix);
    return out(row);
  });

  app.post<{ Params: { tid: string; id: string } }>("/tenants/:tid/api-keys/:id/revoke", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MANAGERS);
    if (!isUuid(id)) throw notFound("API key");
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<KeyOut>(
        `UPDATE api_keys SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL AND ${ORDINARY} RETURNING ${COLS}`,
        [id, principal.id]);
      const x = r.rows[0];
      if (!x) {
        const e = await c.query<KeyOut>(`SELECT ${COLS} FROM api_keys WHERE id = $1 AND ${ORDINARY}`, [id]);
        if (!e.rows[0]) throw notFound("API key");
        return e.rows[0]; // already revoked: same answer again
      }
      await audit(c, tid, principal.id, "api_key.revoked", id, { name: x.name });
      return x;
    });
    ctx.apiKeys.forget(row.prefix);
    return out(row);
  });
}
