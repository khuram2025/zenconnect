import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { makeEvent } from "../events/envelope.js";
import { isUuid, type Tx } from "../lib/db.js";
import { Problem, conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { renderDocs } from "./docs.js";
import { scimRoutes } from "./scim.js";
import { hasScope, type ApiKeyAuth, type ApiKeyPrincipal } from "./keys.js";
import { PUBLIC_SPEC } from "./spec.gen.js";

/**
 * Public REST API for a company's own systems (build plan P3-13, ADR 0028), under /api/public:
 *   GET  /docs                     developer portal, rendered from openapi-public.json
 *   GET  /v1/openapi.json          the same OpenAPI document
 *   /v1/me, /v1/callbacks...       API-key calls (Authorization: Bearer zck_...)
 * No session cookie and no CSRF header: the key is the only credential, and the API never answers
 * CORS preflights, so a browser on another site cannot call it with a key it does not hold.
 */

declare module "fastify" {
  interface FastifyRequest {
    apiKey: ApiKeyPrincipal | null;
  }
}

export const API_VERSION = "1";

/** Method and path (OpenAPI style) of every key-authenticated route, for the spec parity test. */
export const REGISTERED: Array<{ method: string; path: string }> = [];
export const CALLBACK_SUBJECTS = ["zc.*.callback.requested", "zc.*.callback.cancelled"];

const unauthorized = (detail: string) => new Problem(401, "invalid_key", "API key required", detail);

const createBody = z.object({
  phone: z.string().regex(/^\+[0-9]{6,15}$/, "international format, for example +999555010203"),
  name: z.string().trim().min(1).max(80).optional(),
  queue_number: z.string().regex(/^[0-9]{2,8}$/, "a queue number").optional(),
  note: z.string().trim().min(1).max(500).optional(),
  not_before: z.string().datetime({ offset: true }).optional(),
  external_ref: z.string().min(1).max(100).optional(),
}).strict();

const COLS = "id, phone, name, queue_number, note, not_before, external_ref, status, created_at, updated_at";
interface Callback {
  id: string; phone: string; name: string | null; queue_number: string | null; note: string | null;
  not_before: Date | null; external_ref: string | null; status: string; created_at: Date; updated_at: Date;
}

/** Keyset cursor over (created_at, id), newest first. */
const encode = (c: Callback) => Buffer.from(`${c.created_at.toISOString()}|${c.id}`).toString("base64url");
function decode(s: string): [string, string] | null {
  const [at, id] = Buffer.from(s, "base64url").toString().split("|");
  return at && id && isUuid(id) && !Number.isNaN(Date.parse(at)) ? [at, id] : null;
}

export async function publicApiRoutes(app: FastifyInstance, ctx: Ctx & { apiKeys: ApiKeyAuth }) {
  const docs = renderDocs(PUBLIC_SPEC);
  app.decorateRequest("apiKey", null);

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("ZenConnect-Api-Version", API_VERSION);
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  app.get("/docs", async (_req, reply) => reply.type("text/html; charset=utf-8").send(docs));
  app.get("/v1/openapi.json", async () => PUBLIC_SPEC);

  /** API-key authentication and the per-key rate limit, for /v1 and /scim/v2. */
  const keyAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("WWW-Authenticate", 'Bearer realm="zenconnect"');
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
    if (!m) throw unauthorized("Send Authorization: Bearer <API key>");
    const v = await ctx.apiKeys.verify(m[1]!);
    if (!v.ok) {
      throw unauthorized(v.reason === "revoked" ? "This API key was revoked" : v.reason === "expired" ? "This API key has expired" : "This API key is not valid");
    }
    reply.removeHeader("WWW-Authenticate");
    const t = ctx.apiKeys.take(v.key);
    reply.header("X-RateLimit-Limit", String(v.key.rate_per_minute));
    if (!t.ok) {
      reply.header("X-RateLimit-Remaining", "0").header("X-RateLimit-Reset", String(t.retryAfter)).header("Retry-After", String(t.retryAfter));
      throw new Problem(429, "rate_limited", "Too many requests", `This key allows ${v.key.rate_per_minute} requests a minute`);
    }
    reply.header("X-RateLimit-Remaining", String(t.remaining)).header("X-RateLimit-Reset", String(t.reset));
    req.apiKey = v.key;
  };

  await app.register(async (scim) => scimRoutes(scim, ctx, keyAuth), { prefix: "/scim/v2" });

  await app.register(async (v1) => {
    v1.addHook("onRoute", (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      const path = r.url.replace(/^\/api\/public\/v1/, "").replace(/:([A-Za-z_]+)/g, "{$1}");
      for (const m of methods) {
        if (m === "HEAD") continue;
        if (!REGISTERED.some((x) => x.method === m.toLowerCase() && x.path === path)) REGISTERED.push({ method: m.toLowerCase(), path });
      }
    });
    v1.addHook("onRequest", keyAuth);

    const need = (req: FastifyRequest, scope: string): ApiKeyPrincipal => {
      const k = req.apiKey!;
      if (!hasScope(k.scopes, scope)) throw new Problem(403, "insufficient_scope", "Missing scope", `This key needs the ${scope} scope`);
      return k;
    };
    const publish = (k: ApiKeyPrincipal, event: "requested" | "cancelled", c: Callback) => {
      const { subject, envelope } = makeEvent({
        tenantId: k.tenant_id, domain: "callback", event, subject: c.id,
        data: {
          callback_id: c.id, phone: c.phone, name: c.name, queue_number: c.queue_number, note: c.note,
          not_before: c.not_before?.toISOString() ?? null, external_ref: c.external_ref, status: c.status,
          source: "public_api", api_key_id: k.key_id,
        },
      });
      return ctx.bus.publish(subject, envelope);
    };
    const auditKey = (c: Tx, k: ApiKeyPrincipal, action: string, target: string, detail: Record<string, unknown> = {}) =>
      c.query("INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, NULL, $2, $3, $4)",
        [k.tenant_id, action, target, JSON.stringify({ api_key_id: k.key_id, ...detail })]);

    v1.get("/me", async (req) => {
      const k = req.apiKey!;
      return { key_id: k.key_id, company_id: k.tenant_id, scopes: k.scopes, rate_per_minute: k.rate_per_minute, api_version: API_VERSION };
    });

    v1.post("/callbacks", async (req, reply) => {
      const k = need(req, "callbacks:write");
      const b = parse(createBody, req.body);
      const r = await ctx.db.tenant(k.tenant_id, async (c) => {
        if (b.queue_number) {
          const q = await c.query("SELECT 1 FROM acd_queues WHERE number = $1", [b.queue_number]);
          if (!q.rowCount) throw new Problem(422, "validation_failed", "Some fields need attention", "Check the highlighted fields", [{ field: "queue_number", message: "no queue has this number" }]);
        }
        const ins = await c.query<Callback>(
          `INSERT INTO api_callback_requests (tenant_id, phone, name, queue_number, note, not_before, external_ref, api_key_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
           RETURNING ${COLS}`,
          [k.tenant_id, b.phone, b.name ?? null, b.queue_number ?? null, b.note ?? null, b.not_before ?? null, b.external_ref ?? null, k.key_id]);
        if (ins.rows[0]) {
          await auditKey(c, k, "api.callback.requested", ins.rows[0].id);
          return { row: ins.rows[0], created: true };
        }
        const old = await c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE external_ref = $1`, [b.external_ref]);
        return { row: old.rows[0]!, created: false };
      });
      if (r.created) await publish(k, "requested", r.row);
      reply.status(r.created ? 201 : 200);
      return r.row;
    });

    v1.get<{ Querystring: { status?: string; limit?: string; cursor?: string } }>("/callbacks", async (req) => {
      const k = need(req, "callbacks:read");
      const { status, cursor } = req.query;
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      const errors: Array<{ field: string; message: string }> = [];
      if (status && !["requested", "cancelled", "completed"].includes(status)) errors.push({ field: "status", message: "requested, cancelled or completed" });
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) errors.push({ field: "limit", message: "1 to 200" });
      const after = cursor ? decode(cursor) : null;
      if (cursor && !after) errors.push({ field: "cursor", message: "not a cursor from this API" });
      if (errors.length) throw new Problem(422, "validation_failed", "Some fields need attention", "Check the highlighted fields", errors);
      const args: unknown[] = [];
      const where: string[] = [];
      if (status) { args.push(status); where.push(`status = $${args.length}`); }
      if (after) { args.push(after[0], after[1]); where.push(`(created_at, id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`); }
      args.push(limit + 1);
      const rows = (await ctx.db.tenant(k.tenant_id, (c) => c.query<Callback>(
        `SELECT ${COLS} FROM api_callback_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY created_at DESC, id DESC LIMIT $${args.length}`, args))).rows;
      const more = rows.length > limit;
      const items = rows.slice(0, limit);
      return { items, next_cursor: more ? encode(items[items.length - 1]!) : null };
    });

    v1.get<{ Params: { callback_id: string } }>("/callbacks/:callback_id", async (req) => {
      const k = need(req, "callbacks:read");
      if (!isUuid(req.params.callback_id)) throw notFound("Callback request");
      const r = await ctx.db.tenant(k.tenant_id, (c) => c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE id = $1`, [req.params.callback_id]));
      if (!r.rows[0]) throw notFound("Callback request");
      return r.rows[0];
    });

    v1.post<{ Params: { callback_id: string } }>("/callbacks/:callback_id/cancel", async (req) => {
      const k = need(req, "callbacks:write");
      if (!isUuid(req.params.callback_id)) throw notFound("Callback request");
      const r = await ctx.db.tenant(k.tenant_id, async (c) => {
        const cur = (await c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE id = $1 FOR UPDATE`, [req.params.callback_id])).rows[0];
        if (!cur) throw notFound("Callback request");
        if (cur.status === "cancelled") return { row: cur, changed: false };
        if (cur.status === "completed") throw conflict("already_completed", "The callback already happened");
        const u = await c.query<Callback>(
          `UPDATE api_callback_requests SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [cur.id]);
        await auditKey(c, k, "api.callback.cancelled", cur.id);
        return { row: u.rows[0]!, changed: true };
      });
      if (r.changed) await publish(k, "cancelled", r.row);
      return r.row;
    });
  }, { prefix: "/v1" });
}
