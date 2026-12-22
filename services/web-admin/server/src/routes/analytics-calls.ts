import { recordedSql } from "../lib/recording-status.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Ctx } from "../app.js";
import { REVIEWERS, requireTenant } from "../auth/principal.js";
import { supervisorScope, type SupervisorScope } from "../auth/scope.js";
import { audit, limitOf } from "../lib/audit.js";
import { MENU_ONLY, OUTCOME_JOIN } from "../lib/call-outcome.js";
import { Problem } from "../lib/problem.js";

/**
 * "All calls" for the Analytics page: every call the company made or took, with filters, totals for
 * the filtered set, keyset paging and a CSV export. Supervisors and tenant admins only (the same people
 * who see /cdrs). Aggregate charts come from services/reporting; this list lives here because it shows
 * caller numbers, which the reporting role is not allowed to read.
 *
 * One row per CDR (FreeSWITCH writes the A-leg), joined to reporting's rpt_calls (pbx-control's call
 * events: direction, DID dialled, who answered, queue) and the directory for names. Calls recorded
 * before call events existed get a direction from the directory: extension to extension is internal,
 * an extension calling out is outbound, everything else inbound.
 */
type P = { Params: { tid: string } };
type Q = {
  Querystring: {
    from?: string; to?: string; direction?: string; status?: string; extension?: string; queue?: string;
    q?: string; min_talk?: string; recorded?: string; call_class?: string; order?: string; cursor?: string; limit?: string; format?: string;
  };
};

export type CallDirection = "inbound" | "outbound" | "internal";
/**
 * missed = inbound nobody answered; no_answer = an outbound or internal call the other side didn't pick up;
 * menu_only = the caller reached the phone menu or a recorded message and nobody else (lib/call-outcome.ts).
 */
export type CallStatus = "answered" | "menu_only" | "missed" | "no_answer" | "busy" | "failed";

const DIRECTIONS = ["inbound", "outbound", "internal"] as const;
const STATUSES = ["answered", "menu_only", "missed", "no_answer", "busy", "failed"] as const;
/** Number types the dial plan writes (032), plus "none" for calls without one (inbound, older calls). */
const CLASSES = ["internal", "local", "national", "mobile", "tollfree", "international", "premium", "emergency", "high_risk", "none"] as const;
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPORT_MAX = 50_000;

/** Causes after which an unanswered call simply wasn't picked up (as opposed to failing). */
const NOT_PICKED_UP = ["NO_ANSWER", "ORIGINATOR_CANCEL", "NO_USER_RESPONSE", "ALLOTTED_TIMEOUT", "NORMAL_CLEARING", "LOSE_RACE",
  "PICKED_OFF", "CALL_REJECTED", "USER_NOT_REGISTERED", "SUBSCRIBER_ABSENT"];

/**
 * Every call with its direction, status and parties worked out. Filters refer to the columns of `y`.
 * The phone system answers calls for queues and IVRs itself (to play prompts and hold music), so for
 * a call that went through a queue, answer_stamp and billsec here are the agent's answer and talk
 * time, and a caller who hung up in the queue counts as missed. A caller who only heard the menu is neither.
 */
export function allCallsSql(where: string[], tail: string): string {
  return `
    WITH base AS (
      SELECT c.id, c.call_uuid, c.caller_id_number, outcome.destination AS destination_number, c.start_stamp,
             outcome.answered, ${MENU_ONLY} AS menu_only, outcome.answered_at AS answer_stamp, c.end_stamp, c.duration,
             outcome.talk_seconds AS billsec,
             c.hangup_cause, c.call_class, ${recordedSql} AS recorded,
             r.direction AS rdir, r.caller_id_name, outcome.extension AS answered_by_extension,
             outcome.queue_id AS queue_id, r.extensions,
             r.destination_number AS dialled,
             cs.username AS from_ext, coalesce(cu.display_name, cs.display_name) AS from_dir,
             ds.username AS to_ext, coalesce(du.display_name, ds.display_name) AS to_dir,
             coalesce(au.display_name, asub.display_name) AS answered_by_name,
             q.display_name AS queue_name, t.name AS trunk_name, ch.cost::float8 AS cost, ch.currency
        FROM cdrs c
        LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text
        ${OUTCOME_JOIN}
        LEFT JOIN LATERAL (SELECT id, username, display_name FROM sip_subscribers WHERE username = coalesce(c.caller_extension, c.caller_id_number) LIMIT 1) cs ON true
        LEFT JOIN web_users cu ON cu.sip_subscriber_id = cs.id AND NOT cu.disabled
        LEFT JOIN LATERAL (SELECT id, username, display_name FROM sip_subscribers WHERE username = outcome.destination LIMIT 1) ds ON true
        LEFT JOIN web_users du ON du.sip_subscriber_id = ds.id AND NOT du.disabled
        LEFT JOIN LATERAL (SELECT id, display_name FROM sip_subscribers WHERE username = outcome.extension LIMIT 1) asub ON true
        LEFT JOIN web_users au ON au.sip_subscriber_id = asub.id AND NOT au.disabled
        LEFT JOIN acd_queues q ON q.id = outcome.queue_id
        LEFT JOIN sip_trunks t ON t.id = c.trunk_id
        LEFT JOIN call_charges ch ON ch.cdr_id = c.id
    ), x AS (
      SELECT b.*,
             coalesce(b.rdir, CASE WHEN b.call_class = 'internal' OR (b.from_ext IS NOT NULL AND b.to_ext IS NOT NULL) THEN 'internal'
                                   WHEN b.from_ext IS NOT NULL OR (b.call_class IS NOT NULL AND b.call_class <> '') THEN 'outbound'
                                   ELSE 'inbound' END) AS direction,
             (extract(epoch FROM b.start_stamp) * 1000000)::bigint AS sk
        FROM base b
    ), y AS (
      SELECT x.*,
             CASE WHEN x.answered THEN 'answered'
                  WHEN x.menu_only THEN 'menu_only'
                  WHEN x.answer_stamp IS NULL AND x.direction = 'inbound' AND x.queue_id IS NOT NULL THEN 'missed'
                  WHEN x.hangup_cause = 'USER_BUSY' THEN 'busy'
                  WHEN x.hangup_cause IS NULL OR x.hangup_cause = ANY ('{${NOT_PICKED_UP.join(",")}}'::text[]) THEN
                    CASE WHEN x.direction = 'inbound' THEN 'missed' ELSE 'no_answer' END
                  ELSE 'failed' END AS status,
             CASE WHEN x.answer_stamp IS NOT NULL THEN greatest(0, extract(epoch FROM x.answer_stamp - x.start_stamp))::int END AS ring_seconds
        FROM x
    )
    SELECT y.* FROM y ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${tail}`;
}

export type CallRow = {
  id: string; call_uuid: string; caller_id_number: string | null; destination_number: string | null; start_stamp: Date;
  answer_stamp: Date | null; end_stamp: Date; duration: number; billsec: number; hangup_cause: string | null; call_class: string | null;
  recorded: boolean; caller_id_name: string | null; answered_by_extension: string | null; queue_id: string | null;
  dialled: string | null; from_ext: string | null; from_dir: string | null; to_ext: string | null; to_dir: string | null;
  answered_by_name: string | null; queue_name: string | null; trunk_name: string | null; cost: number | null; currency: string | null;
  direction: CallDirection;
  sk: string; status: CallStatus; ring_seconds: number | null;
};

export interface CallItem {
  id: string;
  call_id: string;
  started_at: string;
  answered_at: string | null;
  ended_at: string;
  direction: CallDirection;
  status: CallStatus;
  duration_seconds: number;
  talk_seconds: number;
  ring_seconds: number | null;
  from: { number: string | null; name: string | null; extension: string | null };
  to: { number: string | null; name: string | null; extension: string | null };
  /** The company number (DID) an inbound call came in on, when it differs from where it ended up. */
  via: string | null;
  queue: { id: string; name: string | null } | null;
  answered_by: { extension: string; name: string | null } | null;
  hangup_cause: string | null;
  call_class: string | null;
  trunk: string | null;
  /** What an outside call cost by the company's rate tables (null: not priced, e.g. internal or no rate). */
  cost: { amount: number; currency: string } | null;
  recorded: boolean;
}

export function toItem(r: CallRow): CallItem {
  const callerName = r.from_dir ?? (r.caller_id_name && r.caller_id_name !== r.caller_id_number ? r.caller_id_name : null);
  return {
    id: String(r.id),
    call_id: r.call_uuid,
    started_at: r.start_stamp.toISOString(),
    answered_at: r.answer_stamp?.toISOString() ?? null,
    ended_at: r.end_stamp.toISOString(),
    direction: r.direction,
    status: r.status,
    duration_seconds: r.duration,
    talk_seconds: r.billsec,
    ring_seconds: r.ring_seconds,
    from: { number: r.caller_id_number, name: callerName, extension: r.from_ext },
    to: { number: r.destination_number, name: r.to_dir, extension: r.to_ext },
    via: r.dialled && r.dialled !== r.destination_number ? r.dialled : null,
    queue: r.queue_id ? { id: r.queue_id, name: r.queue_name } : null,
    answered_by: r.answered_by_extension ? { extension: r.answered_by_extension, name: r.answered_by_name } : null,
    hangup_cause: r.hangup_cause,
    call_class: r.call_class,
    trunk: r.trunk_name,
    cost: r.cost !== null && r.currency ? { amount: r.cost, currency: r.currency } : null,
    recorded: r.recorded,
  };
}

export const encodeKey = (sk: string, id: string) => Buffer.from(`${sk}.${id}`).toString("base64url");
export function decodeKey(c: unknown): { sk: string; id: string } | null {
  if (typeof c !== "string" || !c) return null;
  const m = /^(-?\d{1,20})\.(\d{1,19})$/.exec(Buffer.from(c, "base64url").toString());
  return m ? { sk: m[1]!, id: m[2]! } : null;
}

const bad = (detail: string) => new Problem(422, "invalid", "Invalid filter", detail);

/**
 * Filters shared by the list, the totals and the export. Parameters are appended to args. A supervisor limited to
 * their own queues (migration 115) sees calls through those queues or answered by their agents.
 */
export function filters(qs: Q["Querystring"], args: unknown[], scope: SupervisorScope | null = null): string[] {
  const where: string[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  if (scope) where.push(`(queue_id = ANY (${arg([...scope.queueIds])}::uuid[]) OR answered_by_extension = ANY (${arg([...scope.extensions])}::text[]))`);
  for (const [k, op] of [["from", ">="], ["to", "<"]] as const) {
    const v = qs[k];
    if (!v) continue;
    if (!ISO.test(v) || Number.isNaN(Date.parse(v))) throw bad(`${k} is a date or time (ISO 8601)`);
    where.push(`start_stamp ${op} ${arg(v)}::timestamptz`);
  }
  const list = <T extends string>(v: string | undefined, allowed: readonly T[], name: string): T[] => {
    if (!v) return [];
    const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
    for (const p of parts) if (!allowed.includes(p as T)) throw bad(`${name} is one or more of ${allowed.join(", ")}`);
    return parts as T[];
  };
  const dirs = list(qs.direction, DIRECTIONS, "direction");
  if (dirs.length) where.push(`direction = ANY (${arg(dirs)}::text[])`);
  const sts = list(qs.status, STATUSES, "status");
  if (sts.length) where.push(`status = ANY (${arg(sts)}::text[])`);
  if (qs.extension) {
    const e = qs.extension.trim();
    if (!/^[0-9]{2,8}$/.test(e)) throw bad("extension is 2 to 8 digits");
    const p = arg(e);
    where.push(`(from_ext = ${p} OR to_ext = ${p} OR answered_by_extension = ${p} OR ${p} = ANY (coalesce(extensions, '{}')))`);
  }
  const cls = list(qs.call_class, CLASSES, "call_class");
  if (cls.length) where.push(`coalesce(nullif(call_class, ''), 'none') = ANY (${arg(cls)}::text[])`);
  if (qs.queue) {
    if (!UUID.test(qs.queue)) throw bad("queue is a queue id");
    where.push(`queue_id = ${arg(qs.queue)}::uuid`);
  }
  const q = (qs.q ?? "").trim().replace(/[%_\\]/g, "").slice(0, 60);
  if (q) {
    const p = arg(q);
    where.push(`(caller_id_number ILIKE '%' || ${p} || '%' OR destination_number ILIKE '%' || ${p} || '%' OR dialled ILIKE '%' || ${p} || '%'
              OR caller_id_name ILIKE '%' || ${p} || '%' OR from_dir ILIKE '%' || ${p} || '%' OR to_dir ILIKE '%' || ${p} || '%'
              OR answered_by_name ILIKE '%' || ${p} || '%' OR call_uuid::text = ${p})`);
  }
  if (qs.min_talk) {
    const n = Number(qs.min_talk);
    if (!Number.isInteger(n) || n < 0 || n > 86400) throw bad("min_talk is 0 to 86400 seconds");
    if (n > 0) where.push(`billsec >= ${arg(n)}`);
  }
  if (qs.recorded === "1" || qs.recorded === "true") where.push("recorded");
  return where;
}

const CSV_COLUMNS: Array<[string, (c: CallItem) => unknown]> = [
  ["Started", (c) => c.started_at],
  ["Direction", (c) => c.direction],
  ["Status", (c) => c.status],
  ["From number", (c) => c.from.number],
  ["From name", (c) => c.from.name],
  ["To number", (c) => c.to.number],
  ["To name", (c) => c.to.name],
  ["Via number", (c) => c.via],
  ["Queue", (c) => c.queue?.name ?? null],
  ["Answered by extension", (c) => c.answered_by?.extension ?? null],
  ["Answered by", (c) => c.answered_by?.name ?? null],
  ["Ring seconds", (c) => c.ring_seconds],
  ["Talk seconds", (c) => c.talk_seconds],
  ["Total seconds", (c) => c.duration_seconds],
  ["Call type", (c) => c.call_class],
  ["Trunk", (c) => c.trunk],
  ["Cost", (c) => c.cost?.amount ?? null],
  ["Currency", (c) => c.cost?.currency ?? null],
  ["Hangup cause", (c) => c.hangup_cause],
  ["Recorded", (c) => (c.recorded ? "yes" : "no")],
  ["Call ID", (c) => c.call_id],
];

/** RFC 4180 field; a leading = + - @ is prefixed with ' so spreadsheets don't run it as a formula. */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d[\d.]*$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function analyticsCallRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P & Q>("/tenants/:tid/analytics/calls", async (req, reply: FastifyReply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const qs = req.query;
    const args: unknown[] = [];
    const where = filters(qs, args, await supervisorScope(ctx.db, tid, principal));
    const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
    const asc = qs.order === "oldest";
    if (qs.order && !["newest", "oldest"].includes(qs.order)) throw bad("order is newest or oldest");

    if (qs.format === "csv") {
      const rows = await ctx.db.tenant(tid, async (c) => {
        const r = await c.query<CallRow>(allCallsSql(where, `ORDER BY sk ${asc ? "ASC" : "DESC"}, id ${asc ? "ASC" : "DESC"} LIMIT ${EXPORT_MAX}`), args);
        await audit(c, tid, principal.id, "calls.export", "calls", { rows: r.rowCount, filters: { ...qs, cursor: undefined, format: undefined } });
        return r.rows;
      });
      const lines = [CSV_COLUMNS.map(([h]) => h).join(","), ...rows.map((r) => { const it = toItem(r); return CSV_COLUMNS.map(([, f]) => csvField(f(it))).join(","); })];
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", `attachment; filename="calls-${stamp}.csv"`)
        .header("X-Row-Count", String(rows.length))
        .header("Cache-Control", "no-store")
        .send("﻿" + lines.join("\r\n") + "\r\n");
    }

    const listWhere = [...where];
    const cursor = decodeKey(qs.cursor);
    if (cursor) listWhere.push(`(sk, id) ${asc ? ">" : "<"} (${arg(cursor.sk)}::bigint, ${arg(cursor.id)}::bigint)`);
    const limit = limitOf(qs.limit);
    const tail = `ORDER BY sk ${asc ? "ASC" : "DESC"}, id ${asc ? "ASC" : "DESC"} LIMIT ${arg(limit + 1)}`;
    const r = await ctx.db.tenant(tid, (c) => c.query<CallRow>(allCallsSql(listWhere, tail), args));
    const rows = r.rows.slice(0, limit);
    const last = rows[rows.length - 1];
    return { items: rows.map(toItem), next_cursor: r.rows.length > limit && last ? encodeKey(last.sk, last.id) : null };
  });

  // Totals for the same filters (the cards above the list).
  api.get<P & Q>("/tenants/:tid/analytics/calls/summary", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const args: unknown[] = [];
    const scope = await supervisorScope(ctx.db, tid, principal);
    const where = filters(req.query, args, scope);
    return ctx.db.tenant(tid, async (c) => {
      const t = await c.query<Record<string, unknown>>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'answered')::int AS answered,
                count(*) FILTER (WHERE status = 'menu_only')::int AS menu_only,
                count(*) FILTER (WHERE status = 'missed')::int AS missed,
                count(*) FILTER (WHERE status = 'no_answer')::int AS no_answer,
                count(*) FILTER (WHERE status = 'busy')::int AS busy,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
                count(*) FILTER (WHERE direction = 'outbound')::int AS outbound,
                count(*) FILTER (WHERE direction = 'internal')::int AS internal,
                count(*) FILTER (WHERE recorded)::int AS recorded,
                coalesce(sum(billsec), 0)::int AS talk_seconds,
                round(avg(billsec) FILTER (WHERE status = 'answered'))::int AS avg_talk_seconds,
                round(avg(ring_seconds))::int AS avg_ring_seconds,
                max(billsec)::int AS longest_seconds,
                count(DISTINCT caller_id_number) FILTER (WHERE direction = 'inbound')::int AS unique_callers,
                round(coalesce(sum(cost), 0)::numeric, 2)::float8 AS cost,
                max(currency) AS currency
           FROM (${allCallsSql(where, "")}) z`,
        args,
      );
      // Calls per dialled-number type, for the type tabs (the type filter itself is left out so every tab keeps its count).
      const args2: unknown[] = [];
      const where2 = filters({ ...req.query, call_class: undefined }, args2, scope);
      const k = await c.query<{ cls: string; n: number }>(
        `SELECT coalesce(nullif(call_class, ''), 'none') AS cls, count(*)::int AS n FROM (${allCallsSql(where2, "")}) z GROUP BY 1`,
        args2,
      );
      return { ...t.rows[0], by_class: Object.fromEntries(k.rows.map((x) => [x.cls, x.n])) };
    });
  });
}
