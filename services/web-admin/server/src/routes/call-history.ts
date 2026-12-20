import { recordedSql } from "../lib/recording-status.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Role } from "../auth/principal.js";
import type { Tx } from "../lib/db.js";
import { limitOf } from "../lib/audit.js";
import { Problem, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

/**
 * A person's own call history, favourites and Phone page choices (migration 026), for the console's
 * Phone page and the native apps (bearer token).
 *
 * History is read from the PBX's CDRs (one row per call A-leg, written by FreeSWITCH as zen_cdr) joined
 * to reporting's rpt_calls (built from pbx-control's call.* events) for what a CDR alone can't say:
 * the extensions a call rang, who answered it, and the caller's name. A call is "mine" when my extension
 * placed it, was dialled, rang or answered it, or when it came in on a DID that routes to my extension.
 * Everything runs under the tenant's RLS; the extension comes from the session, never from the request.
 */
type P = { Params: { tid: string; id: string; kind: string; value: string } };
type Q = {
  Querystring: {
    type?: string; scope?: string; q?: string; from?: string; to?: string; with?: string;
    min_seconds?: string; recorded?: string; cursor?: string; limit?: string;
  };
};

const MEMBERS: Role[] = ["tenant_admin", "supervisor", "agent", "developer"];

export type CallStatus = "answered" | "missed" | "answered_elsewhere" | "no_answer" | "busy" | "failed";

export interface HistoryItem {
  id: string;
  call_id: string;
  started_at: string;
  answered_at: string | null;
  ended_at: string;
  duration_seconds: number;
  talk_seconds: number;
  direction: "incoming" | "outgoing";
  scope: "internal" | "external";
  status: CallStatus;
  party: { number: string | null; name: string | null; extension: string | null; user_id: string | null };
  /** For incoming calls that reached me through something else: the DID, queue or group number dialled. */
  via: string | null;
  answered_by: string | null;
  hangup_cause: string | null;
  recorded: boolean;
}

const PeoplePrefs = z.object({
  view: z.enum(["grid", "list"]).optional(),
  sort: z.enum(["name", "extension", "status"]).optional(),
  show_offline: z.boolean().optional(),
  show_phone_only: z.boolean().optional(),
  group: z.string().max(80).optional(),
}).strict();
const CallsPrefs = z.object({
  default_type: z.enum(["all", "missed", "incoming", "outgoing"]).optional(),
  group_by_day: z.boolean().optional(),
  show_internal: z.boolean().optional(),
  show_external: z.boolean().optional(),
}).strict();
const Prefs = z.object({ people: PeoplePrefs.optional(), calls: CallsPrefs.optional() }).strict();

const Favorite = z.object({ label: z.string().trim().min(1).max(80).nullable().optional() }).strict();
const FAV_VALUE = /^\+?[0-9*#]{2,20}$/;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * The SQL for "my calls" with status and party worked out from my side. $1 = my extension, $2 = my
 * user id. Further conditions refer to the columns of `x` and use parameters from $3 on.
 */
export function myCallsSql(where: string[], tail: string): string {
  return `
    WITH dids AS (
      SELECT e164 FROM did_numbers WHERE enabled AND target_type IN ('extension', 'voicemail') AND target_value = $1
    ), p AS (
      SELECT calls_seen_at, cleared_before FROM phone_user_prefs WHERE user_id = $2
    ), mine AS (
      SELECT c.id, c.call_uuid, c.caller_id_number, c.destination_number, c.start_stamp, outcome.answered_at AS answer_stamp, outcome.answered, c.end_stamp,
             c.duration, outcome.talk_seconds AS billsec, c.hangup_cause, c.route_tag, ${recordedSql} AS recorded,
             r.call_id IS NOT NULL AS has_rpt, r.caller_id_name, outcome.extension AS answered_by_extension, r.direction AS rdir,
             -- The number the caller dialled: rpt_calls keeps the DID; the CDR has the extension after the DID transfer.
             coalesce(nullif(r.destination_number, ''), c.destination_number) AS dialled,
             (c.caller_id_number = $1) AS outgoing
        FROM cdrs c
        LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text
        LEFT JOIN LATERAL rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number,
          coalesce(c.caller_extension, c.caller_id_number), c.answer_stamp, c.end_stamp, c.billsec) outcome ON true
       WHERE (c.caller_id_number = $1 OR c.destination_number = $1 OR $1 = ANY (r.extensions)
              OR (c.route_tag = 'voicemail' AND r.direction = 'internal' AND r.destination_number = $1)
              OR r.answered_by_extension = $1 OR c.destination_number IN (SELECT e164 FROM dids)
              OR r.destination_number IN (SELECT e164 FROM dids))
         AND NOT EXISTS (SELECT 1 FROM call_history_hidden h WHERE h.user_id = $2 AND h.cdr_id = c.id)
         AND c.start_stamp >= coalesce((SELECT cleared_before FROM p), '-infinity')
    ), x AS (
      SELECT m.*,
             CASE WHEN m.outgoing THEN m.dialled ELSE m.caller_id_number END AS other_number,
             CASE
               WHEN m.outgoing THEN
                 CASE WHEN m.answered THEN 'answered'
                      WHEN m.hangup_cause = 'USER_BUSY' THEN 'busy'
                      WHEN m.hangup_cause IS NULL OR m.hangup_cause IN ('NO_ANSWER', 'ORIGINATOR_CANCEL', 'NO_USER_RESPONSE',
                           'ALLOTTED_TIMEOUT', 'NORMAL_CLEARING', 'LOSE_RACE') THEN 'no_answer'
                      ELSE 'failed' END
               WHEN m.answered_by_extension = $1 THEN 'answered'
               WHEN m.answered_by_extension IS NOT NULL THEN 'answered_elsewhere'
               WHEN NOT m.has_rpt AND m.answer_stamp IS NOT NULL AND m.destination_number = $1 THEN 'answered'
               ELSE 'missed'
             END AS status,
             CASE WHEN NOT m.outgoing AND m.dialled IS DISTINCT FROM $1 THEN m.dialled END AS via
        FROM mine m
    ), y AS (
      SELECT x.*, s.username AS other_ext, coalesce(u.display_name, s.display_name) AS dir_name, u.id::text AS other_user,
             (s.id IS NOT NULL OR coalesce(x.rdir = 'internal', false)) AS internal,
             (extract(epoch FROM x.start_stamp) * 1000000)::bigint AS sk
        FROM x
        LEFT JOIN sip_subscribers s ON s.username = x.other_number
        LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
    )
    SELECT y.* FROM y ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${tail}`;
}

type Row = {
  id: string; call_uuid: string; caller_id_number: string | null; destination_number: string | null;
  start_stamp: Date; answer_stamp: Date | null; end_stamp: Date; duration: number; billsec: number;
  hangup_cause: string | null; recorded: boolean; caller_id_name: string | null; answered_by_extension: string | null;
  outgoing: boolean; other_number: string | null; status: CallStatus; via: string | null;
  other_ext: string | null; dir_name: string | null; other_user: string | null; internal: boolean; sk: string;
};

const encodeKey = (sk: string, id: string) => Buffer.from(`${sk}.${id}`).toString("base64url");
function decodeKey(c: unknown): { sk: string; id: string } | null {
  if (typeof c !== "string" || !c) return null;
  const m = /^(-?\d{1,20})\.(\d{1,19})$/.exec(Buffer.from(c, "base64url").toString());
  return m ? { sk: m[1]!, id: m[2]! } : null;
}

export function toItem(r: Row): HistoryItem {
  const callerName = !r.outgoing && r.caller_id_name && r.caller_id_name !== r.other_number ? r.caller_id_name : null;
  return {
    id: String(r.id),
    call_id: r.call_uuid,
    started_at: r.start_stamp.toISOString(),
    answered_at: r.answer_stamp?.toISOString() ?? null,
    ended_at: r.end_stamp.toISOString(),
    duration_seconds: r.duration,
    talk_seconds: r.billsec,
    direction: r.outgoing ? "outgoing" : "incoming",
    scope: r.internal ? "internal" : "external",
    status: r.status,
    party: { number: r.other_number, name: r.dir_name ?? callerName, extension: r.other_ext, user_id: r.other_user },
    via: r.via,
    answered_by: r.answered_by_extension,
    hangup_cause: r.hangup_cause,
    recorded: r.recorded,
  };
}

/** Whether a CDR is one of this extension's calls (same rule as the history). Runs inside ctx.db.tenant. */
export async function isMyCall(c: Tx, cdrId: string, ext: string): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM cdrs c LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text
      WHERE c.id = $1 AND (c.caller_id_number = $2 OR c.destination_number = $2 OR $2 = ANY (r.extensions)
            OR (c.route_tag = 'voicemail' AND r.direction = 'internal' AND r.destination_number = $2)
            OR r.answered_by_extension = $2
            OR coalesce(r.destination_number, c.destination_number) IN (SELECT e164 FROM did_numbers WHERE target_type IN ('extension', 'voicemail') AND target_value = $2))`,
    [cdrId, ext],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function callHistoryRoutes(api: FastifyInstance, ctx: Ctx) {
  /** The signed-in person and their extension (409 when they have none). */
  const mine = async (req: FastifyRequest<{ Params: { tid: string } }>, needExtension = true) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    let ext: string | null = null;
    if (principal.sip_subscriber_id) {
      const r = await ctx.db.tenant(tid, (c) => c.query<{ username: string }>("SELECT username FROM sip_subscribers WHERE id = $1", [principal.sip_subscriber_id]));
      ext = r.rows[0]?.username ?? null;
    }
    if (needExtension && !ext) {
      throw new Problem(409, "no_extension", "No extension", "Your account has no extension, so it has no call history. Ask an admin to link one in Users.");
    }
    return { tid, principal, ext: ext as string };
  };

  // ---- history -----------------------------------------------------------------------------------
  api.get<P & Q>("/tenants/:tid/me/calls", async (req) => {
    const { tid, principal, ext } = await mine(req);
    const qs = req.query;
    const args: unknown[] = [ext, principal.id];
    const where: string[] = [];
    const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };

    switch (qs.type ?? "all") {
      case "all": break;
      case "missed": where.push("status = 'missed'"); break;
      case "incoming": where.push("NOT outgoing"); break;
      case "outgoing": where.push("outgoing"); break;
      case "answered": where.push("status = 'answered'"); break;
      default: throw new Problem(422, "invalid", "Invalid filter", "type is all, missed, incoming, outgoing or answered");
    }
    if (qs.scope === "internal") where.push("internal");
    else if (qs.scope === "external") where.push("NOT internal");
    else if (qs.scope && qs.scope !== "all") throw new Problem(422, "invalid", "Invalid filter", "scope is all, internal or external");
    for (const [k, op] of [["from", ">="], ["to", "<"]] as const) {
      const v = qs[k];
      if (!v) continue;
      if (!ISO_DAY.test(v) || Number.isNaN(Date.parse(v))) throw new Problem(422, "invalid", "Invalid filter", `${k} is a date or time (ISO 8601)`);
      where.push(`start_stamp ${op} ${arg(v)}::timestamptz`);
    }
    if (qs.with) where.push(`other_number = ${arg(qs.with.trim().slice(0, 40))}`);
    const q = (qs.q ?? "").trim().replace(/[%_\\]/g, "").slice(0, 60);
    if (q) {
      const p = arg(q);
      where.push(`(other_number ILIKE '%' || ${p} || '%' OR dir_name ILIKE '%' || ${p} || '%' OR caller_id_name ILIKE '%' || ${p} || '%' OR via ILIKE '%' || ${p} || '%')`);
    }
    if (qs.min_seconds) {
      const n = Number(qs.min_seconds);
      if (!Number.isInteger(n) || n < 0 || n > 86400) throw new Problem(422, "invalid", "Invalid filter", "min_seconds is 0 to 86400");
      if (n > 0) where.push(`billsec >= ${arg(n)}`);
    }
    if (qs.recorded === "1") where.push("recorded");
    // Newest first by start time (CDRs are written at hangup, so their ids are not in start order).
    const cursor = decodeKey(qs.cursor);
    if (cursor) where.push(`(sk, id) < (${arg(cursor.sk)}::bigint, ${arg(cursor.id)}::bigint)`);
    const limit = limitOf(qs.limit);
    const tail = `ORDER BY sk DESC, id DESC LIMIT ${arg(limit + 1)}`;

    const r = await ctx.db.tenant(tid, (c) => c.query<Row>(myCallsSql(where, tail), args));
    const rows = r.rows.slice(0, limit);
    const last = rows[rows.length - 1];
    return { extension: ext, items: rows.map(toItem), next_cursor: r.rows.length > limit && last ? encodeKey(last.sk, last.id) : null };
  });

  // Counts for the badge and the header: new missed calls since I last looked, and today's numbers.
  // ?since= is the start of "today" in the person's own time zone (the app sends its local midnight).
  api.get<P & Q & { Querystring: { since?: string } }>("/tenants/:tid/me/calls/summary", async (req) => {
    const { tid, principal, ext } = await mine(req);
    const day = req.query.since;
    if (day && (!ISO_DAY.test(day) || Number.isNaN(Date.parse(day)))) throw new Problem(422, "invalid", "Invalid filter", "since is a date or time (ISO 8601)");
    const r = await ctx.db.tenant(tid, async (c) => {
      const seen = await c.query<{ calls_seen_at: Date | null }>("SELECT calls_seen_at FROM phone_user_prefs WHERE user_id = $1", [principal.id]);
      const since = seen.rows[0]?.calls_seen_at ?? null;
      const s = await c.query<{ missed_new: number; total: number; missed: number; incoming: number; outgoing: number; talk_seconds: number; last_missed_at: Date | null }>(
        `SELECT count(*) FILTER (WHERE status = 'missed' AND start_stamp > coalesce($3::timestamptz, '-infinity') AND start_stamp > now() - interval '30 days')::int AS missed_new,
                count(*) FILTER (WHERE start_stamp >= $4::timestamptz)::int AS total,
                count(*) FILTER (WHERE start_stamp >= $4::timestamptz AND status = 'missed')::int AS missed,
                count(*) FILTER (WHERE start_stamp >= $4::timestamptz AND NOT outgoing)::int AS incoming,
                count(*) FILTER (WHERE start_stamp >= $4::timestamptz AND outgoing)::int AS outgoing,
                coalesce(sum(billsec) FILTER (WHERE start_stamp >= $4::timestamptz), 0)::int AS talk_seconds,
                max(start_stamp) FILTER (WHERE status = 'missed') AS last_missed_at
           FROM (${myCallsSql(["start_stamp > now() - interval '30 days'"], "")}) z`,
        [ext, principal.id, since, day ?? new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()],
      );
      return { since, s: s.rows[0]! };
    });
    return {
      extension: ext,
      missed_new: r.s.missed_new,
      seen_at: r.since?.toISOString() ?? null,
      last_missed_at: r.s.last_missed_at?.toISOString() ?? null,
      today: { total: r.s.total, missed: r.s.missed, incoming: r.s.incoming, outgoing: r.s.outgoing, talk_seconds: r.s.talk_seconds },
    };
  });

  // "I've seen my missed calls": clears the badge.
  api.post<P>("/tenants/:tid/me/calls/seen", async (req) => {
    const { tid, principal } = await mine(req, false);
    await ctx.db.tenant(tid, (c) =>
      c.query(
        `INSERT INTO phone_user_prefs (tenant_id, user_id, calls_seen_at) VALUES ($1, $2, now())
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET calls_seen_at = now(), updated_at = now()`,
        [tid, principal.id],
      ),
    );
    return { ok: true };
  });

  // Remove one call from my history (the CDR stays for reports and admins).
  api.delete<P>("/tenants/:tid/me/calls/:id", async (req, reply) => {
    const { tid, principal, ext } = await mine(req);
    const { id } = req.params;
    if (!/^\d{1,18}$/.test(id)) throw notFound("Call");
    const ok = await ctx.db.tenant(tid, async (c) => {
      if (!(await isMyCall(c, id, ext))) return false;
      await c.query("INSERT INTO call_history_hidden (tenant_id, user_id, cdr_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [tid, principal.id, id]);
      return true;
    });
    if (!ok) throw notFound("Call");
    return reply.status(204).send();
  });

  // Clear my whole history (calls up to now are hidden; new calls show again).
  api.delete<P>("/tenants/:tid/me/calls", async (req, reply) => {
    const { tid, principal } = await mine(req, false);
    await ctx.db.tenant(tid, async (c) => {
      await c.query(
        `INSERT INTO phone_user_prefs (tenant_id, user_id, cleared_before, calls_seen_at) VALUES ($1, $2, now(), now())
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET cleared_before = now(), calls_seen_at = now(), updated_at = now()`,
        [tid, principal.id],
      );
      await c.query("DELETE FROM call_history_hidden WHERE user_id = $1", [principal.id]);
    });
    return reply.status(204).send();
  });

  // ---- view choices ------------------------------------------------------------------------------
  api.get<P>("/tenants/:tid/me/phone-prefs", async (req) => {
    const { tid, principal } = await mine(req, false);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<{ prefs: Record<string, unknown>; cleared_before: Date | null }>("SELECT prefs, cleared_before FROM phone_user_prefs WHERE user_id = $1", [principal.id]),
    );
    return { prefs: r.rows[0]?.prefs ?? {}, cleared_before: r.rows[0]?.cleared_before?.toISOString() ?? null };
  });

  api.put<P>("/tenants/:tid/me/phone-prefs", async (req) => {
    const { tid, principal } = await mine(req, false);
    const body = parse(Prefs, req.body);
    const r = await ctx.db.tenant(tid, (c) =>
      // Merge per section, so the People view saving its choices never resets the Calls view's.
      c.query<{ prefs: Record<string, unknown> }>(
        `INSERT INTO phone_user_prefs (tenant_id, user_id, prefs) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (tenant_id, user_id) DO UPDATE
           SET prefs = jsonb_build_object(
                 'people', coalesce(phone_user_prefs.prefs->'people', '{}'::jsonb) || coalesce($3::jsonb->'people', '{}'::jsonb),
                 'calls', coalesce(phone_user_prefs.prefs->'calls', '{}'::jsonb) || coalesce($3::jsonb->'calls', '{}'::jsonb)),
               updated_at = now()
         RETURNING prefs`,
        [tid, principal.id, JSON.stringify(body)],
      ),
    );
    return { prefs: r.rows[0]!.prefs };
  });

  // ---- favourites (speed dials) ------------------------------------------------------------------
  api.get<P>("/tenants/:tid/me/favorites", async (req) => {
    const { tid, principal } = await mine(req, false);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(
        `SELECT f.kind, f.value, f.label, f.created_at, coalesce(u.display_name, s.display_name) AS name, u.id::text AS user_id
           FROM phone_favorites f
           LEFT JOIN sip_subscribers s ON f.kind = 'extension' AND s.username = f.value
           LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
          WHERE f.user_id = $1 ORDER BY f.created_at`,
        [principal.id],
      ),
    );
    return { items: r.rows };
  });

  api.put<P>("/tenants/:tid/me/favorites/:kind/:value", async (req) => {
    const { tid, principal } = await mine(req, false);
    const { kind, value } = req.params;
    if ((kind !== "extension" && kind !== "number") || !FAV_VALUE.test(value)) throw notFound("Favourite");
    const body = parse(Favorite, req.body ?? {});
    const r = await ctx.db.tenant(tid, async (c) => {
      if (kind === "extension") {
        const s = await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [value]);
        if (!s.rowCount) return null;
      }
      const n = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM phone_favorites WHERE user_id = $1", [principal.id]);
      if (n.rows[0]!.n >= 200) throw new Problem(409, "too_many", "Too many favourites", "You can keep up to 200 favourites.");
      return c.query(
        `INSERT INTO phone_favorites (tenant_id, user_id, kind, value, label) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, user_id, kind, value) DO UPDATE SET label = EXCLUDED.label
         RETURNING kind, value, label, created_at`,
        [tid, principal.id, kind, value, body.label ?? null],
      );
    });
    if (!r) throw notFound("Extension");
    return r.rows[0];
  });

  api.delete<P>("/tenants/:tid/me/favorites/:kind/:value", async (req, reply) => {
    const { tid, principal } = await mine(req, false);
    const { kind, value } = req.params;
    await ctx.db.tenant(tid, (c) => c.query("DELETE FROM phone_favorites WHERE user_id = $1 AND kind = $2 AND value = $3", [principal.id, kind, value]));
    return reply.status(204).send();
  });
}

