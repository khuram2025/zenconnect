import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Principal } from "../auth/principal.js";
import { supervisorScope, type SupervisorScope } from "../auth/scope.js";
import { audit } from "../lib/audit.js";
import { companyZone, validZone } from "../lib/company-zone.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import {
  ActivitiesSchema, MAX_SHIFT_MINUTES, activitiesProblem, liveAdherence, shiftAdherence,
  type Activity, type Interval, type PlannedShift, type StateRow,
} from "../lib/workforce.js";

/**
 * Workforce management (ADR 0163, migrations 163 and 164): shifts, publishing, adherence, time off, shift trades.
 *
 * Administrators and supervisors plan (a supervisor limited to their own queues: the agents of those queues).
 * Agents see their own published shifts under /workforce/me, ask for time off and trade shifts. The forecast the
 * plan is made against comes from the reporting service (forecast/workload).
 *
 * Days are the company's: every request that names a date may send ?time_zone= for a company without a zone.
 */

const PLANNERS = ["tenant_admin", "supervisor"] as const;
const DAY_MS = 86_400_000;

const Ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date like 2026-12-22")
  .refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s); }, "No such date");
const Hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "A time like 08:30");
const Minutes = z.number().int().min(15).max(MAX_SHIFT_MINUTES);
const Note = z.string().trim().max(200).nullable();
const LongNote = z.string().trim().max(500).nullable();

const SettingsBody = z.object({
  sla_target_pct: z.number().int().min(50).max(99),
  max_occupancy_pct: z.number().int().min(50).max(100),
  shrinkage_pct: z.number().int().min(0).max(60),
  adherence_grace_minutes: z.number().int().min(0).max(60),
  trades_need_approval: z.boolean(),
}).strict();
const DEFAULTS: z.infer<typeof SettingsBody> = { sla_target_pct: 80, max_occupancy_pct: 85, shrinkage_pct: 10, adherence_grace_minutes: 5, trades_need_approval: true };

const TemplateBody = z.object({ name: z.string().trim().min(1).max(60), start: Hhmm, minutes: Minutes, activities: ActivitiesSchema.default([]) }).strict();
const NewShifts = z.object({
  agent_ids: z.array(z.uuid()).min(1).max(200), dates: z.array(Ymd).min(1).max(31),
  start: Hhmm, minutes: Minutes, activities: ActivitiesSchema.default([]), note: Note.optional(),
}).strict();
const EditShift = z.object({ agent_id: z.uuid(), date: Ymd, start: Hhmm, minutes: Minutes, activities: ActivitiesSchema, note: Note }).partial().strict();
const Range = z.object({ from: Ymd, days: z.coerce.number().int().min(1).max(31).default(7) });
const CopyBody = z.object({ from: Ymd, to: Ymd, days: z.number().int().min(1).max(31).default(7) }).strict();
const AdjustBody = z.object({ queue_id: z.uuid(), day: Ymd, percent: z.number().int().min(-100).max(500), note: Note.optional() }).strict();
const TimeOffBody = z.object({
  kind: z.enum(["vacation", "sick", "personal", "other"]), from: Ymd, to: Ymd,
  /** Part of one day; without them, whole days. */
  start: Hhmm.optional(), end: Hhmm.optional(), note: LongNote.optional(),
}).strict();
const DecisionBody = z.object({ approve: z.boolean(), note: LongNote.optional() }).strict();
const TradeBody = z.object({ shift_id: z.uuid(), to_agent_id: z.uuid().nullable().optional(), return_shift_id: z.uuid().nullable().optional(), note: LongNote.optional() }).strict();

type Q = { time_zone?: string } & Record<string, string | undefined>;
type P = { Params: { tid: string }; Querystring: Q };
type PId = { Params: { tid: string; id: string }; Querystring: Q };

interface ShiftRow { id: string; agent_id: string; starts_at: Date; ends_at: Date; activities: Activity[]; note: string | null }
interface TimeOffRow { id: string; agent_id: string; kind: string; starts_at: Date; ends_at: Date; all_day: boolean; note: string | null; status: string; decision_note: string | null; created_at: Date; decided_at: Date | null }
interface TradeRow {
  id: string; kind: "give" | "swap"; from_agent: string; to_agent: string | null; shift_id: string; shift_starts_at: Date; shift_ends_at: Date;
  return_shift_id: string | null; return_starts_at: Date | null; return_ends_at: Date | null; note: string | null; status: string;
  created_at: Date; accepted_at: Date | null; closed_at: Date | null; closed_note: string | null;
}
interface Agent { id: string; name: string; extension: string | null; enabled: boolean; queue_ids: string[] }

const SHIFT = "id, agent_id, starts_at, ends_at, activities, note";
const TIME_OFF = "id, agent_id, kind, starts_at, ends_at, all_day, note, status, decision_note, created_at, decided_at";
const TRADE = `id, kind, from_agent, to_agent, shift_id, shift_starts_at, shift_ends_at, return_shift_id, return_starts_at, return_ends_at,
  note, status, created_at, accepted_at, closed_at, closed_note`;

const isOverlap = (e: unknown) => (e as { code?: string })?.code === "23P01";

async function zoneOf(c: Tx, tid: string, asked: unknown): Promise<string> {
  return (await companyZone(c, tid)) ?? validZone(asked) ?? "UTC";
}

/** The instants a range of local days starts and ends at. */
async function window(c: Tx, from: string, days: number, tz: string): Promise<{ from: Date; to: Date }> {
  return (await c.query<{ from: Date; to: Date }>(
    `SELECT $1::date::timestamp AT TIME ZONE $3 AS "from", ($1::date + $2::int)::timestamp AT TIME ZONE $3 AS "to"`, [from, days, tz])).rows[0]!;
}

async function settingsOf(c: Tx, tid: string): Promise<z.infer<typeof SettingsBody>> {
  const r = await c.query(
    "SELECT sla_target_pct, max_occupancy_pct, shrinkage_pct, adherence_grace_minutes, trades_need_approval FROM wfm_settings WHERE tenant_id = $1", [tid]);
  return r.rows[0] ?? { ...DEFAULTS };
}

/** The queue agents a planner may plan: everyone, or those of their queues (their own extension included). */
async function agentsOf(c: Tx, scope: SupervisorScope | null): Promise<Agent[]> {
  const r = await c.query<Agent>(
    `SELECT a.id, a.display_name AS name, s.username AS extension, a.enabled,
            coalesce((SELECT array_agg(m.queue_id::text) FROM acd_queue_members m WHERE m.agent_id = a.id), '{}') AS queue_ids
       FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
      WHERE $1::text[] IS NULL OR s.username = ANY ($1)
      ORDER BY a.display_name, a.id`, [scope ? [...scope.extensions] : null]);
  return r.rows;
}

function mustManage(agents: Agent[], ids: string[]): void {
  const known = new Set(agents.map((a) => a.id));
  if (ids.some((id) => !known.has(id))) throw notFound("Agent");
}

const timeOffIn = async (c: Tx, agents: string[], from: Date, to: Date, statuses = ["approved"]) => (await c.query<TimeOffRow>(
  `SELECT ${TIME_OFF} FROM wfm_time_off WHERE agent_id = ANY ($1::uuid[]) AND status = ANY ($4) AND starts_at < $3 AND ends_at > $2 ORDER BY starts_at`,
  [agents, from, to, statuses])).rows;

const shiftsIn = async (c: Tx, table: "wfm_shifts" | "wfm_published_shifts", agents: string[], from: Date, to: Date) => (await c.query<ShiftRow>(
  `SELECT ${SHIFT} FROM ${table} WHERE agent_id = ANY ($1::uuid[]) AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at, id`, [agents, from, to])).rows;

/** Recorded states that touch from..to. A state older than two days is only read when it is still going on. */
const statesIn = async (c: Tx, agents: string[], from: Date, to: Date) => {
  const r = await c.query<StateRow & { agent_id: string }>(
    `SELECT agent_id, state, reason, started_at, ended_at FROM acd_agent_state_log
      WHERE agent_id = ANY ($1::uuid[]) AND started_at < $3 AND (ended_at IS NULL OR (ended_at > $2 AND started_at > $2 - interval '2 days'))`, [agents, from, to]);
  return groupBy(r.rows, (x) => x.agent_id);
};

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))!).push(r);
  return m;
}

/** One change at a time to a company's trades and published shifts, so two trades cannot move the same shift. */
const lockTrades = (c: Tx, tid: string) => c.query("SELECT pg_advisory_xact_lock(hashtextextended('wfm-trades:' || $1, 0))", [tid]);

const covers = (o: Interval, s: { starts_at: Date; ends_at: Date }) => o.starts_at < s.ends_at && o.ends_at > s.starts_at;

/** Why an agent cannot take a shift at these times, or null. `without`: a shift they give away in exchange. */
async function busyReason(c: Tx, agent: string, s: { starts_at: Date; ends_at: Date }, without: string | null): Promise<string | null> {
  const r = await c.query<{ why: string }>(
    `SELECT 'has another shift at that time' AS why FROM wfm_published_shifts
      WHERE agent_id = $1 AND starts_at < $3 AND ends_at > $2 AND id IS DISTINCT FROM $4
     UNION ALL
     SELECT 'has time off at that time' FROM wfm_time_off WHERE agent_id = $1 AND status = 'approved' AND starts_at < $3 AND ends_at > $2 LIMIT 1`,
    [agent, s.starts_at, s.ends_at, without]);
  return r.rows[0]?.why ?? null;
}

/** Moves the shifts of an agreed trade. Throws when they are no longer what was agreed. */
async function carryOut(c: Tx, t: TradeRow): Promise<void> {
  const wanted = [
    { id: t.shift_id, owner: t.from_agent, taker: t.to_agent!, starts_at: t.shift_starts_at, ends_at: t.shift_ends_at },
    ...(t.return_shift_id ? [{ id: t.return_shift_id, owner: t.to_agent!, taker: t.from_agent, starts_at: t.return_starts_at!, ends_at: t.return_ends_at! }] : []),
  ];
  for (const w of wanted) {
    if (w.starts_at.getTime() <= Date.now()) throw conflict("shift_started", "The shift has already started");
    for (const table of ["wfm_published_shifts", "wfm_shifts"]) {
      const same = await c.query(`SELECT 1 FROM ${table} WHERE id = $1 AND agent_id = $2 AND starts_at = $3 AND ends_at = $4 FOR UPDATE`, [w.id, w.owner, w.starts_at, w.ends_at]);
      if (!same.rowCount) throw conflict("shift_changed", "The shift was changed after this trade was offered. Decline the trade, or undo the change.");
    }
  }
  const [a, b] = wanted;
  const why = (await busyReason(c, a!.taker, a!, b?.id ?? null)) ?? (b ? await busyReason(c, b.taker, b, a!.id) : null);
  if (why) throw conflict("agent_busy", `The colleague ${why}`);
  try {
    for (const table of ["wfm_published_shifts", "wfm_shifts"]) {
      await c.query(`UPDATE ${table} SET agent_id = CASE id WHEN $1::uuid THEN $2::uuid ELSE $4::uuid END WHERE id IN ($1::uuid, $3::uuid)`,
        [a!.id, a!.taker, b?.id ?? null, b?.taker ?? null]);
    }
  } catch (e) {
    if (isOverlap(e)) throw conflict("agent_busy", "The new plan already has another shift for one of them at that time");
    throw e;
  }
}

export async function workforceRoutes(api: FastifyInstance, ctx: Ctx) {
  const checkId = (req: FastifyRequest) => {
    const { id } = req.params as { id?: string };
    if (id !== undefined && !isUuid(id)) throw notFound();
  };
  const planner = async (req: FastifyRequest, tid: string) => {
    checkId(req);
    const { principal, roles } = await requireTenant(req, ctx.db, tid, [...PLANNERS]);
    return { principal, roles, scope: await supervisorScope(ctx.db, tid, principal) };
  };

  // ------------------------------------------------------------------------------ rules, templates, forecast changes
  api.get<P>("/tenants/:tid/workforce/settings", async (req) => {
    await planner(req, req.params.tid);
    return ctx.db.tenant(req.params.tid, (c) => settingsOf(c, req.params.tid));
  });

  api.put<P>("/tenants/:tid/workforce/settings", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(SettingsBody, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const before = await settingsOf(c, tid);
      await c.query(
        `INSERT INTO wfm_settings (tenant_id, sla_target_pct, max_occupancy_pct, shrinkage_pct, adherence_grace_minutes, trades_need_approval, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id) DO UPDATE SET sla_target_pct = EXCLUDED.sla_target_pct, max_occupancy_pct = EXCLUDED.max_occupancy_pct,
           shrinkage_pct = EXCLUDED.shrinkage_pct, adherence_grace_minutes = EXCLUDED.adherence_grace_minutes,
           trades_need_approval = EXCLUDED.trades_need_approval, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, b.sla_target_pct, b.max_occupancy_pct, b.shrinkage_pct, b.adherence_grace_minutes, b.trades_need_approval, principal.id]);
      await audit(c, tid, principal.id, "workforce.settings_changed", `tenant/${tid}`, { from: before, to: b });
      return b;
    });
  });

  const template = (body: unknown) => {
    const b = parse(TemplateBody, body);
    const why = activitiesProblem(b.activities, b.minutes);
    if (why) throw badRequest("Check the breaks", [{ field: "activities", message: why }]);
    return b;
  };
  const TEMPLATE = "id, name, to_char(start_time, 'HH24:MI') AS start, minutes, activities";
  const nameTaken = (e: unknown) => ((e as { code?: string })?.code === "23505" ? conflict("template_exists", "A shift template with this name already exists") : e);

  api.get<P>("/tenants/:tid/workforce/templates", async (req) => {
    await planner(req, req.params.tid);
    return ctx.db.tenant(req.params.tid, async (c) => ({ items: (await c.query(`SELECT ${TEMPLATE} FROM wfm_shift_templates ORDER BY start_time, name`)).rows }));
  });
  api.post<P>("/tenants/:tid/workforce/templates", async (req, reply) => {
    const { tid } = req.params;
    await planner(req, tid);
    const b = template(req.body);
    const row = await ctx.db.tenant(tid, async (c) => (await c.query(
      `INSERT INTO wfm_shift_templates (tenant_id, name, start_time, minutes, activities) VALUES ($1, $2, $3::time, $4, $5) RETURNING ${TEMPLATE}`,
      [tid, b.name, b.start, b.minutes, JSON.stringify(b.activities)])).rows[0]).catch((e) => { throw nameTaken(e); });
    return reply.status(201).send(row);
  });
  api.put<PId>("/tenants/:tid/workforce/templates/:id", async (req) => {
    const { tid, id } = req.params;
    await planner(req, tid);
    const b = template(req.body);
    const row = await ctx.db.tenant(tid, async (c) => (await c.query(
      `UPDATE wfm_shift_templates SET name = $2, start_time = $3::time, minutes = $4, activities = $5, updated_at = now() WHERE id = $1 RETURNING ${TEMPLATE}`,
      [id, b.name, b.start, b.minutes, JSON.stringify(b.activities)])).rows[0]).catch((e) => { throw nameTaken(e); });
    if (!row) throw notFound("Shift template");
    return row;
  });
  api.delete<PId>("/tenants/:tid/workforce/templates/:id", async (req, reply) => {
    const { tid, id } = req.params;
    await planner(req, tid);
    const n = await ctx.db.tenant(tid, async (c) => (await c.query("DELETE FROM wfm_shift_templates WHERE id = $1", [id])).rowCount);
    if (!n) throw notFound("Shift template");
    return reply.status(204).send();
  });

  /** Changes one day's forecast of one queue; percent 0 takes the change back. */
  api.put<P>("/tenants/:tid/workforce/forecast-adjustments", async (req) => {
    const { tid } = req.params;
    const { principal, scope } = await planner(req, tid);
    const b = parse(AdjustBody, req.body);
    if (scope && !scope.queueIds.has(b.queue_id)) throw notFound("Queue");
    return ctx.db.tenant(tid, async (c) => {
      if (!(await c.query("SELECT 1 FROM acd_queues WHERE id = $1", [b.queue_id])).rowCount) throw notFound("Queue");
      if (b.percent === 0) await c.query("DELETE FROM wfm_forecast_adjustments WHERE queue_id = $1 AND day = $2::date", [b.queue_id, b.day]);
      else {
        await c.query(
          `INSERT INTO wfm_forecast_adjustments (tenant_id, queue_id, day, percent, note, updated_by) VALUES ($1, $2, $3::date, $4, $5, $6)
           ON CONFLICT (tenant_id, queue_id, day) DO UPDATE SET percent = EXCLUDED.percent, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [tid, b.queue_id, b.day, b.percent, b.note || null, principal.id]);
      }
      await audit(c, tid, principal.id, "workforce.forecast_adjusted", `queue/${b.queue_id}`, { day: b.day, percent: b.percent, note: b.note || null });
      return { queue_id: b.queue_id, day: b.day, percent: b.percent, note: b.note || null };
    });
  });

  // ------------------------------------------------------------------------------ the plan
  /** The plan for a range of days: who, the shifts with how they differ from what agents see, time off. */
  api.get<P>("/tenants/:tid/workforce/schedule", async (req) => {
    const { tid } = req.params;
    const { scope } = await planner(req, tid);
    const q = parse(Range, req.query);
    return ctx.db.tenant(tid, async (c) => {
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const w = await window(c, q.from, q.days, tz);
      const all = await agentsOf(c, scope);
      const ids = all.map((a) => a.id);
      const shifts = await shiftsIn(c, "wfm_shifts", ids, w.from, w.to);
      const published = await shiftsIn(c, "wfm_published_shifts", ids, w.from, w.to);
      // The published copy of a shift that was moved here from another week, or to somebody else.
      const pub = new Map((await c.query<ShiftRow>(`SELECT ${SHIFT} FROM wfm_published_shifts WHERE id = ANY ($1::uuid[])`, [shifts.map((s) => s.id)])).rows.map((s) => [s.id, s]));
      const here = new Set(shifts.map((s) => s.id));
      const key = (s: ShiftRow) => JSON.stringify([s.agent_id, s.starts_at, s.ends_at, s.activities.map((a) => [a.kind, a.offset, a.minutes]), s.note]);
      const state = (s: ShiftRow) => { const p = pub.get(s.id); return !p ? "new" : key(p) === key(s) ? "published" : "changed"; };
      const items = shifts.map((s) => ({ ...s, state: state(s) }));
      const removed = published.filter((s) => !here.has(s.id));
      const time_off = await timeOffIn(c, ids, w.from, w.to, ["approved", "pending"]);
      const used = new Set([...shifts, ...removed].map((s) => s.agent_id));
      const queues = (await c.query<{ id: string }>("SELECT id, display_name AS name, number FROM acd_queues WHERE enabled ORDER BY number")).rows;
      return {
        time_zone: tz, from: q.from, days: q.days,
        week_start: (await c.query<{ week_start: number }>("SELECT week_start FROM rpt_settings WHERE tenant_id = $1", [tid])).rows[0]?.week_start ?? 1,
        agents: all.filter((a) => a.enabled || used.has(a.id)),
        queues: scope ? queues.filter((x) => scope.queueIds.has(x.id)) : queues,
        shifts: items, removed, time_off,
        unpublished: items.filter((s) => s.state !== "published").length + removed.length,
      };
    });
  });

  /** The same shift for several agents on several days. Those who already work or are off are left out, with why. */
  api.post<P>("/tenants/:tid/workforce/shifts", async (req, reply) => {
    const { tid } = req.params;
    const { principal, scope } = await planner(req, tid);
    const b = parse(NewShifts, req.body);
    const why = activitiesProblem(b.activities, b.minutes);
    if (why) throw badRequest("Check the breaks", [{ field: "activities", message: why }]);
    const out = await ctx.db.tenant(tid, async (c) => {
      mustManage(await agentsOf(c, scope), b.agent_ids);
      const tz = await zoneOf(c, tid, req.query.time_zone);
      return insertShifts(c, tid, principal, [...new Set(b.agent_ids)].flatMap((agent_id) => [...new Set(b.dates)].map((date) => ({ agent_id, date }))), async (x) => {
        const r = await c.query<{ s: Date }>("SELECT ($1::date + $2::time) AT TIME ZONE $3 AS s", [x.date, b.start, tz]);
        return { starts_at: r.rows[0]!.s, ends_at: new Date(r.rows[0]!.s.getTime() + b.minutes * 60_000), activities: b.activities, note: b.note || null };
      });
    });
    return reply.status(out.created ? 201 : 200).send(out);
  });

  async function insertShifts<T extends { agent_id: string; date: string }>(
    c: Tx, tid: string, principal: Principal, list: T[], shape: (x: T) => Promise<Omit<ShiftRow, "id" | "agent_id">>,
  ) {
    let created = 0;
    const skipped: Array<{ agent_id: string; date: string; reason: "overlap" | "time_off" }> = [];
    for (const x of list) {
      const s = await shape(x);
      const busy = await c.query<{ why: "overlap" | "time_off" }>(
        `SELECT 'overlap' AS why FROM wfm_shifts WHERE agent_id = $1 AND starts_at < $3 AND ends_at > $2
         UNION ALL SELECT 'time_off' FROM wfm_time_off WHERE agent_id = $1 AND status = 'approved' AND starts_at < $3 AND ends_at > $2 LIMIT 1`,
        [x.agent_id, s.starts_at, s.ends_at]);
      if (busy.rows[0]) { skipped.push({ agent_id: x.agent_id, date: x.date, reason: busy.rows[0].why }); continue; }
      await c.query("INSERT INTO wfm_shifts (tenant_id, agent_id, starts_at, ends_at, activities, note, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [tid, x.agent_id, s.starts_at, s.ends_at, JSON.stringify(s.activities), s.note, principal.id]);
      created++;
    }
    return { created, skipped };
  }

  api.patch<PId>("/tenants/:tid/workforce/shifts/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, scope } = await planner(req, tid);
    const b = parse(EditShift, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const agents = await agentsOf(c, scope);
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const old = (await c.query<ShiftRow & { date: string; start: string }>(
        `SELECT ${SHIFT}, to_char(starts_at AT TIME ZONE $2, 'YYYY-MM-DD') AS date, to_char(starts_at AT TIME ZONE $2, 'HH24:MI') AS start
           FROM wfm_shifts WHERE id = $1 FOR UPDATE`, [id, tz])).rows[0];
      if (!old || !agents.some((a) => a.id === old.agent_id)) throw notFound("Shift");
      if (b.agent_id) mustManage(agents, [b.agent_id]);
      const minutes = b.minutes ?? Math.round((old.ends_at.getTime() - old.starts_at.getTime()) / 60_000);
      const activities = b.activities ?? old.activities;
      const why = activitiesProblem(activities, minutes);
      if (why) throw badRequest("Check the breaks", [{ field: "activities", message: why }]);
      const agent = b.agent_id ?? old.agent_id;
      const starts = (await c.query<{ s: Date }>("SELECT ($1::date + $2::time) AT TIME ZONE $3 AS s", [b.date ?? old.date, b.start ?? old.start, tz])).rows[0]!.s;
      const ends = new Date(starts.getTime() + minutes * 60_000);
      const moved = agent !== old.agent_id || starts.getTime() !== old.starts_at.getTime() || ends.getTime() !== old.ends_at.getTime();
      if (moved && (await timeOffIn(c, [agent], starts, ends)).length) throw conflict("time_off", "This agent has approved time off then");
      return (await c.query(
        `UPDATE wfm_shifts SET agent_id = $2, starts_at = $3, ends_at = $4, activities = $5, note = $6, updated_by = $7, updated_at = now() WHERE id = $1 RETURNING ${SHIFT}`,
        [id, agent, starts, ends, JSON.stringify(activities), b.note === undefined ? old.note : b.note || null, principal.id])).rows[0];
    }).catch((e) => { throw isOverlap(e) ? conflict("shift_overlap", "This agent already has a shift at that time") : e; });
  });

  api.delete<PId>("/tenants/:tid/workforce/shifts/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { scope } = await planner(req, tid);
    await ctx.db.tenant(tid, async (c) => {
      const ids = (await agentsOf(c, scope)).map((a) => a.id);
      if (!(await c.query("DELETE FROM wfm_shifts WHERE id = $1 AND agent_id = ANY ($2::uuid[])", [id, ids])).rowCount) throw notFound("Shift");
    });
    return reply.status(204).send();
  });

  /** Repeats the shifts of one range of days in another, at the same local times. */
  api.post<P>("/tenants/:tid/workforce/schedule/copy", async (req) => {
    const { tid } = req.params;
    const { principal, scope } = await planner(req, tid);
    const b = parse(CopyBody, req.body);
    const shift = Math.round((Date.parse(b.to) - Date.parse(b.from)) / DAY_MS);
    if (Math.abs(shift) < b.days) throw badRequest("The two periods overlap", [{ field: "to", message: "Pick days outside the ones you copy" }]);
    return ctx.db.tenant(tid, async (c) => {
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const w = await window(c, b.from, b.days, tz);
      const agents = (await agentsOf(c, scope)).filter((a) => a.enabled).map((a) => a.id);
      const src = (await c.query<ShiftRow & { date: string; to_start: Date }>(
        `SELECT ${SHIFT}, to_char((starts_at AT TIME ZONE $4) + make_interval(days => $5), 'YYYY-MM-DD') AS date,
                ((starts_at AT TIME ZONE $4) + make_interval(days => $5)) AT TIME ZONE $4 AS to_start
           FROM wfm_shifts WHERE agent_id = ANY ($1::uuid[]) AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at, id`, [agents, w.from, w.to, tz, shift])).rows;
      return insertShifts(c, tid, principal, src, async (s) => ({
        starts_at: s.to_start, ends_at: new Date(s.to_start.getTime() + s.ends_at.getTime() - s.starts_at.getTime()), activities: s.activities, note: s.note,
      }));
    });
  });

  /** Shows the plan for these days to the agents. */
  api.post<P>("/tenants/:tid/workforce/schedule/publish", async (req) => {
    const { tid } = req.params;
    const { principal, scope } = await planner(req, tid);
    const b = parse(z.object({ from: Ymd, days: z.number().int().min(1).max(31).default(7) }).strict(), req.body);
    return ctx.db.tenant(tid, async (c) => {
      await lockTrades(c, tid);
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const w = await window(c, b.from, b.days, tz);
      const args = [(await agentsOf(c, scope)).map((a) => a.id), w.from, w.to];
      // Checked at the end: a shift may take the place of one that moves or goes in the same step.
      await c.query("SET CONSTRAINTS wfm_published_shifts_overlap DEFERRED");
      const gone = await c.query(
        `DELETE FROM wfm_published_shifts p WHERE p.agent_id = ANY ($1::uuid[]) AND p.starts_at >= $2 AND p.starts_at < $3
            AND NOT EXISTS (SELECT 1 FROM wfm_shifts s WHERE s.id = p.id AND s.starts_at >= $2 AND s.starts_at < $3 AND s.agent_id = ANY ($1::uuid[]))`, args);
      const put = await c.query(
        `INSERT INTO wfm_published_shifts (id, tenant_id, agent_id, starts_at, ends_at, activities, note, published_by)
         SELECT id, tenant_id, agent_id, starts_at, ends_at, activities, note, $4 FROM wfm_shifts
          WHERE agent_id = ANY ($1::uuid[]) AND starts_at >= $2 AND starts_at < $3
         ON CONFLICT (id) DO UPDATE SET agent_id = EXCLUDED.agent_id, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at,
           activities = EXCLUDED.activities, note = EXCLUDED.note, published_by = EXCLUDED.published_by, published_at = now()
          WHERE (wfm_published_shifts.agent_id, wfm_published_shifts.starts_at, wfm_published_shifts.ends_at, wfm_published_shifts.activities, wfm_published_shifts.note)
                IS DISTINCT FROM (EXCLUDED.agent_id, EXCLUDED.starts_at, EXCLUDED.ends_at, EXCLUDED.activities, EXCLUDED.note)`, [...args, principal.id]);
      await c.query("SET CONSTRAINTS wfm_published_shifts_overlap IMMEDIATE");
      // Trades that no longer match a published shift cannot go through.
      const dropped = await c.query(
        `UPDATE wfm_shift_trades t SET status = 'cancelled', closed_at = now(), closed_by = $1, closed_note = 'The schedule changed'
          WHERE status IN ('offered', 'accepted') AND (
            NOT EXISTS (SELECT 1 FROM wfm_published_shifts p WHERE p.id = t.shift_id AND p.agent_id = t.from_agent AND p.starts_at = t.shift_starts_at AND p.ends_at = t.shift_ends_at)
            OR (t.return_shift_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM wfm_published_shifts p
                  WHERE p.id = t.return_shift_id AND p.agent_id = t.to_agent AND p.starts_at = t.return_starts_at AND p.ends_at = t.return_ends_at)))`, [principal.id]);
      const body = { published: put.rowCount ?? 0, removed: gone.rowCount ?? 0, trades_cancelled: dropped.rowCount ?? 0 };
      await audit(c, tid, principal.id, "workforce.schedule_published", `schedule/${b.from}`, { days: b.days, ...body });
      return body;
    }).catch((e) => {
      throw isOverlap(e) ? conflict("shift_overlap", "A shift published on a nearby day overlaps this plan. Publish that day too.") : e;
    });
  });

  // ------------------------------------------------------------------------------ adherence
  /** Who keeps to the published schedule right now. */
  api.get<P>("/tenants/:tid/workforce/adherence", async (req) => {
    const { tid } = req.params;
    const { scope } = await planner(req, tid);
    return ctx.db.tenant(tid, async (c) => {
      const now = new Date();
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const { adherence_grace_minutes: grace } = await settingsOf(c, tid);
      const agents = (await agentsOf(c, scope)).filter((a) => a.enabled);
      const ids = agents.map((a) => a.id);
      // Shifts last at most 16 hours: yesterday evening's may still go on, and the next one is worth showing.
      const from = new Date(now.getTime() - DAY_MS), to = new Date(now.getTime() + DAY_MS);
      const shifts = groupBy(await shiftsIn(c, "wfm_published_shifts", ids, from, to), (s) => s.agent_id);
      const off = groupBy(await timeOffIn(c, ids, from, to), (t) => t.agent_id);
      const states = await statesIn(c, ids, from, now);
      const items = agents.map((a) => {
        const mine = shifts.get(a.id) ?? [], myOff = off.get(a.id) ?? [], log = states.get(a.id) ?? [];
        const shift = mine.find((s) => s.starts_at <= now && s.ends_at > now) ?? null;
        const live = liveAdherence(mine, myOff, log, grace, now);
        const cur = log.find((r) => r.ended_at === null);
        return {
          agent_id: a.id, name: a.name, extension: a.extension, queue_ids: a.queue_ids, ...live,
          state: cur?.state ?? "logged_out", reason: cur?.reason ?? null, state_since: cur?.started_at ?? null,
          shift: shift && { starts_at: shift.starts_at, ends_at: shift.ends_at },
          today: shift ? shiftAdherence(shift, myOff, log, grace, now) : null,
        };
      });
      return { at: now, time_zone: tz, grace_minutes: grace, items };
    });
  });

  /** How closely each agent kept to the published schedule over up to 31 days. */
  api.get<P>("/tenants/:tid/workforce/adherence/history", async (req) => {
    const { tid } = req.params;
    const { scope } = await planner(req, tid);
    const q = parse(Range, req.query);
    return ctx.db.tenant(tid, async (c) => {
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const agents = await agentsOf(c, scope);
      return { time_zone: tz, from: q.from, days: q.days, items: await history(c, tid, agents, q.from, q.days, tz) };
    });
  });

  async function history(c: Tx, tid: string, agents: Agent[], fromDay: string, days: number, tz: string) {
    const now = new Date();
    const w = await window(c, fromDay, days, tz);
    const { adherence_grace_minutes: grace } = await settingsOf(c, tid);
    const ids = agents.map((a) => a.id);
    const last = new Date(Math.min(now.getTime(), w.to.getTime() + DAY_MS)); // a shift may end the next day
    const shifts = groupBy((await shiftsIn(c, "wfm_published_shifts", ids, w.from, w.to)).filter((s) => s.starts_at < now), (s) => s.agent_id);
    const off = groupBy(await timeOffIn(c, ids, w.from, last), (t) => t.agent_id);
    const states = await statesIn(c, [...shifts.keys()], w.from, last);
    return agents.flatMap((a) => {
      const list = shifts.get(a.id);
      if (!list) return [];
      const rows = list.map((s) => ({ shift_id: s.id, starts_at: s.starts_at, ends_at: s.ends_at, ...shiftAdherence(s as PlannedShift, off.get(a.id) ?? [], states.get(a.id) ?? [], grace, now) }))
        .filter((s) => s.planned_minutes > 0);
      if (!rows.length) return [];
      const sum = (k: "planned_minutes" | "kept_minutes" | "worked_minutes" | "work_planned_minutes") => rows.reduce((n, r) => n + r[k], 0);
      const planned = sum("planned_minutes"), workPlanned = sum("work_planned_minutes");
      return [{
        agent_id: a.id, name: a.name, extension: a.extension, shifts: rows,
        planned_minutes: planned, kept_minutes: sum("kept_minutes"), worked_minutes: sum("worked_minutes"), work_planned_minutes: workPlanned,
        adherence_pct: planned ? Math.round((1000 * sum("kept_minutes")) / planned) / 10 : null,
        // Time worked against time asked for, whenever it was: above 100 the agent worked through breaks.
        conformance_pct: workPlanned ? Math.round((1000 * sum("worked_minutes")) / workPlanned) / 10 : null,
      }];
    });
  }

  // ------------------------------------------------------------------------------ requests, for planners
  api.get<P>("/tenants/:tid/workforce/requests", async (req) => {
    const { tid } = req.params;
    const { scope } = await planner(req, tid);
    return ctx.db.tenant(tid, async (c) => {
      const agents = await agentsOf(c, scope);
      const ids = agents.map((a) => a.id);
      const recent = "now() - interval '30 days'";
      const time_off = (await c.query<TimeOffRow & { shifts: number }>(
        `SELECT ${TIME_OFF.split(", ").map((x) => `t.${x}`).join(", ")},
                (SELECT count(*)::int FROM wfm_shifts s WHERE s.agent_id = t.agent_id AND s.starts_at < t.ends_at AND s.ends_at > t.starts_at) AS shifts
           FROM wfm_time_off t WHERE t.agent_id = ANY ($1::uuid[]) AND (t.status = 'pending' OR t.ends_at > ${recent})
          ORDER BY (t.status = 'pending') DESC, t.starts_at LIMIT 300`, [ids])).rows;
      const trades = (await c.query<TradeRow>(
        `SELECT ${TRADE} FROM wfm_shift_trades WHERE from_agent = ANY ($1::uuid[]) AND (status IN ('offered', 'accepted') OR closed_at > ${recent})
          ORDER BY (status = 'accepted') DESC, created_at DESC LIMIT 300`, [ids])).rows;
      // A colleague outside a limited supervisor's queues still needs a name.
      const names = (await c.query<{ id: string; name: string }>("SELECT id, display_name AS name FROM acd_agents WHERE id = ANY ($1::uuid[])",
        [[...new Set([...time_off.map((t) => t.agent_id), ...trades.flatMap((t) => [t.from_agent, t.to_agent])].filter(Boolean))]])).rows;
      const mine = new Set(ids);
      return {
        time_off, trades: trades.map((t) => ({ ...t, can_decide: t.status === "accepted" && mine.has(t.to_agent!) })),
        names: Object.fromEntries(names.map((n) => [n.id, n.name])),
        waiting: time_off.filter((t) => t.status === "pending").length + trades.filter((t) => t.status === "accepted" && mine.has(t.to_agent!)).length,
      };
    });
  });

  async function addTimeOff(c: Tx, tid: string, agent: string, raw: unknown, tzAsked: unknown, by: Principal, status: "pending" | "approved") {
    const b = parse(TimeOffBody, raw);
    if (b.to < b.from) throw badRequest("Check the dates", [{ field: "to", message: "The last day is before the first" }]);
    const part = b.start !== undefined || b.end !== undefined;
    if (part && (!b.start || !b.end || b.from !== b.to)) throw badRequest("Check the times", [{ field: "end", message: "Part of a day needs a start and an end on one day" }]);
    if (part && b.end! <= b.start!) throw badRequest("Check the times", [{ field: "end", message: "The end is before the start" }]);
    const tz = await zoneOf(c, tid, tzAsked);
    try {
      return (await c.query<TimeOffRow>(
        `INSERT INTO wfm_time_off (tenant_id, agent_id, kind, starts_at, ends_at, all_day, note, status, requested_by, decided_by, decided_at)
         VALUES ($1, $2, $3, ($4::date + coalesce($6::time, '00:00')) AT TIME ZONE $8,
                 (CASE WHEN $7::time IS NULL THEN ($5::date + 1)::timestamp ELSE $5::date + $7::time END) AT TIME ZONE $8,
                 $7::time IS NULL, $9, $10, $11, CASE WHEN $10 = 'approved' THEN $11::uuid END, CASE WHEN $10 = 'approved' THEN now() END)
         RETURNING ${TIME_OFF}`,
        [tid, agent, b.kind, b.from, b.to, b.start ?? null, b.end ?? null, tz, b.note || null, status, by.id])).rows[0]!;
    } catch (e) {
      if (isOverlap(e)) throw conflict("time_off_overlap", "There is already time off, or a request for it, on these days");
      throw e;
    }
  }

  /** Time off entered by a planner (somebody called in sick): approved at once. */
  api.post<P>("/tenants/:tid/workforce/time-off", async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles, scope } = await planner(req, tid);
    const { agent_id, ...rest } = (req.body ?? {}) as Record<string, unknown>;
    const agent = parse(z.object({ agent_id: z.uuid() }), { agent_id }).agent_id;
    const row = await ctx.db.tenant(tid, async (c) => {
      mustManage(await agentsOf(c, scope), [agent]);
      await notOwn(c, principal, roles, [agent]);
      const r = await addTimeOff(c, tid, agent, rest, req.query.time_zone, principal, "approved");
      await audit(c, tid, principal.id, "workforce.time_off_added", `time_off/${r.id}`, { agent_id: agent, kind: r.kind, starts_at: r.starts_at, ends_at: r.ends_at });
      return r;
    });
    return reply.status(201).send(row);
  });

  /** Approves or declines a request; declining also takes back time off that was approved. */
  api.post<PId>("/tenants/:tid/workforce/time-off/:id/decision", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles, scope } = await planner(req, tid);
    const b = parse(DecisionBody, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const agents = await agentsOf(c, scope);
      const t = (await c.query<TimeOffRow>(`SELECT ${TIME_OFF} FROM wfm_time_off WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!t || !agents.some((a) => a.id === t.agent_id)) throw notFound("Request");
      if (b.approve) await notOwn(c, principal, roles, [t.agent_id]);
      if (t.status !== "pending" && !(t.status === "approved" && !b.approve)) throw conflict("already_decided", "This request was already answered or withdrawn");
      const row = (await c.query<TimeOffRow>(
        `UPDATE wfm_time_off SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1 RETURNING ${TIME_OFF}`,
        [id, b.approve ? "approved" : "declined", principal.id, b.note || null])).rows[0]!;
      await audit(c, tid, principal.id, b.approve ? "workforce.time_off_approved" : "workforce.time_off_declined", `time_off/${id}`, { agent_id: t.agent_id, was: t.status });
      return row;
    });
  });

  api.post<PId>("/tenants/:tid/workforce/trades/:id/decision", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles, scope } = await planner(req, tid);
    const b = parse(DecisionBody, req.body);
    return ctx.db.tenant(tid, async (c) => {
      await lockTrades(c, tid);
      const agents = new Set((await agentsOf(c, scope)).map((a) => a.id));
      const t = (await c.query<TradeRow>(`SELECT ${TRADE} FROM wfm_shift_trades WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!t || !agents.has(t.from_agent) || (t.to_agent && !agents.has(t.to_agent))) throw notFound("Trade");
      if (b.approve && t.status !== "accepted") throw conflict("not_accepted", t.status === "offered" ? "No colleague has accepted this trade yet" : "This trade is already closed");
      if (!["offered", "accepted"].includes(t.status)) throw conflict("already_decided", "This trade is already closed");
      if (b.approve) {
        await notOwn(c, principal, roles, [t.from_agent, t.to_agent]);
        await carryOut(c, t);
      }
      return closeTrade(c, tid, principal, t, b.approve ? "approved" : "declined", b.note || null);
    });
  });

  /** A supervisor who is an agent too does not approve their own requests; an administrator may. */
  async function notOwn(c: Tx, p: Principal, roles: string[], agents: Array<string | null>) {
    if (roles.includes("tenant_admin")) return;
    const own = await agentIdOf(c, p);
    if (own && agents.includes(own)) throw forbidden("Another supervisor or an administrator must approve your own request");
  }

  async function closeTrade(c: Tx, tid: string, by: Principal, t: TradeRow, status: "approved" | "declined" | "cancelled", note: string | null) {
    const row = (await c.query<TradeRow>(
      `UPDATE wfm_shift_trades SET status = $2, closed_by = $3, closed_at = now(), closed_note = $4 WHERE id = $1 RETURNING ${TRADE}`, [t.id, status, by.id, note])).rows[0]!;
    await audit(c, tid, by.id, `workforce.trade_${status}`, `trade/${t.id}`, { kind: t.kind, from_agent: t.from_agent, to_agent: t.to_agent, shift_id: t.shift_id });
    return row;
  }

  // ------------------------------------------------------------------------------ agents: my schedule
  const AGENT_ROLES = ["agent", "supervisor", "tenant_admin"] as const;
  /** The queue agent this person is: linked to their sign-in, or by their extension. */
  async function agentIdOf(c: Tx, p: Principal): Promise<string | null> {
    const r = await c.query<{ id: string }>(
      "SELECT id FROM acd_agents WHERE user_id = $1 OR sip_subscriber_id = $2 ORDER BY (user_id = $1) DESC NULLS LAST LIMIT 1", [p.id, p.sip_subscriber_id]);
    return r.rows[0]?.id ?? null;
  }
  const asAgent = async <T>(req: FastifyRequest, tid: string, fn: (c: Tx, agent: string, principal: Principal) => Promise<T>) => {
    checkId(req);
    const { principal } = await requireTenant(req, ctx.db, tid, [...AGENT_ROLES]);
    return ctx.db.tenant(tid, async (c) => {
      const agent = await agentIdOf(c, principal);
      if (!agent) throw conflict("not_an_agent", "You do not answer any queue, so you have no shifts");
      return fn(c, agent, principal);
    });
  };
  /** Colleagues: agents who answer at least one of the same queues. */
  const colleagues = async (c: Tx, agent: string) => (await c.query<{ id: string; name: string }>(
    `SELECT a.id, a.display_name AS name FROM acd_agents a
      WHERE a.enabled AND a.id <> $1 AND EXISTS (SELECT 1 FROM acd_queue_members m JOIN acd_queue_members o ON o.queue_id = m.queue_id AND o.agent_id = $1 WHERE m.agent_id = a.id)
      ORDER BY a.display_name, a.id`, [agent])).rows;

  api.get<P>("/tenants/:tid/workforce/me", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...AGENT_ROLES]);
    const q = parse(Range, req.query);
    return ctx.db.tenant(tid, async (c) => {
      const tz = await zoneOf(c, tid, req.query.time_zone);
      const week_start = (await c.query<{ week_start: number }>("SELECT week_start FROM rpt_settings WHERE tenant_id = $1", [tid])).rows[0]?.week_start ?? 1;
      const base = { time_zone: tz, week_start, from: q.from, days: q.days };
      const id = await agentIdOf(c, principal);
      if (!id) return { ...base, agent: null, shifts: [], time_off: [], trades: [], names: {}, trades_need_approval: true, adherence: null };
      const w = await window(c, q.from, q.days, tz);
      const me = (await c.query<{ id: string; name: string; extension: string | null }>(
        "SELECT a.id, a.display_name AS name, s.username AS extension FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id WHERE a.id = $1", [id])).rows[0]!;
      const others = (await colleagues(c, id)).map((x) => x.id);
      const trades = (await c.query<TradeRow>(
        `SELECT ${TRADE} FROM wfm_shift_trades
          WHERE (from_agent = $1 OR to_agent = $1) AND (status IN ('offered', 'accepted') OR closed_at > now() - interval '14 days')
             OR (to_agent IS NULL AND status = 'offered' AND from_agent = ANY ($2::uuid[]) AND shift_starts_at > now())
          ORDER BY created_at DESC LIMIT 200`, [id, others])).rows;
      const names = (await c.query<{ id: string; name: string }>("SELECT id, display_name AS name FROM acd_agents WHERE id = ANY ($1::uuid[])",
        [[...new Set(trades.flatMap((t) => [t.from_agent, t.to_agent]).filter(Boolean))]])).rows;
      const time_off = (await c.query<TimeOffRow>(
        `SELECT ${TIME_OFF} FROM wfm_time_off WHERE agent_id = $1 AND (ends_at > now() - interval '14 days' OR (starts_at < $3 AND ends_at > $2)) ORDER BY starts_at LIMIT 200`, [id, w.from, w.to])).rows;
      const own = (await history(c, tid, [{ ...me, enabled: true, queue_ids: [] }], q.from, q.days, tz))[0];
      return {
        ...base, agent: me, shifts: await shiftsIn(c, "wfm_published_shifts", [id], w.from, w.to), time_off, trades,
        names: Object.fromEntries(names.map((n) => [n.id, n.name])),
        trades_need_approval: (await settingsOf(c, tid)).trades_need_approval,
        adherence: own ? { adherence_pct: own.adherence_pct, planned_minutes: own.planned_minutes, kept_minutes: own.kept_minutes, shifts: own.shifts } : null,
      };
    });
  });

  api.post<P>("/tenants/:tid/workforce/me/time-off", async (req, reply) => {
    const { tid } = req.params;
    const row = await asAgent(req, tid, async (c, agent, principal) => {
      const r = await addTimeOff(c, tid, agent, req.body, req.query.time_zone, principal, "pending");
      if (r.ends_at <= new Date()) throw badRequest("Check the dates", [{ field: "from", message: "These days are over" }]);
      return r;
    });
    return reply.status(201).send(row);
  });
  /** Withdraws a request, or gives back approved time off that has not begun. */
  api.post<PId>("/tenants/:tid/workforce/me/time-off/:id/cancel", async (req) => asAgent(req, req.params.tid, async (c, agent, principal) => {
    const r = await c.query<TimeOffRow>(
      `UPDATE wfm_time_off SET status = 'cancelled', decided_by = $3, decided_at = now()
        WHERE id = $1 AND agent_id = $2 AND (status = 'pending' OR (status = 'approved' AND starts_at > now())) RETURNING ${TIME_OFF}`, [req.params.id, agent, principal.id]);
    if (!r.rows[0]) throw conflict("not_open", "This request was already answered, or the time off has begun");
    return r.rows[0];
  }));

  const ownShift = async (c: Tx, agent: string, id: string) => {
    const s = (await c.query<ShiftRow>(`SELECT ${SHIFT} FROM wfm_published_shifts WHERE id = $1 AND agent_id = $2`, [id, agent])).rows[0];
    if (!s) throw notFound("Shift");
    if (s.starts_at <= new Date()) throw conflict("shift_started", "The shift has already started");
    return s;
  };

  /** Who could take one of my shifts, and which of their shifts I could take in exchange. */
  api.get<P>("/tenants/:tid/workforce/me/trade-options", async (req) => asAgent(req, req.params.tid, async (c, agent) => {
    const { shift_id } = parse(z.object({ shift_id: z.uuid() }), req.query);
    const s = await ownShift(c, agent, shift_id);
    const list = await colleagues(c, agent);
    const ids = [agent, ...list.map((x) => x.id)];
    const from = new Date(Math.max(Date.now(), s.starts_at.getTime() - 14 * DAY_MS)), to = new Date(s.starts_at.getTime() + 14 * DAY_MS);
    // Shifts that began up to 16 hours before may still be going on.
    const shifts = groupBy(await shiftsIn(c, "wfm_published_shifts", ids, new Date(from.getTime() - DAY_MS), to), (x) => x.agent_id);
    const off = groupBy(await timeOffIn(c, ids, from, new Date(to.getTime() + DAY_MS)), (x) => x.agent_id);
    const free = (id: string, x: ShiftRow, without: string) =>
      !(shifts.get(id) ?? []).some((o) => o.id !== without && covers(o, x)) && !(off.get(id) ?? []).some((o) => covers(o, x));
    return {
      colleagues: list.map((x) => ({
        ...x, free: free(x.id, s, ""),
        shifts: (shifts.get(x.id) ?? []).filter((o) => o.starts_at > from && free(agent, o, s.id) && free(x.id, s, o.id)).map((o) => ({ id: o.id, starts_at: o.starts_at, ends_at: o.ends_at })),
      })),
    };
  }));

  api.post<P>("/tenants/:tid/workforce/me/trades", async (req, reply) => {
    const { tid } = req.params;
    const b = parse(TradeBody, req.body);
    const row = await asAgent(req, tid, async (c, agent, principal) => {
      await lockTrades(c, tid);
      const s = await ownShift(c, agent, b.shift_id);
      if (b.return_shift_id && !b.to_agent_id) throw badRequest("Pick a colleague", [{ field: "to_agent_id", message: "An exchange needs a colleague" }]);
      let back: ShiftRow | null = null;
      if (b.to_agent_id) {
        if (!(await colleagues(c, agent)).some((x) => x.id === b.to_agent_id)) throw notFound("Colleague");
        if (b.return_shift_id) back = await ownShift(c, b.to_agent_id, b.return_shift_id);
        const why = await busyReason(c, b.to_agent_id, s, back?.id ?? null);
        if (why) throw conflict("agent_busy", `Your colleague ${why}`);
        const mine = back && (await busyReason(c, agent, back, s.id));
        if (mine) throw conflict("agent_busy", mine.includes("time off") ? "You have time off at that time" : "You have another shift at that time");
      }
      const used = [s.id, ...(back ? [back.id] : [])];
      if ((await c.query("SELECT 1 FROM wfm_shift_trades WHERE status IN ('offered', 'accepted') AND (shift_id = ANY ($1::uuid[]) OR return_shift_id = ANY ($1::uuid[]))", [used])).rowCount) {
        throw conflict("trade_open", "One of these shifts is already offered in a trade");
      }
      const r = (await c.query<TradeRow>(
        `INSERT INTO wfm_shift_trades (tenant_id, kind, from_agent, to_agent, shift_id, shift_starts_at, shift_ends_at, return_shift_id, return_starts_at, return_ends_at, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${TRADE}`,
        [tid, back ? "swap" : "give", agent, b.to_agent_id ?? null, s.id, s.starts_at, s.ends_at, back?.id ?? null, back?.starts_at ?? null, back?.ends_at ?? null, b.note || null])).rows[0]!;
      await audit(c, tid, principal.id, "workforce.trade_offered", `trade/${r.id}`, { kind: r.kind, from_agent: agent, to_agent: r.to_agent, shift_id: s.id });
      return r;
    });
    return reply.status(201).send(row);
  });

  /** A colleague says yes. Without the approval rule the shifts change hands at once. */
  api.post<PId>("/tenants/:tid/workforce/me/trades/:id/accept", async (req) => {
    const { tid, id } = req.params;
    return asAgent(req, tid, async (c, agent, principal) => {
      await lockTrades(c, tid);
      const t = (await c.query<TradeRow>(`SELECT ${TRADE} FROM wfm_shift_trades WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      const forMe = t && (t.to_agent === agent || (t.to_agent === null && t.from_agent !== agent && (await colleagues(c, agent)).some((x) => x.id === t.from_agent)));
      if (!t || !forMe) throw notFound("Trade");
      if (t.status !== "offered") throw conflict("not_open", "This trade is no longer open");
      if (t.shift_starts_at <= new Date()) throw conflict("shift_started", "The shift has already started");
      const why = await busyReason(c, agent, { starts_at: t.shift_starts_at, ends_at: t.shift_ends_at }, t.return_shift_id);
      if (why) throw conflict("agent_busy", why.includes("time off") ? "You have time off at that time" : "You have another shift at that time");
      const accepted = (await c.query<TradeRow>(`UPDATE wfm_shift_trades SET status = 'accepted', to_agent = $2, accepted_at = now() WHERE id = $1 RETURNING ${TRADE}`, [id, agent])).rows[0]!;
      await audit(c, tid, principal.id, "workforce.trade_accepted", `trade/${id}`, { from_agent: t.from_agent, to_agent: agent });
      if ((await settingsOf(c, tid)).trades_need_approval) return accepted;
      await carryOut(c, accepted);
      return closeTrade(c, tid, principal, accepted, "approved", null);
    });
  });

  /** The colleague says no, or whoever offered it takes it back. */
  api.post<PId>("/tenants/:tid/workforce/me/trades/:id/close", async (req) => {
    const { tid, id } = req.params;
    return asAgent(req, tid, async (c, agent, principal) => {
      const t = (await c.query<TradeRow>(`SELECT ${TRADE} FROM wfm_shift_trades WHERE id = $1 AND (from_agent = $2 OR to_agent = $2) FOR UPDATE`, [id, agent])).rows[0];
      if (!t) throw notFound("Trade");
      if (!["offered", "accepted"].includes(t.status)) throw conflict("not_open", "This trade is no longer open");
      return closeTrade(c, tid, principal, t, t.from_agent === agent ? "cancelled" : "declined", null);
    });
  });
}
