import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { REVIEWERS, isPlatformAdmin, requireTenant, type Principal } from "../auth/principal.js";
import { supervisorScope } from "../auth/scope.js";
import { limitOf } from "../lib/audit.js";
import { badRequest } from "../lib/problem.js";
import { recordedSql } from "../lib/recording-status.js";

/**
 * The Recordings library (Calls > Recordings): every recorded call with what the platform knows about it,
 * filtered and sorted on the server so a company with hundreds of thousands of calls can still find one.
 *
 * One row per CDR that has a recording path, joined to reporting's rpt_calls (direction, caller name, queue,
 * who answered), conv-intel's conversation (summary, topics, mood, transcript) and latest AI score, and the
 * recordings service's index (status, legal hold, retention). The audio itself, the transcript and the full
 * call detail are separate requests (playback route, call-intelligence detail), each with its own checks.
 *
 * Who: administrators, supervisors and quality reviewers. A supervisor limited to their own queues
 * (migration 115) sees only calls through those queues or answered by their agents. Summaries and transcript
 * matches are text from the call, so they are only returned to people allowed to play recordings.
 */
type P = { Params: { tid: string } };
export type LibraryQuery = {
  from?: string; to?: string; q?: string; text?: string; agent?: string; queue?: string; direction?: string;
  sentiment?: string; score?: string; flag?: string; topic?: string; status?: string; sort?: string; cdr?: string;
  cursor?: string; limit?: string;
};

const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIRECTIONS = ["inbound", "outbound", "internal"] as const;
const SENTIMENTS = ["positive", "neutral", "negative"] as const;
const SCORES = ["low", "mid", "high", "none"] as const;
const FLAGS = ["needs_review", "legal_hold", "transcript", "no_transcript", "follow_up"] as const;
const STATUSES = ["available", "all", "deleted"] as const;
/** Customer mood bands, the same cut-offs Call intelligence uses for positive and negative. */
const POS = 0.2;
const NEG = -0.2;

export const SORTS = {
  newest: "x.start_stamp DESC, x.id DESC",
  oldest: "x.start_stamp ASC, x.id ASC",
  longest: "x.seconds DESC NULLS LAST, x.id DESC",
  score_low: "x.score_pct ASC NULLS LAST, x.id DESC",
  mood_low: "x.sentiment ASC NULLS LAST, x.id DESC",
} as const;

const oneOf = <T extends readonly string[]>(v: string | undefined, all: T, field: string): T[number] | undefined => {
  if (v === undefined || v === "") return undefined;
  if (!(all as readonly string[]).includes(v)) throw badRequest(`Unknown ${field}`, [{ field, message: `One of ${all.join(", ")}` }]);
  return v as T[number];
};

/** The filters as SQL conditions on `x` (see librarySql) and their parameters, numbered from `first`. */
export function libraryFilters(q: LibraryQuery, scope: { queues: string[]; extensions: string[] } | null, first = 1) {
  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${first + args.length - 1}`; };

  const to = q.to && ISO.test(q.to) ? new Date(q.to) : new Date();
  const from = q.from && ISO.test(q.from) ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw badRequest("Check the dates", [{ field: "from", message: "Must be before to" }]);
  if (to.getTime() - from.getTime() > 400 * 86_400_000) throw badRequest("Choose at most 400 days", [{ field: "from", message: "At most 400 days" }]);
  where.push(`x.start_stamp >= ${arg(from.toISOString())}::timestamptz`, `x.start_stamp < ${arg(to.toISOString())}::timestamptz`);

  if (q.cdr) {
    // One call (a shared link to an open recording); the period still applies.
    if (!/^\d{1,18}$/.test(q.cdr)) throw badRequest("Unknown call", [{ field: "cdr", message: "A call record id" }]);
    where.push(`x.id = ${arg(q.cdr)}::bigint`);
  }
  const status = oneOf(q.status, STATUSES, "status") ?? (q.cdr ? "all" : "available");
  if (status === "available") where.push("x.playable");
  if (status === "deleted") where.push("NOT x.playable");

  const search = (q.q ?? "").trim().slice(0, 100);
  if (search) {
    const p = arg(search);
    where.push(`(x.caller_id_number ILIKE '%' || ${p} || '%' OR x.destination_number ILIKE '%' || ${p} || '%'
                 OR x.caller_id_name ILIKE '%' || ${p} || '%' OR x.agent_name ILIKE '%' || ${p} || '%' OR x.agent_extension = ${p})`);
  }
  if (q.agent) {
    if (!/^[0-9]{2,8}$/.test(q.agent)) throw badRequest("Unknown agent", [{ field: "agent", message: "An extension number" }]);
    where.push(`x.agent_extension = ${arg(q.agent)}`);
  }
  if (q.queue) {
    if (!UUID.test(q.queue)) throw badRequest("Unknown queue", [{ field: "queue", message: "A queue id" }]);
    where.push(`x.queue_id = ${arg(q.queue.toLowerCase())}::uuid`);
  }
  const direction = oneOf(q.direction, DIRECTIONS, "direction");
  if (direction) where.push(`x.direction = ${arg(direction)}`);
  const sentiment = oneOf(q.sentiment, SENTIMENTS, "sentiment");
  if (sentiment === "positive") where.push(`x.sentiment > ${POS}`);
  if (sentiment === "negative") where.push(`x.sentiment < ${NEG}`);
  if (sentiment === "neutral") where.push(`x.sentiment BETWEEN ${NEG} AND ${POS}`);
  const score = oneOf(q.score, SCORES, "score");
  if (score === "low") where.push("x.score_pct < 70");
  if (score === "mid") where.push("x.score_pct >= 70 AND x.score_pct < 85");
  if (score === "high") where.push("x.score_pct >= 85");
  if (score === "none") where.push("x.score_pct IS NULL");
  for (const f of (q.flag ?? "").split(",").filter(Boolean)) {
    const flag = oneOf(f, FLAGS, "flag");
    if (flag === "needs_review") where.push("x.needs_review");
    if (flag === "legal_hold") where.push("x.legal_hold");
    if (flag === "transcript") where.push("x.has_transcript");
    if (flag === "no_transcript") where.push("NOT x.has_transcript");
    if (flag === "follow_up") where.push("(x.disposition = 'follow_up' OR x.action_items > 0)");
  }
  const topic = (q.topic ?? "").trim().slice(0, 100);
  if (topic) where.push(`(x.reason = ${arg(topic)} OR lower(${arg(topic)}) = ANY (x.topics))`);
  const text = (q.text ?? "").trim().slice(0, 200);
  if (text) {
    // Same search as conv-intel's transcript search (stored vector, migration 102), limited to this call.
    where.push(`x.conversation_id IS NOT NULL AND EXISTS (SELECT 1 FROM insight_segments g WHERE g.tenant_id = x.tenant_id
                  AND g.conversation_id = x.conversation_id AND g.search_tsv @@ plainto_tsquery('kb_text'::regconfig, kb_normalize(${arg(text)})))`);
  }
  if (scope) {
    const qs = arg(scope.queues);
    const es = arg(scope.extensions);
    where.push(`(x.queue_id = ANY (${qs}::uuid[]) OR x.agent_extension = ANY (${es}::text[]) OR x.extensions && ${es}::text[])`);
  }
  return { where, args, text, from, to };
}

/**
 * Every call with a recording path and its facts. Filters refer to `x`. The recording index row is the one
 * still kept when there is one (a call can have a deleted and a later on-demand recording).
 */
export function librarySql(where: string[], tail: string, select = "x.*"): string {
  return `
    WITH x AS (
      SELECT c.id, c.tenant_id, c.call_uuid::text AS call_id, c.start_stamp, c.caller_id_number,
             coalesce(nullif(r.destination_number, ''), c.destination_number) AS destination_number,
             r.caller_id_name, c.route_tag, ${recordedSql} AS playable,
             coalesce(ic.direction, r.direction, CASE WHEN c.call_class = 'internal' THEN 'internal' WHEN coalesce(c.call_class, '') <> '' THEN 'outbound' ELSE 'inbound' END) AS direction,
             coalesce(ic.agent_extension, r.answered_by_extension, rec.agent_extension) AS agent_extension,
             coalesce(au.display_name, asub.display_name) AS agent_name,
             coalesce(r.queue_id, CASE WHEN ic.queue_id ~* '^[0-9a-f-]{36}$' THEN ic.queue_id::uuid END) AS queue_id,
             q.display_name AS queue_name, coalesce(r.extensions, '{}') AS extensions,
             coalesce(rec.duration_sec::float8, nullif(c.billsec, 0)::float8, c.duration::float8) AS seconds,
             ic.id AS conversation_id, ic.language, ic.customer_sentiment AS sentiment,
             ic.post_call_status, s.summary, s.disposition, coalesce(s.reason, ins.reason) AS reason,
             coalesce(ins.topics, '{}') AS topics, jsonb_array_length(coalesce(ins.action_items, '[]')) AS action_items,
             ins.agent_talk_ratio, ev.score_pct, coalesce(ev.needs_review, false) AS needs_review, ev.evaluator,
             ic.id IS NOT NULL AND EXISTS (SELECT 1 FROM insight_segments g WHERE g.tenant_id = ic.tenant_id AND g.conversation_id = ic.id) AS has_transcript,
             rec.id AS recording_id, rec.status AS recording_status, rec.channels, rec.reason AS recording_reason,
             coalesce(rec.legal_hold, false) AS legal_hold, rec.deleted_reason,
             -- When retention will delete it, as the recordings service works it out (not stored).
             CASE WHEN rec.id IS NOT NULL AND NOT rec.legal_hold AND rec.status <> 'deleted' AND pol.days > 0
                  THEN coalesce(rec.ready_at, rec.started_at) + make_interval(days => pol.days) END AS delete_after
        FROM cdrs c
        LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text
        LEFT JOIN insight_conversations ic ON ic.tenant_id = c.tenant_id AND ic.call_id = c.call_uuid::text
        LEFT JOIN insight_summaries s ON s.tenant_id = ic.tenant_id AND s.conversation_id = ic.id
        LEFT JOIN insight_call_insights ins ON ins.tenant_id = ic.tenant_id AND ins.conversation_id = ic.id
        LEFT JOIN LATERAL (SELECT e.score_pct, e.needs_review, e.evaluator FROM insight_evaluations e
                            WHERE e.tenant_id = ic.tenant_id AND e.conversation_id = ic.id ORDER BY e.evaluated_at DESC LIMIT 1) ev ON true
        LEFT JOIN LATERAL (SELECT * FROM rec_recordings rr WHERE rr.tenant_id = c.tenant_id AND rr.call_id = c.call_uuid::text
                            ORDER BY (rr.status <> 'deleted') DESC, rr.started_at DESC LIMIT 1) rec ON true
        LEFT JOIN LATERAL (SELECT id, display_name FROM sip_subscribers
                            WHERE username = coalesce(ic.agent_extension, r.answered_by_extension, rec.agent_extension) LIMIT 1) asub ON true
        LEFT JOIN web_users au ON au.sip_subscriber_id = asub.id AND NOT au.disabled
        LEFT JOIN LATERAL (SELECT CASE WHEN p.policy->>'retention_days' ~ '^[0-9]{1,5}$' THEN (p.policy->>'retention_days')::int END AS days
                             FROM rec_policies p WHERE p.tenant_id = c.tenant_id) pol ON true
        LEFT JOIN acd_queues q ON q.id = coalesce(r.queue_id, CASE WHEN ic.queue_id ~* '^[0-9a-f-]{36}$' THEN ic.queue_id::uuid END)
       WHERE nullif(c.recording_path, '') IS NOT NULL AND c.call_uuid IS NOT NULL
         AND c.start_stamp >= $1::timestamptz AND c.start_stamp < $2::timestamptz
    )
    SELECT ${select} FROM x ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${tail}`;
}

type Row = {
  id: string; call_id: string; start_stamp: Date; caller_id_number: string | null; destination_number: string | null;
  caller_id_name: string | null; route_tag: string | null; playable: boolean; direction: string; agent_extension: string | null;
  agent_name: string | null; queue_id: string | null; queue_name: string | null; seconds: number | null; conversation_id: string | null;
  language: string | null; sentiment: number | null; post_call_status: string | null; summary: string | null; disposition: string | null;
  reason: string | null; topics: string[]; action_items: number; agent_talk_ratio: number | null; score_pct: number | null;
  needs_review: boolean; evaluator: string | null; has_transcript: boolean; recording_id: string | null; recording_status: string | null;
  channels: number | null; recording_reason: string | null; legal_hold: boolean; delete_after: Date | null; deleted_reason: string | null;
  match: { seq: number; speaker: string; start_ms: number; text: string } | null;
};

export interface LibraryItem {
  cdr_id: string;
  call_id: string;
  started_at: string;
  seconds: number | null;
  direction: string;
  customer: { number: string | null; name: string | null };
  dialled: string | null;
  agent: { extension: string; name: string | null } | null;
  queue: { id: string; name: string | null } | null;
  route: string | null;
  language: string | null;
  mood: "positive" | "neutral" | "negative" | null;
  sentiment: number | null;
  score_pct: number | null;
  scored_by: string | null;
  needs_review: boolean;
  reason: string | null;
  topics: string[];
  disposition: string | null;
  follow_ups: number;
  agent_talk_ratio: number | null;
  /** Null for people who may not play recordings (it is text from the call). */
  summary: string | null;
  transcript: "ready" | "pending" | "none";
  /** The first transcript line that matched `text`, with «» around the matched words. */
  match: { seq: number; speaker: string; start_ms: number; text: string } | null;
  recording: {
    playable: boolean; id: string | null; status: string | null; stereo: boolean; reason: string | null;
    legal_hold: boolean; delete_after: string | null; deleted_reason: string | null;
  };
}

export const moodOf = (s: number | null): LibraryItem["mood"] => (s === null ? null : s > POS ? "positive" : s < NEG ? "negative" : "neutral");

function toItem(r: Row, canPlay: boolean): LibraryItem {
  const customerNumber = r.direction === "outbound" ? r.destination_number : r.caller_id_number;
  return {
    cdr_id: String(r.id),
    call_id: r.call_id,
    started_at: r.start_stamp.toISOString(),
    seconds: r.seconds === null ? null : Math.round(Number(r.seconds)),
    direction: r.direction,
    customer: { number: customerNumber, name: r.direction === "outbound" ? null : r.caller_id_name && r.caller_id_name !== r.caller_id_number ? r.caller_id_name : null },
    dialled: r.direction === "outbound" ? null : r.destination_number,
    agent: r.agent_extension ? { extension: r.agent_extension, name: r.agent_name } : null,
    queue: r.queue_id ? { id: r.queue_id, name: r.queue_name } : null,
    route: r.route_tag,
    language: r.language,
    mood: moodOf(r.sentiment),
    sentiment: r.sentiment,
    score_pct: r.score_pct === null ? null : Math.round(r.score_pct * 10) / 10,
    scored_by: r.evaluator,
    needs_review: r.needs_review,
    reason: r.reason,
    topics: r.topics ?? [],
    disposition: r.disposition,
    follow_ups: r.action_items ?? 0,
    agent_talk_ratio: r.agent_talk_ratio,
    summary: canPlay ? r.summary : null,
    transcript: r.has_transcript ? "ready" : r.post_call_status === "pending" ? "pending" : "none",
    match: canPlay ? r.match ?? null : null,
    recording: {
      playable: r.playable, id: r.recording_id, status: r.recording_status, stereo: r.channels === 2, reason: r.recording_reason,
      legal_hold: r.legal_hold, delete_after: r.delete_after?.toISOString() ?? null, deleted_reason: r.deleted_reason,
    },
  };
}

/** Offset paging: the library sorts by several columns, and a filtered page of 50 is cheap to skip to. */
const encodeOffset = (n: number) => Buffer.from(`o:${n}`).toString("base64url");
function decodeOffset(c: string | undefined): number {
  if (!c) return 0;
  const m = /^o:(\d{1,7})$/.exec(Buffer.from(c, "base64url").toString());
  return m ? Number(m[1]) : 0;
}

export async function recordingLibraryRoutes(api: FastifyInstance, ctx: Ctx) {
  const who = async (tid: string, principal: Principal) => {
    const scope = await supervisorScope(ctx.db, tid, principal);
    const canPlay = isPlatformAdmin(principal) || (await ctx.db.tenant(tid, (c) =>
      c.query<{ ok: boolean }>("SELECT recording_playback_allowed AS ok FROM web_users WHERE id = $1 AND NOT disabled", [principal.id]))).rows[0]?.ok === true;
    return { scope: scope ? { queues: [...scope.queueIds], extensions: [...scope.extensions] } : null, canPlay };
  };

  api.get<P & { Querystring: LibraryQuery }>("/tenants/:tid/recordings/library", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const { scope, canPlay } = await who(tid, principal);
    const limit = limitOf(req.query.limit, 50);
    const offset = decodeOffset(req.query.cursor);
    const sort = SORTS[(req.query.sort ?? "newest") as keyof typeof SORTS];
    if (!sort) throw badRequest("Unknown sort", [{ field: "sort", message: `One of ${Object.keys(SORTS).join(", ")}` }]);
    const f = libraryFilters(req.query, scope, 1);
    const n = f.args.length;
    // The matching line of a transcript search, highlighted like conv-intel's search (only for the page shown).
    const match = f.text && canPlay
      ? `, (SELECT json_build_object('seq', g.seq, 'speaker', g.speaker, 'start_ms', g.start_ms,
            'text', ts_headline('kb_text'::regconfig, g.text, plainto_tsquery('kb_text'::regconfig, kb_normalize($${n + 3})), 'StartSel=«,StopSel=»,MaxWords=30,MinWords=12'))
           FROM insight_segments g WHERE g.tenant_id = x.tenant_id AND g.conversation_id = x.conversation_id
            AND g.search_tsv @@ plainto_tsquery('kb_text'::regconfig, kb_normalize($${n + 3})) ORDER BY g.seq LIMIT 1) AS match`
      : "";
    const rows = await ctx.db.tenant(tid, async (c) => {
      await c.query("SET LOCAL jit = off");
      return (await c.query<Row>(librarySql(f.where, `ORDER BY ${sort} LIMIT $${n + 1} OFFSET $${n + 2}`, `x.*${match}`),
        [...f.args, limit + 1, offset, ...(match ? [f.text] : [])])).rows;
    });
    const items = rows.slice(0, limit).map((r) => toItem(r, canPlay));
    return { items, next_cursor: rows.length > limit ? encodeOffset(offset + limit) : null, can_play: canPlay };
  });

  /** Totals for the filtered set, and the agents, queues and topics in it for the filter menus. */
  api.get<P & { Querystring: LibraryQuery }>("/tenants/:tid/recordings/library/summary", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const { scope } = await who(tid, principal);
    const f = libraryFilters(req.query, scope, 1);
    return ctx.db.tenant(tid, async (c) => {
      await c.query("SET LOCAL jit = off");
      const t = (await c.query(librarySql(f.where, "", `
          count(*)::int AS recordings,
          coalesce(sum(x.seconds), 0)::float8 AS seconds,
          count(*) FILTER (WHERE x.has_transcript)::int AS transcribed,
          count(x.score_pct)::int AS scored,
          round(avg(x.score_pct)::numeric, 1)::float8 AS avg_score_pct,
          count(x.sentiment)::int AS with_mood,
          count(*) FILTER (WHERE x.sentiment > ${POS})::int AS positive,
          count(*) FILTER (WHERE x.sentiment < ${NEG})::int AS negative,
          count(*) FILTER (WHERE x.needs_review)::int AS needs_review,
          count(*) FILTER (WHERE x.legal_hold)::int AS legal_hold,
          count(*) FILTER (WHERE x.disposition = 'follow_up' OR x.action_items > 0)::int AS follow_up,
          coalesce((SELECT json_agg(a ORDER BY a.calls DESC) FROM (
            SELECT x2.agent_extension AS extension, max(x2.agent_name) AS name, count(*)::int AS calls
              FROM x x2 ${f.where.length ? `WHERE ${f.where.map((w) => w.replace(/\bx\./g, "x2.")).join(" AND ")}` : ""}
             GROUP BY x2.agent_extension HAVING x2.agent_extension IS NOT NULL ORDER BY count(*) DESC LIMIT 200) a), '[]') AS agents,
          coalesce((SELECT json_agg(qq ORDER BY qq.calls DESC) FROM (
            SELECT x3.queue_id AS id, max(x3.queue_name) AS name, count(*)::int AS calls
              FROM x x3 ${f.where.length ? `WHERE ${f.where.map((w) => w.replace(/\bx\./g, "x3.")).join(" AND ")}` : ""}
             GROUP BY x3.queue_id HAVING x3.queue_id IS NOT NULL ORDER BY count(*) DESC LIMIT 100) qq), '[]') AS queues,
          coalesce((SELECT json_agg(tt ORDER BY tt.calls DESC) FROM (
            SELECT x4.reason AS label, count(*)::int AS calls
              FROM x x4 ${f.where.length ? `WHERE ${f.where.map((w) => w.replace(/\bx\./g, "x4.")).join(" AND ")}` : ""}
             GROUP BY x4.reason HAVING x4.reason IS NOT NULL ORDER BY count(*) DESC LIMIT 12) tt), '[]') AS topics`),
        f.args)).rows[0];
      return { ...t, from: f.from.toISOString(), to: f.to.toISOString() };
    });
  });
}
