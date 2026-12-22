import type { Ctx } from "../app.js";
import { makeEvent } from "../events/envelope.js";
import { isUuid, type Tx } from "../lib/db.js";
import { Problem, conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { allCallsSql, filters, toItem, encodeKey, decodeKey, type CallRow } from "../routes/analytics-calls.js";
import { serviceUrl } from "../routes/services.js";
import type { ApiKeyPrincipal } from "./keys.js";

/**
 * What outside systems can read and change, in one place, so the public REST API (api.ts, ADR 0028) and the
 * tools for outside AI (mcp.ts, ADR 0174) give the same answers under the same rules. Each function takes
 * the key that asks and runs under that key's company (RLS); checking what the key may do is the caller's job.
 */

type Fields = Array<{ field: string; message: string }>;
const invalid = (errors: Fields) => new Problem(422, "validation_failed", "Some fields need attention", "Check the highlighted fields", errors);

/** Where a request came from, written in the event and the audit log. */
export type Via = "public_api" | "ai_tool";

const auditKey = (c: Tx, k: ApiKeyPrincipal, via: Via, action: string, target: string) =>
  c.query("INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, NULL, $2, $3, $4)",
    [k.tenant_id, action, target, JSON.stringify({ api_key_id: k.key_id, ...(via === "ai_tool" ? { via } : {}) })]);

const limitField = z.coerce.number().int().min(1, "1 to 200").max(200, "1 to 200").default(50);
const searchText = z.string().trim().max(60).optional();
const time = z.string().datetime({ offset: true, message: "a time with its zone, for example 2027-01-31T08:00:00Z" });
const QUEUE_NUMBER = /^[0-9]{2,8}$/;

// ---- people ----------------------------------------------------------------------------------------

/** One extension and who has it. People marked hidden in the company directory are never listed. */
export interface PublicPerson { extension: string; name: string; email: string | null; departments: string[] }

const PEOPLE = `
  SELECT s.username AS extension, coalesce(u.display_name, s.display_name, 'Extension ' || s.username) AS name, u.email::text AS email,
         ARRAY(SELECT d.name FROM department_members m JOIN departments d ON d.id = m.department_id WHERE m.user_id = u.id ORDER BY d.name) AS departments
    FROM sip_subscribers s
    LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
   WHERE NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)`;

const peopleQuery = z.object({ q: searchText, limit: limitField, cursor: z.string().max(100).optional() });

export async function listPeople(ctx: Ctx, k: ApiKeyPrincipal, query: unknown) {
  const { q, limit, cursor } = parse(peopleQuery, query);
  const after = cursor ? Buffer.from(cursor, "base64url").toString() : "";
  if (cursor && !/^[A-Za-z0-9._-]{1,64}$/.test(after)) throw invalid([{ field: "cursor", message: "not a cursor from this API" }]);
  const text = (q ?? "").replace(/[%_\\]/g, "");
  const rows = (await ctx.db.tenant(k.tenant_id, (c) => c.query<PublicPerson>(
    `SELECT * FROM (${PEOPLE}) p
      WHERE ($1 = '' OR extension LIKE $1 || '%' OR name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%') AND ($2 = '' OR extension > $2)
      ORDER BY extension LIMIT $3`, [text, after, limit + 1]))).rows;
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit ? Buffer.from(items[items.length - 1]!.extension).toString("base64url") : null };
}

export async function getPerson(ctx: Ctx, k: ApiKeyPrincipal, extension: string): Promise<PublicPerson> {
  const r = await ctx.db.tenant(k.tenant_id, (c) => c.query<PublicPerson>(`SELECT * FROM (${PEOPLE}) p WHERE extension = $1`, [extension]));
  if (!r.rows[0]) throw notFound("Extension");
  return r.rows[0];
}

// ---- queues ----------------------------------------------------------------------------------------

export interface QueueLive {
  waiting: number; longest_wait_seconds: number; agents_signed_in: number; agents_available: number; agents_on_call: number;
  offered_today: number; answered_today: number; abandoned_today: number; service_level_pct: number | null; average_wait_seconds: number | null; at: string;
}
/** `live` is null while the queue service cannot be reached: the queue itself still exists. */
export interface PublicQueue { number: string; name: string; enabled: boolean; answer_target_seconds: number; live: QueueLive | null }

interface Stats {
  number: string; waiting: number; longest_wait_seconds: number; agents: { logged_in: number; available: number; on_call: number };
  today: { offered: number; answered: number; abandoned: number }; service_level_pct: number | null; avg_wait_seconds: number | null; at: string;
}

/** The queue service's own figures, kept for a moment so many keys asking at once cost one read. */
const LIVE_MS = 2_000;
const liveCache = new WeakMap<object, Map<string, { at: number; stats: Promise<Map<string, Stats>> }>>();
async function liveStats(ctx: Ctx, tid: string): Promise<Map<string, Stats>> {
  let cache = liveCache.get(ctx.db);
  if (!cache) liveCache.set(ctx.db, (cache = new Map()));
  const hit = cache.get(tid);
  if (hit && Date.now() - hit.at < LIVE_MS) return hit.stats;
  const load = async () => {
    const base = serviceUrl("acd");
    if (!base) return new Map<string, Stats>();
    try {
      const token = await ctx.issuer.mint({ sub: "service:web-admin", aud: "acd", tid, roles: ["supervisor"], ttlSeconds: 60 });
      const res = await fetch(`${base}/api/v1/tenants/${tid}/wallboard`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3_000) });
      if (!res.ok) return new Map<string, Stats>();
      const body = (await res.json()) as { queues?: Stats[] };
      return new Map((body.queues ?? []).map((q) => [q.number, q]));
    } catch { return new Map<string, Stats>(); }
  };
  if (cache.size > 1_000) cache.clear();
  const stats = load();
  cache.set(tid, { at: Date.now(), stats });
  return stats;
}

export async function listQueues(ctx: Ctx, k: ApiKeyPrincipal): Promise<{ items: PublicQueue[] }> {
  const rows = (await ctx.db.tenant(k.tenant_id, (c) => c.query<{ number: string; name: string; enabled: boolean; sla: number }>(
    "SELECT number, display_name AS name, enabled, sla_seconds AS sla FROM acd_queues ORDER BY number"))).rows;
  const live = rows.length ? await liveStats(ctx, k.tenant_id) : new Map<string, Stats>();
  return {
    items: rows.map((q) => {
      const s = live.get(q.number);
      return {
        number: q.number, name: q.name, enabled: q.enabled, answer_target_seconds: q.sla,
        live: s ? {
          waiting: s.waiting, longest_wait_seconds: s.longest_wait_seconds,
          agents_signed_in: s.agents.logged_in, agents_available: s.agents.available, agents_on_call: s.agents.on_call,
          offered_today: s.today.offered, answered_today: s.today.answered, abandoned_today: s.today.abandoned,
          service_level_pct: s.service_level_pct ?? null, average_wait_seconds: s.avg_wait_seconds ?? null, at: s.at,
        } : null,
      };
    }),
  };
}

export async function getQueue(ctx: Ctx, k: ApiKeyPrincipal, number: string): Promise<PublicQueue> {
  const q = (await listQueues(ctx, k)).items.find((x) => x.number === number);
  if (!q) throw notFound("Queue");
  return q;
}

// ---- calls -----------------------------------------------------------------------------------------

const DAY = 86_400_000;
/** Longest stretch of time one question may cover. */
export const MAX_DAYS = 92;
const DEFAULT_DAYS = 7;

const DIRECTION = z.enum(["inbound", "outbound", "internal"]);
const STATUS = z.enum(["answered", "menu_only", "missed", "no_answer", "busy", "failed"]);
const callFilters = {
  from: time.optional(), to: time.optional(), direction: DIRECTION.optional(), status: STATUS.optional(),
  extension: z.string().regex(QUEUE_NUMBER, "2 to 8 digits").optional(), queue_number: z.string().regex(QUEUE_NUMBER, "a queue number").optional(),
};
const callsQuery = z.object({ ...callFilters, limit: limitField, cursor: z.string().max(100).optional() });
const summaryQuery = z.object(callFilters);

/** Works out the period and the queue, and gives back the SQL conditions. */
async function callWhere(c: Tx, q: z.infer<typeof summaryQuery>, args: unknown[]) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY);
  if (from >= to) throw invalid([{ field: "from", message: "earlier than to" }]);
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY) throw invalid([{ field: "from", message: `at most ${MAX_DAYS} days before to` }]);
  let queue: string | undefined;
  if (q.queue_number) {
    queue = (await c.query<{ id: string }>("SELECT id FROM acd_queues WHERE number = $1", [q.queue_number])).rows[0]?.id;
    if (!queue) throw invalid([{ field: "queue_number", message: "no queue has this number" }]);
  }
  const where = filters({ from: from.toISOString(), to: to.toISOString(), direction: q.direction, status: q.status, extension: q.extension, queue }, args);
  return { where, from, to };
}

type Numbers = Map<string, string>;
const queueNumbers = async (c: Tx): Promise<Numbers> =>
  new Map((await c.query<{ id: string; number: string }>("SELECT id, number FROM acd_queues")).rows.map((q) => [q.id, q.number]));

function publicCall(r: CallRow, numbers: Numbers) {
  const c = toItem(r);
  return {
    id: c.call_id, started_at: c.started_at, answered_at: c.answered_at, ended_at: c.ended_at, direction: c.direction, status: c.status,
    duration_seconds: c.duration_seconds, talk_seconds: c.talk_seconds, ring_seconds: c.ring_seconds, from: c.from, to: c.to, company_number: c.via,
    queue: c.queue ? { number: numbers.get(c.queue.id) ?? null, name: c.queue.name } : null,
    answered_by: c.answered_by, recorded: c.recorded,
  };
}
export type PublicCall = ReturnType<typeof publicCall>;

export async function listCalls(ctx: Ctx, k: ApiKeyPrincipal, query: unknown): Promise<{ items: PublicCall[]; next_cursor: string | null }> {
  const q = parse(callsQuery, query);
  const at = q.cursor ? decodeKey(q.cursor) : null;
  if (q.cursor && !at) throw invalid([{ field: "cursor", message: "not a cursor from this API" }]);
  return ctx.db.tenant(k.tenant_id, async (c) => {
    const args: unknown[] = [];
    const { where } = await callWhere(c, q, args);
    if (at) { args.push(at.sk, at.id); where.push(`(sk, id) < ($${args.length - 1}::bigint, $${args.length}::bigint)`); }
    args.push(q.limit + 1);
    const rows = (await c.query<CallRow>(allCallsSql(where, `ORDER BY sk DESC, id DESC LIMIT $${args.length}`), args)).rows;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const numbers = await queueNumbers(c);
    return { items: page.map((r) => publicCall(r, numbers)), next_cursor: rows.length > q.limit && last ? encodeKey(last.sk, last.id) : null };
  });
}

export async function getCall(ctx: Ctx, k: ApiKeyPrincipal, id: string): Promise<PublicCall> {
  if (!isUuid(id)) throw notFound("Call");
  return ctx.db.tenant(k.tenant_id, async (c) => {
    const r = (await c.query<CallRow>(allCallsSql(["call_uuid = $1::uuid"], "ORDER BY sk DESC, id DESC LIMIT 1"), [id])).rows[0];
    if (!r) throw notFound("Call");
    return publicCall(r, await queueNumbers(c));
  });
}

/** Totals only: no caller, no number, no name of a person. */
export async function callSummary(ctx: Ctx, k: ApiKeyPrincipal, query: unknown) {
  const q = parse(summaryQuery, query);
  return ctx.db.tenant(k.tenant_id, async (c) => {
    const args: unknown[] = [];
    const { where, from, to } = await callWhere(c, q, args);
    const rows = (await c.query<Record<string, any>>(
      `SELECT grouping(queue_id) AS all_queues, queue_id, max(queue_name) AS queue_name, count(*)::int AS total,
              count(*) FILTER (WHERE status = 'answered')::int AS answered, count(*) FILTER (WHERE status = 'menu_only')::int AS menu_only,
              count(*) FILTER (WHERE status = 'missed')::int AS missed, count(*) FILTER (WHERE status = 'no_answer')::int AS no_answer,
              count(*) FILTER (WHERE status = 'busy')::int AS busy, count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE direction = 'inbound')::int AS inbound, count(*) FILTER (WHERE direction = 'outbound')::int AS outbound,
              count(*) FILTER (WHERE direction = 'internal')::int AS internal, coalesce(sum(billsec), 0)::int AS talk_seconds,
              round(avg(billsec) FILTER (WHERE status = 'answered'))::int AS average_talk_seconds, round(avg(ring_seconds))::int AS average_ring_seconds
         FROM (${allCallsSql(where, "")}) z GROUP BY GROUPING SETS ((), (queue_id)) ORDER BY 1 DESC, total DESC`, args)).rows;
    const numbers = await queueNumbers(c);
    const { all_queues: _a, queue_id: _i, queue_name: _n, ...totals } = rows[0]!;
    return {
      from: from.toISOString(), to: to.toISOString(), ...totals,
      by_queue: rows.slice(1).filter((r) => r.queue_id).map((r) => ({
        number: numbers.get(r.queue_id) ?? null, name: r.queue_name as string | null, total: r.total as number, answered: r.answered as number, missed: r.missed as number,
      })),
    };
  });
}

// ---- callbacks -------------------------------------------------------------------------------------

export const callbackBody = z.object({
  phone: z.string().regex(/^\+[0-9]{6,15}$/, "international format, for example +999555010203"),
  name: z.string().trim().min(1).max(80).optional(),
  queue_number: z.string().regex(QUEUE_NUMBER, "a queue number").optional(),
  note: z.string().trim().min(1).max(500).optional(),
  not_before: z.string().datetime({ offset: true }).optional(),
  external_ref: z.string().min(1).max(100).optional(),
}).strict();

const COLS = "id, phone, name, queue_number, note, not_before, external_ref, status, created_at, updated_at";
export interface Callback {
  id: string; phone: string; name: string | null; queue_number: string | null; note: string | null;
  not_before: Date | null; external_ref: string | null; status: string; created_at: Date; updated_at: Date;
}

/** Keyset cursor over (created_at, id), newest first. */
const encode = (c: Callback) => Buffer.from(`${c.created_at.toISOString()}|${c.id}`).toString("base64url");
function decode(s: string): [string, string] | null {
  const [at, id] = Buffer.from(s, "base64url").toString().split("|");
  return at && id && isUuid(id) && !Number.isNaN(Date.parse(at)) ? [at, id] : null;
}

const publish = (ctx: Ctx, k: ApiKeyPrincipal, via: Via, event: "requested" | "cancelled", c: Callback) => {
  const { subject, envelope } = makeEvent({
    tenantId: k.tenant_id, domain: "callback", event, subject: c.id,
    data: {
      callback_id: c.id, phone: c.phone, name: c.name, queue_number: c.queue_number, note: c.note,
      not_before: c.not_before?.toISOString() ?? null, external_ref: c.external_ref, status: c.status,
      source: via, api_key_id: k.key_id,
    },
  });
  return ctx.bus.publish(subject, envelope);
};

export async function createCallback(ctx: Ctx, k: ApiKeyPrincipal, via: Via, body: unknown): Promise<{ row: Callback; created: boolean }> {
  const b = parse(callbackBody, body);
  const r = await ctx.db.tenant(k.tenant_id, async (c) => {
    if (b.queue_number) {
      const q = await c.query("SELECT 1 FROM acd_queues WHERE number = $1", [b.queue_number]);
      if (!q.rowCount) throw invalid([{ field: "queue_number", message: "no queue has this number" }]);
    }
    const ins = await c.query<Callback>(
      `INSERT INTO api_callback_requests (tenant_id, phone, name, queue_number, note, not_before, external_ref, api_key_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
       RETURNING ${COLS}`,
      [k.tenant_id, b.phone, b.name ?? null, b.queue_number ?? null, b.note ?? null, b.not_before ?? null, b.external_ref ?? null, k.key_id]);
    if (ins.rows[0]) {
      await auditKey(c, k, via, "api.callback.requested", ins.rows[0].id);
      return { row: ins.rows[0], created: true };
    }
    const old = await c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE external_ref = $1`, [b.external_ref]);
    return { row: old.rows[0]!, created: false };
  });
  if (r.created) await publish(ctx, k, via, "requested", r.row);
  return r;
}

export async function listCallbacks(ctx: Ctx, k: ApiKeyPrincipal, query: { status?: string; limit?: string | number; cursor?: string }) {
  const { status, cursor } = query;
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  const errors: Fields = [];
  if (status && !["requested", "cancelled", "completed"].includes(status)) errors.push({ field: "status", message: "requested, cancelled or completed" });
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) errors.push({ field: "limit", message: "1 to 200" });
  const after = cursor ? decode(cursor) : null;
  if (cursor && !after) errors.push({ field: "cursor", message: "not a cursor from this API" });
  if (errors.length) throw invalid(errors);
  const args: unknown[] = [];
  const where: string[] = [];
  if (status) { args.push(status); where.push(`status = $${args.length}`); }
  if (after) { args.push(after[0], after[1]); where.push(`(created_at, id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`); }
  args.push(limit + 1);
  const rows = (await ctx.db.tenant(k.tenant_id, (c) => c.query<Callback>(
    `SELECT ${COLS} FROM api_callback_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, id DESC LIMIT $${args.length}`, args))).rows;
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit ? encode(items[items.length - 1]!) : null };
}

export async function getCallback(ctx: Ctx, k: ApiKeyPrincipal, id: string): Promise<Callback> {
  if (!isUuid(id)) throw notFound("Callback request");
  const r = await ctx.db.tenant(k.tenant_id, (c) => c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE id = $1`, [id]));
  if (!r.rows[0]) throw notFound("Callback request");
  return r.rows[0];
}

export async function cancelCallback(ctx: Ctx, k: ApiKeyPrincipal, via: Via, id: string): Promise<Callback> {
  if (!isUuid(id)) throw notFound("Callback request");
  const r = await ctx.db.tenant(k.tenant_id, async (c) => {
    const cur = (await c.query<Callback>(`SELECT ${COLS} FROM api_callback_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw notFound("Callback request");
    if (cur.status === "cancelled") return { row: cur, changed: false };
    if (cur.status === "completed") throw conflict("already_completed", "The callback already happened");
    const u = await c.query<Callback>(
      `UPDATE api_callback_requests SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [cur.id]);
    await auditKey(c, k, via, "api.callback.cancelled", cur.id);
    return { row: u.rows[0]!, changed: true };
  });
  if (r.changed) await publish(ctx, k, via, "cancelled", r.row);
  return r.row;
}
