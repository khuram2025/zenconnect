import { open } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { isPlatformAdmin, requireTenant, type Principal, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, forbidden, notFound, Problem } from "../lib/problem.js";
import { recordedSql } from "../lib/recording-status.js";
import { parse, z } from "../lib/validate.js";
import { locateRecording, parseRange } from "./recordings.js";
import { supervisorScope, type SupervisorScope } from "../auth/scope.js";

/**
 * Coaching (build plan P2-17, migration 096). Moments are flagged from conversation scoring (P2-13): an
 * auto-fail or a criterion the agent missed, at the time of its evidence. A supervisor cuts a clip of the
 * call around it, shares it with a team lead or the agent, and assigns a plan the agent works through.
 *
 *   GET    /tenants/:tid/coaching/moments?status=open&days=30   flagged moments (supervisor, tenant_admin)
 *   POST   /tenants/:tid/coaching/moments/:id/dismiss
 *   GET    /tenants/:tid/coaching/clips                          supervisors: every clip; agents: clips of
 *                                                                their calls and clips shared with them
 *   POST   /tenants/:tid/coaching/clips                          {call_id, start_ms, end_ms, title, note?, moment_id?}
 *   GET    /tenants/:tid/coaching/clips/:id/audio                the clip's audio only (cut WAV), for the people
 *                                                                above and only when recording playback is on for them
 *   POST   /tenants/:tid/coaching/clips/:id/shares               {user_ids, note?}
 *   DELETE /tenants/:tid/coaching/clips/:id
 *   GET    /tenants/:tid/coaching/plans?agent_user_id=           supervisors: every plan; agents: their own
 *   POST   /tenants/:tid/coaching/plans                          {agent_user_id, title, goal?, due_on?, items}
 *   PATCH  /tenants/:tid/coaching/plans/:id                      {status?, title?, goal?, due_on?}
 *   POST   /tenants/:tid/coaching/plans/:id/items/:item          {done}: the plan's agent or a supervisor
 *   GET    /tenants/:tid/coaching/feedback                       what was sent: supervisors their team's, agents their own
 *   POST   /tenants/:tid/coaching/feedback                       {agent_user_id, body, moment_ids, ai_drafted}: sent to the agent
 *   POST   /tenants/:tid/coaching/feedback/:id/read              {reply?}: the agent has read it, and may answer once
 *   GET    /tenants/:tid/coaching/settings                       {ai_moments, can_change}
 *   PUT    /tenants/:tid/coaching/settings                       {ai_moments} (tenant_admin)
 *   GET    /tenants/:tid/coaching/people                         people to share with or coach (supervisors)
 *
 * AI moments (ADR 0060, migration 161): when an administrator switches it on, conv-intel reads each finished call
 * and stores a few moments, each with words that are in the transcript; flagMoments lists them next to the scored
 * ones. The AI drafts, a person decides: feedback reaches an agent only through POST feedback.
 *
 * A supervisor limited to their own queues (ADR 0035 s12) coaches their team only: moments, clips, plans and
 * people of their queues and agents.
 *
 * Every change and every clip playback is in the audit log (coaching.*).
 */

type P = { Params: { tid: string; id: string; item: string }; Querystring: Record<string, string | undefined> };
const COACHES: Role[] = ["tenant_admin", "supervisor", "quality"];
const PEOPLE: Role[] = ["tenant_admin", "supervisor", "quality", "agent"];
const MAX_CLIP_MS = 300_000;

const isCoach = (roles: Role[]) => roles.includes("tenant_admin") || roles.includes("supervisor") || roles.includes("quality");

const NewClip = z.object({
  call_id: z.string().uuid("A recorded call id"),
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(1),
  title: z.string().trim().min(1, "Give the clip a title").max(200),
  note: z.string().trim().max(1000).optional(),
  moment_id: z.string().uuid().optional(),
}).refine((c) => c.end_ms > c.start_ms, { path: ["end_ms"], message: "The end must be after the start" })
  .refine((c) => c.end_ms - c.start_ms <= MAX_CLIP_MS, { path: ["end_ms"], message: "A clip is at most five minutes" });

const Share = z.object({
  user_ids: z.array(z.string().uuid()).min(1, "Pick at least one person").max(20),
  note: z.string().trim().max(500).optional(),
});

const Item = z.object({
  kind: z.enum(["clip", "task"]),
  clip_id: z.string().uuid().optional(),
  text: z.string().trim().min(1, "Describe the step").max(300),
}).refine((i) => (i.kind === "clip") === !!i.clip_id, { path: ["clip_id"], message: "A clip step needs a clip, a task step none" });

const NewPlan = z.object({
  agent_user_id: z.string().uuid(),
  title: z.string().trim().min(1, "Give the plan a title").max(200),
  goal: z.string().trim().max(1000).optional(),
  due_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date like 2027-01-31").optional(),
  items: z.array(Item).min(1, "Add at least one step").max(50),
});

const PatchPlan = z.object({
  status: z.enum(["active", "completed", "cancelled"]).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  goal: z.string().trim().max(1000).nullable().optional(),
  due_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const Done = z.object({ done: z.boolean() });
const Settings = z.object({ ai_moments: z.boolean() });
const NewFeedback = z.object({
  agent_user_id: z.string().uuid(),
  body: z.string().trim().min(1, "Write the feedback").max(4000),
  moment_ids: z.array(z.string().uuid()).max(10, "At most ten moments").default([]),
  ai_drafted: z.boolean().default(false),
});
const Read = z.object({ reply: z.string().trim().min(1).max(1000).optional() });

/**
 * Flags moments from scored conversations of the last `days` days (at most the 500 newest failing evaluations), and
 * the moments the AI found in calls of those days (insight_coaching, at most the 500 newest calls).
 */
export async function flagMoments(c: Tx, tid: string, days: number): Promise<number> {
  const r = await c.query(
    `WITH ev AS (
       SELECT e.id, e.tenant_id, e.conversation_id, e.agent_extension, e.score_pct, e.auto_fail, e.answers, e.sections,
              e.scorecard_id, e.scorecard_version
         FROM insight_evaluations e
        WHERE e.evaluated_at >= now() - make_interval(days => $2) AND (e.auto_fail OR NOT e.passed)
          AND e.ai_agent_id IS NULL -- AI agents' evaluations (100) are not people's coaching moments
        ORDER BY e.evaluated_at DESC LIMIT 500
     ), miss AS (
       SELECT ev.*, f.criterion_id, f.reason, f.at_ms, f.quote
         FROM ev LEFT JOIN LATERAL (
           SELECT a->>'criterion_id' AS criterion_id, a->>'reason' AS reason,
                  CASE WHEN a->'evidence'->0->>'at_ms' ~ '^[0-9]{1,9}$' THEN (a->'evidence'->0->>'at_ms')::int END AS at_ms,
                  a->'evidence'->0->>'quote' AS quote
             FROM jsonb_array_elements(ev.answers) WITH ORDINALITY AS x(a, n)
            WHERE a->>'value' = 'no' OR a->>'score' = '0'
            ORDER BY n LIMIT 1) f ON true
     )
     INSERT INTO coach_moments (tenant_id, call_id, agent_extension, agent_user_id, source, evaluation_id, criterion_id, kind,
                                title, detail, at_ms, score_pct, occurred_at, conversation_id, quote)
     SELECT $1, c.call_id, coalesce(m.agent_extension, c.agent_extension), u.id, 'evaluation', m.id, coalesce(m.criterion_id, ''),
            CASE WHEN m.auto_fail THEN 'auto_fail' ELSE 'missed' END,
            left(coalesce(crit.label, CASE WHEN m.auto_fail THEN 'Auto-fail on the scorecard' ELSE 'Below the passing score' END), 200),
            left(coalesce(nullif(m.reason, ''), nullif(m.quote, ''), 'Weakest part: ' || weak.t), 1000),
            m.at_ms, m.score_pct, c.started_at, c.id, regexp_replace(left(nullif(m.quote, ''), 300), '[0-9]{13,}', '[digits]', 'g')
       FROM miss m
       JOIN insight_conversations c ON c.id = m.conversation_id
       LEFT JOIN LATERAL (
         SELECT cr->>'label' AS label FROM insight_scorecard_versions v,
                jsonb_array_elements(v.definition->'sections') sec, jsonb_array_elements(sec->'criteria') cr
          WHERE v.scorecard_id = m.scorecard_id AND v.version = m.scorecard_version AND cr->>'id' = m.criterion_id LIMIT 1) crit ON true
       LEFT JOIN LATERAL (
         SELECT (sec->>'name') || ' ' || round((sec->>'score_pct')::numeric) || '%' AS t FROM jsonb_array_elements(m.sections) sec
          WHERE jsonb_typeof(sec->'score_pct') = 'number' ORDER BY (sec->>'score_pct')::float8 LIMIT 1) weak ON true
       LEFT JOIN LATERAL (
         SELECT w.id FROM sip_subscribers s JOIN web_users w ON w.sip_subscriber_id = s.id
          WHERE s.username = coalesce(m.agent_extension, c.agent_extension) AND NOT w.disabled ORDER BY w.created_at LIMIT 1) u ON true
     ON CONFLICT (tenant_id, evaluation_id, criterion_id) WHERE evaluation_id IS NOT NULL DO NOTHING`,
    [tid, days],
  );
  const ai = await c.query(
    `INSERT INTO coach_moments (tenant_id, call_id, agent_extension, agent_user_id, source, criterion_id, kind, title, detail, at_ms,
                                occurred_at, conversation_id, quote, suggestion)
     SELECT $1, k.call_id, k.agent_extension, u.id, 'ai', x.n::text, x.m->>'kind', left(x.m->>'title', 200), left(x.m->>'detail', 1000),
            CASE WHEN x.m->>'at_ms' ~ '^[0-9]{1,9}$' THEN (x.m->>'at_ms')::int END, k.started_at, k.id, left(x.m->>'quote', 300), left(x.m->>'suggestion', 500)
       FROM (SELECT ic.id, ic.call_id, ic.agent_extension, ic.started_at, g.moments
               FROM insight_coaching g JOIN insight_conversations ic ON ic.tenant_id = g.tenant_id AND ic.id = g.conversation_id
              WHERE g.created_at >= now() - make_interval(days => $2) ORDER BY g.created_at DESC LIMIT 500) k
       CROSS JOIN LATERAL jsonb_array_elements(k.moments) WITH ORDINALITY AS x(m, n)
       LEFT JOIN LATERAL (
         SELECT w.id FROM sip_subscribers s JOIN web_users w ON w.sip_subscriber_id = s.id
          WHERE s.username = k.agent_extension AND NOT w.disabled ORDER BY w.created_at LIMIT 1) u ON true
      WHERE x.m->>'kind' IN ('improve', 'praise') AND x.m->>'title' <> ''
     ON CONFLICT (tenant_id, conversation_id, criterion_id) WHERE source = 'ai' DO NOTHING`,
    [tid, days],
  );
  return (r.rowCount ?? 0) + (ai.rowCount ?? 0);
}

/** Cuts [startMs, endMs) out of a PCM WAV file: a new header and that part of the data, nothing else. */
export async function cutWav(file: string, startMs: number, endMs: number): Promise<Buffer> {
  const fh = await open(file, "r");
  try {
    const head = Buffer.alloc(Math.min(4096, (await fh.stat()).size));
    await fh.read(head, 0, head.length, 0);
    if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
    let off = 12;
    let fmt: Buffer | null = null;
    let dataStart = -1;
    let dataSize = 0;
    while (off + 8 <= head.length) {
      const id = head.toString("ascii", off, off + 4);
      const size = head.readUInt32LE(off + 4);
      if (id === "fmt ") fmt = Buffer.from(head.subarray(off + 8, off + 8 + size));
      if (id === "data") { dataStart = off + 8; dataSize = size; break; }
      off += 8 + size + (size % 2);
    }
    if (!fmt || fmt.length < 16 || dataStart < 0) throw new Error("no fmt or data chunk");
    const byteRate = fmt.readUInt32LE(8);
    const blockAlign = fmt.readUInt16LE(12) || 1;
    const total = Math.min(dataSize, (await fh.stat()).size - dataStart);
    const at = (ms: number) => Math.min(total, Math.floor((ms * byteRate) / 1000 / blockAlign) * blockAlign);
    const a = at(startMs);
    const b = at(endMs);
    const body = Buffer.alloc(Math.max(0, b - a));
    if (body.length) await fh.read(body, 0, body.length, dataStart + a);
    const out = Buffer.alloc(12 + 8 + fmt.length + 8);
    out.write("RIFF", 0, "ascii");
    out.writeUInt32LE(out.length - 8 + body.length, 4);
    out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii");
    out.writeUInt32LE(fmt.length, 16);
    fmt.copy(out, 20);
    out.write("data", 20 + fmt.length, "ascii");
    out.writeUInt32LE(body.length, 24 + fmt.length);
    return Buffer.concat([out, body]);
  } finally {
    await fh.close();
  }
}

/**
 * A supervisor limited to their own queues (migration 115, ADR 0035 s12) coaches their team only: SQL that a
 * call (by its id) went through one of their queues or was handled by one of their agents' extensions, and that
 * a person is one of their agents. `q` and `e` are text[] parameters; NULL means the whole company.
 */
const callInTeam = (call: string, q: string, e: string) => `(${q}::text[] IS NULL
  OR EXISTS (SELECT 1 FROM insight_conversations ic WHERE ic.call_id = ${call} AND (ic.queue_id = ANY(${q}::text[]) OR ic.agent_extension = ANY(${e}::text[])))
  OR EXISTS (SELECT 1 FROM rpt_calls rc WHERE rc.call_id = ${call} AND (rc.queue_id::text = ANY(${q}::text[]) OR rc.answered_by_extension = ANY(${e}::text[]))))`;
const personInTeam = (user: string, e: string) => `(${e}::text[] IS NULL
  OR EXISTS (SELECT 1 FROM web_users tw JOIN sip_subscribers ts ON ts.id = tw.sip_subscriber_id WHERE tw.id = ${user} AND ts.username = ANY(${e}::text[])))`;
/** The scope as the two SQL parameters (both null for the whole company). */
const teamArgs = (s: SupervisorScope | null): [string[] | null, string[] | null] => (s ? [[...s.queueIds], [...s.extensions]] : [null, null]);

const clipCols = `k.id, k.call_id, k.moment_id, k.agent_extension, k.agent_user_id, a.display_name AS agent_name, k.title, k.note,
  k.start_ms, k.end_ms, k.created_by, cb.display_name AS created_by_name, k.created_at,
  coalesce((SELECT json_agg(json_build_object('user_id', s.user_id, 'name', su.display_name, 'shared_at', s.shared_at) ORDER BY s.shared_at)
              FROM coach_clip_shares s LEFT JOIN web_users su ON su.id = s.user_id WHERE s.clip_id = k.id), '[]') AS shared_with`;
const clipFrom = `coach_clips k LEFT JOIN web_users a ON a.id = k.agent_user_id LEFT JOIN web_users cb ON cb.id = k.created_by`;

/** Who may see a clip: coaches, the agent of the call, and people it was shared with. */
const clipVisible = `(k.agent_user_id = $2 OR EXISTS (SELECT 1 FROM coach_clip_shares s WHERE s.clip_id = k.id AND s.user_id = $2))`;
/** A coach's clips: every clip, or for a supervisor limited to their queues ($3, $4) their team's and their own. */
const clipInTeam = `($4::text[] IS NULL OR k.created_by = $2 OR k.agent_extension = ANY($4::text[]) OR ${callInTeam("k.call_id", "$3", "$4")})`;

const planSelect = `SELECT p.id, p.agent_user_id, a.display_name AS agent_name, p.title, p.goal, p.status, p.due_on::text AS due_on,
    p.created_by, cb.display_name AS created_by_name, p.created_at, p.updated_at, p.completed_at,
    coalesce((SELECT json_agg(json_build_object('id', i.id, 'position', i.position, 'kind', i.kind, 'clip_id', i.clip_id, 'text', i.text,
                'done_at', i.done_at, 'done_by', i.done_by) ORDER BY i.position) FROM coach_plan_items i WHERE i.plan_id = p.id), '[]') AS items
  FROM coach_plans p LEFT JOIN web_users a ON a.id = p.agent_user_id LEFT JOIN web_users cb ON cb.id = p.created_by`;
/** A coach's plans: every plan, or for a supervisor limited to their queues ($3 their agents' extensions) their team's and their own. */
const planInTeam = `(p.created_by = $2 OR ${personInTeam("p.agent_user_id", "$3")})`;

/** Feedback with the moments it is about, as long as their calls are kept. */
const feedbackSelect = `SELECT f.id, f.agent_user_id, a.display_name AS agent_name, f.body, f.ai_drafted, f.created_by, cb.display_name AS created_by_name,
    f.created_at, f.read_at, f.reply, f.replied_at,
    coalesce((SELECT json_agg(json_build_object('id', m.id, 'kind', m.kind, 'title', m.title, 'quote', m.quote, 'at_ms', m.at_ms, 'occurred_at', m.occurred_at)
                              ORDER BY m.occurred_at, m.at_ms) FROM coach_moments m WHERE m.id = ANY(f.moment_ids)), '[]') AS moments
  FROM coach_feedback f LEFT JOIN web_users a ON a.id = f.agent_user_id LEFT JOIN web_users cb ON cb.id = f.created_by`;

async function playbackAllowed(c: Tx, p: Principal): Promise<boolean> {
  if (isPlatformAdmin(p)) return true;
  const r = await c.query<{ ok: boolean }>("SELECT recording_playback_allowed AS ok FROM web_users WHERE id = $1 AND NOT disabled", [p.id]);
  return r.rows[0]?.ok === true;
}

export async function coachingRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/coaching";
  /**
   * Coaches: administrators, supervisors and quality reviewers. A supervisor limited to their own queues
   * (migration 115) coaches only their team: moments, clips and plans of calls through their queues or of their
   * agents (`team`, the two SQL parameters; null for the whole company).
   */
  const requireCoach = async (req: FastifyRequest, tid: string) => {
    const r = await requireTenant(req, ctx.db, tid, COACHES);
    return { ...r, team: teamArgs(await supervisorScope(ctx.db, tid, r.principal)) };
  };
  /** For routes open to agents too: whether the caller coaches, and their team. */
  const coachOf = async (tid: string, principal: Principal, roles: Role[]) =>
    isCoach(roles) ? { coach: true, team: teamArgs(await supervisorScope(ctx.db, tid, principal)) } : { coach: false, team: teamArgs(null) };
  const lastFlag = new Map<string, number>();
  const played = new Map<string, number>();

  api.get<P>(`${base}/moments`, async (req) => {
    const { tid } = req.params;
    const { team: [tq, te] } = await requireCoach(req, tid);
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
    const status = ["open", "clipped", "dismissed", "sent", "all"].includes(req.query.status ?? "") ? req.query.status! : "open";
    return ctx.db.tenant(tid, async (c) => {
      const key = `${tid}:${days}`;
      if ((lastFlag.get(key) ?? 0) < Date.now() - 60_000) {
        lastFlag.set(key, Date.now());
        await flagMoments(c, tid, days);
      }
      const r = await c.query(
        `SELECT m.id, m.call_id, m.agent_extension, m.agent_user_id, a.display_name AS agent_name, m.source, m.evaluation_id, m.criterion_id,
                m.kind, m.title, m.detail, m.quote, m.suggestion, m.at_ms, m.score_pct, m.status, m.occurred_at, m.created_at,
                (SELECT k.id FROM coach_clips k WHERE k.moment_id = m.id ORDER BY k.created_at DESC LIMIT 1) AS clip_id,
                EXISTS (SELECT 1 FROM cdrs d WHERE d.call_uuid = CASE WHEN m.call_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN m.call_id::uuid END
                          AND nullif(d.recording_path, '') IS NOT NULL) AS recorded
           FROM coach_moments m LEFT JOIN web_users a ON a.id = m.agent_user_id
          WHERE m.occurred_at >= now() - make_interval(days => $1) AND ($2 = 'all' OR m.status = $2)
            AND ($4::text[] IS NULL OR m.agent_extension = ANY($4::text[]) OR ${callInTeam("m.call_id", "$3", "$4")})
          ORDER BY (m.kind = 'auto_fail') DESC, m.occurred_at DESC LIMIT 200`,
        [days, status, tq, te],
      );
      return { items: r.rows, days };
    });
  });

  api.post<P>(`${base}/moments/:id/dismiss`, async (req) => {
    const { tid, id } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    if (!isUuid(id)) throw notFound("Moment");
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `UPDATE coach_moments m SET status = 'dismissed', updated_at = now()
          WHERE m.id = $1 AND ($3::text[] IS NULL OR m.agent_extension = ANY($3::text[]) OR ${callInTeam("m.call_id", "$2", "$3")})
          RETURNING m.id, m.status, m.call_id`, [id, tq, te]);
      if (!r.rowCount) throw notFound("Moment");
      await audit(c, tid, principal.id, "coaching.moment.dismissed", `coaching_moment:${id}`, { call_id: r.rows[0].call_id });
      return r.rows[0];
    });
  });

  api.get<P>(`${base}/people`, async (req) => {
    const { tid } = req.params;
    const { team: [, te] } = await requireCoach(req, tid);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT w.id, w.display_name AS name, w.roles, s.username AS extension
           FROM web_users w LEFT JOIN sip_subscribers s ON s.id = w.sip_subscriber_id
          WHERE NOT w.disabled AND ($1::text[] IS NULL OR s.username = ANY($1::text[])) ORDER BY w.display_name LIMIT 500`, [te]);
      return { items: r.rows };
    });
  });

  api.get<P>(`${base}/clips`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, PEOPLE);
    const { coach, team: [tq, te] } = await coachOf(tid, principal, roles);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT ${clipCols}, (k.agent_user_id = $2) AS about_me FROM ${clipFrom}
          WHERE (($1 AND ${clipInTeam}) OR ${clipVisible}) ORDER BY k.created_at DESC LIMIT 200`,
        [coach, principal.id, tq, te],
      );
      return { items: r.rows };
    });
  });

  api.post<P>(`${base}/clips`, async (req, reply) => {
    const { tid } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    const b = parse(NewClip, req.body);
    const out = await ctx.db.tenant(tid, async (c) => {
      if (tq && !(await c.query(`SELECT 1 WHERE ${callInTeam("$1::text", "$2", "$3")}`, [b.call_id, tq, te])).rowCount) {
        throw badRequest("Not a call of your queues or your agents", [{ field: "call_id", message: "Not a call of your queues or your agents" }]);
      }
      const cdr = await c.query<{ secs: number; recorded: boolean }>(
        `SELECT c.billsec AS secs, ${recordedSql} AS recorded FROM cdrs c WHERE c.call_uuid = $1 ORDER BY ${recordedSql} DESC, c.id DESC LIMIT 1`,
        [b.call_id]);
      if (!cdr.rows[0]?.recorded) throw badRequest("This call has no recording", [{ field: "call_id", message: "This call has no recording" }]);
      const secs = cdr.rows[0].secs;
      if (secs > 0 && b.start_ms >= (secs + 1) * 1000) throw badRequest("The call is shorter than that", [{ field: "start_ms", message: "The call is shorter than that" }]);
      const conv = await c.query<{ agent_extension: string | null }>("SELECT agent_extension FROM insight_conversations WHERE call_id = $1 LIMIT 1", [b.call_id]);
      const row = { agent_extension: conv.rows[0]?.agent_extension ?? null };
      let momentAgent: string | null = null;
      if (b.moment_id) {
        const m = await c.query<{ agent_user_id: string | null; call_id: string }>("SELECT agent_user_id, call_id FROM coach_moments WHERE id = $1", [b.moment_id]);
        if (!m.rowCount || m.rows[0]!.call_id !== b.call_id) throw badRequest("Not a moment of this call", [{ field: "moment_id", message: "Not a moment of this call" }]);
        momentAgent = m.rows[0]!.agent_user_id;
      }
      const agent = momentAgent ?? (row.agent_extension ? (await c.query<{ id: string }>(
        `SELECT w.id FROM sip_subscribers s JOIN web_users w ON w.sip_subscriber_id = s.id WHERE s.username = $1 AND NOT w.disabled ORDER BY w.created_at LIMIT 1`,
        [row.agent_extension])).rows[0]?.id ?? null : null);
      const k = await c.query<{ id: string }>(
        `INSERT INTO coach_clips (tenant_id, call_id, moment_id, agent_extension, agent_user_id, title, note, start_ms, end_ms, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [tid, b.call_id, b.moment_id ?? null, row.agent_extension, agent, b.title, b.note ?? null, b.start_ms, b.end_ms, principal.id],
      );
      const id = k.rows[0]!.id;
      if (b.moment_id) await c.query("UPDATE coach_moments SET status = 'clipped', updated_at = now() WHERE id = $1 AND status = 'open'", [b.moment_id]);
      await audit(c, tid, principal.id, "coaching.clip.created", `coaching_clip:${id}`, { call_id: b.call_id, start_ms: b.start_ms, end_ms: b.end_ms, agent_user_id: agent });
      return (await c.query(`SELECT ${clipCols}, (k.agent_user_id = $2) AS about_me FROM ${clipFrom} WHERE k.id = $1`, [id, principal.id])).rows[0];
    });
    return reply.code(201).send(out);
  });

  api.delete<P>(`${base}/clips/:id`, async (req, reply) => {
    const { tid, id } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    if (!isUuid(id)) throw notFound("Clip");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(`DELETE FROM coach_clips k WHERE k.id = $1 AND ${clipInTeam} RETURNING k.call_id`, [id, principal.id, tq, te]);
      if (!r.rowCount) throw notFound("Clip");
      await audit(c, tid, principal.id, "coaching.clip.deleted", `coaching_clip:${id}`, { call_id: r.rows[0].call_id });
    });
    return reply.code(204).send();
  });

  api.post<P>(`${base}/clips/:id/shares`, async (req) => {
    const { tid, id } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    if (!isUuid(id)) throw notFound("Clip");
    const b = parse(Share, req.body);
    return ctx.db.tenant(tid, async (c) => {
      if (!(await c.query(`SELECT 1 FROM coach_clips k WHERE k.id = $1 AND ${clipInTeam}`, [id, principal.id, tq, te])).rowCount) throw notFound("Clip");
      // A limited supervisor shares with their team (and themselves) only.
      const users = await c.query<{ id: string }>(
        `SELECT w.id FROM web_users w WHERE w.id = ANY($1::uuid[]) AND NOT w.disabled AND (w.id = $2 OR ${personInTeam("w.id", "$3")})`,
        [b.user_ids, principal.id, te]);
      const known = new Set(users.rows.map((u) => u.id));
      const unknown = b.user_ids.filter((u) => !known.has(u));
      if (unknown.length) throw badRequest("Not a person of this company", [{ field: "user_ids", message: "Not a person of this company" }]);
      for (const u of known) {
        await c.query(`INSERT INTO coach_clip_shares (tenant_id, clip_id, user_id, shared_by, note) VALUES ($1, $2, $3, $4, $5)
                       ON CONFLICT (clip_id, user_id) DO NOTHING`, [tid, id, u, principal.id, b.note ?? null]);
      }
      await audit(c, tid, principal.id, "coaching.clip.shared", `coaching_clip:${id}`, { user_ids: [...known] });
      return (await c.query(`SELECT ${clipCols}, (k.agent_user_id = $2) AS about_me FROM ${clipFrom} WHERE k.id = $1`, [id, principal.id])).rows[0];
    });
  });

  api.get<P>(`${base}/clips/:id/audio`, async (req, reply) => {
    const { tid, id } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, PEOPLE);
    if (!isUuid(id)) throw notFound("Clip");
    const { coach, team: [tq, te] } = await coachOf(tid, principal, roles);
    const row = await ctx.db.tenant(tid, async (c) => {
      if (!(await playbackAllowed(c, principal))) throw forbidden("Recording playback is disabled for this user");
      const k = await c.query<{ call_id: string; start_ms: number; end_ms: number; visible: boolean }>(
        `SELECT k.call_id, k.start_ms, k.end_ms, (($1 AND ${clipInTeam}) OR ${clipVisible}) AS visible FROM coach_clips k WHERE k.id = $5`,
        [coach, principal.id, tq, te, id]);
      const clip = k.rows[0];
      if (!clip) return null;
      if (!clip.visible) throw forbidden("This clip was not shared with you");
      const d = await c.query<{ recording_path: string | null; sip_domain: string }>(
        `SELECT CASE WHEN ${recordedSql} THEN c.recording_path END AS recording_path, t.sip_domain
           FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.call_uuid = $1 ORDER BY ${recordedSql} DESC, c.id DESC LIMIT 1`, [clip.call_id]);
      return { ...clip, ...d.rows[0] };
    });
    if (!row) throw notFound("Clip");
    if (!row.recording_path || !row.sip_domain) throw new Problem(404, "not_recorded", "Not recorded", "The call of this clip has no recording.");
    const { file } = await locateRecording(ctx, row.recording_path, row.sip_domain);
    let wav: Buffer;
    try {
      wav = await cutWav(file, row.start_ms, row.end_ms);
    } catch {
      throw new Problem(415, "unsupported_recording", "Clip unavailable", "This recording cannot be cut into a clip.");
    }
    const range = parseRange(req.headers.range, wav.length);
    if (range === "invalid") {
      reply.header("Content-Range", `bytes */${wav.length}`);
      throw new Problem(416, "range_not_satisfiable", "Range not satisfiable");
    }
    if (!range || range.start === 0) {
      const key = `${principal.id}:${id}`;
      const now = Date.now();
      if ((played.get(key) ?? 0) < now - 60_000) {
        played.set(key, now);
        if (played.size > 5000) for (const [k, at] of played) if (at < now - 60_000) played.delete(k);
        await ctx.db.tenant(tid, (c) => audit(c, tid, principal.id, "coaching.clip.played", `coaching_clip:${id}`, { call_id: row.call_id }));
      }
    }
    reply.header("Content-Type", "audio/wav").header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store")
      .header("Content-Disposition", `inline; filename="clip-${id}.wav"`);
    if (range) {
      reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${wav.length}`);
      return reply.send(wav.subarray(range.start, range.end + 1));
    }
    return reply.send(wav);
  });

  api.get<P>(`${base}/plans`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, PEOPLE);
    const { coach, team: [, te] } = await coachOf(tid, principal, roles);
    const agent = req.query.agent_user_id && isUuid(req.query.agent_user_id) ? req.query.agent_user_id : null;
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `${planSelect} WHERE (($1 AND ${planInTeam}) OR p.agent_user_id = $2) AND ($4::uuid IS NULL OR p.agent_user_id = $4)
          ORDER BY (p.status = 'active') DESC, p.created_at DESC LIMIT 200`, [coach, principal.id, te, agent]);
      return { items: r.rows };
    });
  });

  api.post<P>(`${base}/plans`, async (req, reply) => {
    const { tid } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    const b = parse(NewPlan, req.body);
    const out = await ctx.db.tenant(tid, async (c) => {
      if (!(await c.query("SELECT 1 FROM web_users WHERE id = $1 AND NOT disabled", [b.agent_user_id])).rowCount) {
        throw badRequest("Not a person of this company", [{ field: "agent_user_id", message: "Not a person of this company" }]);
      }
      if (te && !(await c.query(`SELECT 1 WHERE ${personInTeam("$1::uuid", "$2")}`, [b.agent_user_id, te])).rowCount) {
        throw badRequest("Not one of your agents", [{ field: "agent_user_id", message: "Not one of your agents" }]);
      }
      const clipIds = b.items.flatMap((i) => (i.clip_id ? [i.clip_id] : []));
      if (clipIds.length) {
        const k = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM coach_clips k WHERE k.id = ANY($1::uuid[]) AND ${clipInTeam}`,
          [clipIds, principal.id, tq, te]);
        if (k.rows[0]!.n !== new Set(clipIds).size) throw badRequest("A clip of a step does not exist", [{ field: "items", message: "A clip of a step does not exist" }]);
      }
      const p = await c.query<{ id: string }>(
        `INSERT INTO coach_plans (tenant_id, agent_user_id, title, goal, due_on, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [tid, b.agent_user_id, b.title, b.goal ?? null, b.due_on ?? null, principal.id]);
      const pid = p.rows[0]!.id;
      for (const [n, i] of b.items.entries()) {
        await c.query(`INSERT INTO coach_plan_items (tenant_id, plan_id, position, kind, clip_id, text) VALUES ($1, $2, $3, $4, $5, $6)`,
          [tid, pid, n, i.kind, i.clip_id ?? null, i.text]);
        // The agent can hear the clips of their plan.
        if (i.clip_id) {
          await c.query(`INSERT INTO coach_clip_shares (tenant_id, clip_id, user_id, shared_by) VALUES ($1, $2, $3, $4) ON CONFLICT (clip_id, user_id) DO NOTHING`,
            [tid, i.clip_id, b.agent_user_id, principal.id]);
        }
      }
      await audit(c, tid, principal.id, "coaching.plan.created", `coaching_plan:${pid}`, { agent_user_id: b.agent_user_id, items: b.items.length });
      return (await c.query(`${planSelect} WHERE p.id = $1`, [pid])).rows[0];
    });
    return reply.code(201).send(out);
  });

  api.patch<P>(`${base}/plans/:id`, async (req) => {
    const { tid, id } = req.params;
    const { principal, team: [, te] } = await requireCoach(req, tid);
    if (!isUuid(id)) throw notFound("Plan");
    const b = parse(PatchPlan, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const cur = await c.query<{ status: string }>(
        `SELECT p.status FROM coach_plans p WHERE p.id = $1 AND ($3::text[] IS NULL OR ${planInTeam}) FOR UPDATE`, [id, principal.id, te]);
      if (!cur.rowCount) throw notFound("Plan");
      const status = b.status ?? cur.rows[0]!.status;
      await c.query(
        `UPDATE coach_plans SET status = $2, title = coalesce($3, title), goal = CASE WHEN $4 THEN $5 ELSE goal END,
                due_on = CASE WHEN $6 THEN $7::date ELSE due_on END, updated_at = now(),
                completed_at = CASE WHEN $2 = 'completed' THEN coalesce(completed_at, now()) END
          WHERE id = $1`,
        [id, status, b.title ?? null, b.goal !== undefined, b.goal ?? null, b.due_on !== undefined, b.due_on ?? null]);
      await audit(c, tid, principal.id, "coaching.plan.updated", `coaching_plan:${id}`, { from: cur.rows[0]!.status, to: status });
      return (await c.query(`${planSelect} WHERE p.id = $1`, [id])).rows[0];
    });
  });

  api.post<P>(`${base}/plans/:id/items/:item`, async (req) => {
    const { tid, id, item } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, PEOPLE);
    if (!isUuid(id) || !isUuid(item)) throw notFound("Plan");
    const b = parse(Done, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const { coach, team: [, te] } = await coachOf(tid, principal, roles);
      const p = await c.query<{ agent_user_id: string; status: string; coached: boolean }>(
        `SELECT p.agent_user_id, p.status, ($3::text[] IS NULL OR ${planInTeam}) AS coached FROM coach_plans p WHERE p.id = $1`, [id, principal.id, te]);
      const plan = p.rows[0];
      if (!plan || (!(coach && plan.coached) && plan.agent_user_id !== principal.id)) throw notFound("Plan");
      if (plan.status !== "active") throw new Problem(409, "plan_closed", "Conflict", "This plan is no longer active.");
      const r = await c.query(
        `UPDATE coach_plan_items SET done_at = CASE WHEN $3 THEN coalesce(done_at, now()) END, done_by = CASE WHEN $3 THEN coalesce(done_by, $4::uuid) END
          WHERE plan_id = $1 AND id = $2 RETURNING id`, [id, item, b.done, principal.id]);
      if (!r.rowCount) throw notFound("Step");
      await c.query("UPDATE coach_plans SET updated_at = now() WHERE id = $1", [id]);
      await audit(c, tid, principal.id, b.done ? "coaching.step.done" : "coaching.step.reopened", `coaching_plan:${id}`, { item });
      return (await c.query(`${planSelect} WHERE p.id = $1`, [id])).rows[0];
    });
  });

  api.get<P>(`${base}/settings`, async (req) => {
    const { tid } = req.params;
    const { roles, principal } = await requireCoach(req, tid);
    const r = await ctx.db.tenant(tid, (c) => c.query<{ ai_moments: boolean }>("SELECT ai_moments FROM coach_settings"));
    return { ai_moments: r.rows[0]?.ai_moments ?? false, can_change: roles.includes("tenant_admin") || isPlatformAdmin(principal) };
  });

  api.put<P>(`${base}/settings`, async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Settings, req.body);
    await ctx.db.tenant(tid, async (c) => {
      await c.query(
        `INSERT INTO coach_settings (tenant_id, ai_moments, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET ai_moments = EXCLUDED.ai_moments, updated_by = EXCLUDED.updated_by, updated_at = now()`, [tid, b.ai_moments, principal.id]);
      await audit(c, tid, principal.id, "coaching.settings.changed", "coaching_settings", { ai_moments: b.ai_moments });
    });
    return { ai_moments: b.ai_moments, can_change: true };
  });

  api.get<P>(`${base}/feedback`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, PEOPLE);
    const { coach, team: [, te] } = await coachOf(tid, principal, roles);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `${feedbackSelect} WHERE (($1 AND (f.created_by = $2 OR ${personInTeam("f.agent_user_id", "$3")})) OR f.agent_user_id = $2)
          ORDER BY f.created_at DESC LIMIT 100`, [coach, principal.id, te]);
      return { items: r.rows.map((f) => ({ ...f, about_me: f.agent_user_id === principal.id })) };
    });
  });

  api.post<P>(`${base}/feedback`, async (req, reply) => {
    const { tid } = req.params;
    const { principal, team: [tq, te] } = await requireCoach(req, tid);
    const b = parse(NewFeedback, req.body);
    const ids = [...new Set(b.moment_ids)];
    const out = await ctx.db.tenant(tid, async (c) => {
      const agent = await c.query(`SELECT 1 FROM web_users w WHERE w.id = $1 AND NOT w.disabled AND ${personInTeam("w.id", "$2")}`, [b.agent_user_id, te]);
      if (!agent.rowCount) throw badRequest("Not one of your agents", [{ field: "agent_user_id", message: "Not one of your agents" }]);
      if (ids.length) {
        // Only this agent's own moments, so nobody reads about a colleague's call.
        const m = await c.query(
          `SELECT m.id FROM coach_moments m WHERE m.id = ANY($1::uuid[]) AND m.agent_user_id = $2
              AND ($4::text[] IS NULL OR m.agent_extension = ANY($4::text[]) OR ${callInTeam("m.call_id", "$3", "$4")})`, [ids, b.agent_user_id, tq, te]);
        if (m.rowCount !== ids.length) throw badRequest("Not a moment of this agent", [{ field: "moment_ids", message: "Not a moment of this agent" }]);
      }
      const f = await c.query<{ id: string }>(
        `INSERT INTO coach_feedback (tenant_id, agent_user_id, body, moment_ids, ai_drafted, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [tid, b.agent_user_id, b.body, ids, b.ai_drafted, principal.id]);
      const id = f.rows[0]!.id;
      await c.query("UPDATE coach_moments SET status = 'sent', updated_at = now() WHERE id = ANY($1::uuid[]) AND status = 'open'", [ids]);
      await audit(c, tid, principal.id, "coaching.feedback.sent", `coaching_feedback:${id}`, { agent_user_id: b.agent_user_id, moments: ids.length, ai_drafted: b.ai_drafted });
      return (await c.query(`${feedbackSelect} WHERE f.id = $1`, [id])).rows[0];
    });
    return reply.code(201).send(out);
  });

  api.post<P>(`${base}/feedback/:id/read`, async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, PEOPLE);
    if (!isUuid(id)) throw notFound("Feedback");
    const b = parse(Read, req.body ?? {});
    return ctx.db.tenant(tid, async (c) => {
      const cur = await c.query<{ read: boolean; replied: boolean }>(
        "SELECT read_at IS NOT NULL AS read, reply IS NOT NULL AS replied FROM coach_feedback WHERE id = $1 AND agent_user_id = $2 FOR UPDATE", [id, principal.id]);
      if (!cur.rowCount) throw notFound("Feedback");
      if (b.reply && cur.rows[0]!.replied) throw new Problem(409, "already_answered", "Conflict", "You have already answered this feedback.");
      await c.query(
        `UPDATE coach_feedback SET read_at = coalesce(read_at, now()), reply = coalesce(reply, $2), replied_at = CASE WHEN $2::text IS NULL THEN replied_at ELSE now() END
          WHERE id = $1`, [id, b.reply ?? null]);
      if (b.reply || !cur.rows[0]!.read) await audit(c, tid, principal.id, b.reply ? "coaching.feedback.answered" : "coaching.feedback.read", `coaching_feedback:${id}`, {});
      return { ...(await c.query(`${feedbackSelect} WHERE f.id = $1`, [id])).rows[0], about_me: true };
    });
  });
}
