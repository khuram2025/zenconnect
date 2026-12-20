import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, requireUser, type Principal } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { evaluate, type ScheduleDoc, type ScheduleState } from "../lib/schedule.js";

/**
 * Departments, ring groups and paging groups (migrations 033/034, docs/departments.md).
 * Company admins manage everything; a department's own managers (and anyone the department's
 * rights allow) manage that department, its members and its groups. Every change is announced as
 * zc.<tid>.pbx.group.updated so the phone system re-renders the dial plan.
 */

type P = { Params: { tid: string; id: string; uid: string } };

export const DEPT_ROLES = ["member", "receptionist", "supervisor", "manager"] as const;
export type DeptRole = (typeof DEPT_ROLES)[number];
export const RIGHTS = [
  "view_members", "view_presence", "view_call_history", "listen_recordings", "view_reports",
  "monitor_calls", "manage_members", "manage_groups", "edit_settings",
] as const;
export type Right = (typeof RIGHTS)[number];
export const DEFAULT_RIGHTS: Record<DeptRole, Right[]> = {
  manager: [...RIGHTS],
  supervisor: ["view_members", "view_presence", "view_call_history", "listen_recordings", "view_reports", "monitor_calls", "manage_groups"],
  receptionist: ["view_members", "view_presence", "view_call_history"],
  member: ["view_members", "view_presence"],
};
export function effectiveRights(stored: Record<string, unknown> | null | undefined): Record<DeptRole, Right[]> {
  const out = {} as Record<DeptRole, Right[]>;
  for (const r of DEPT_ROLES) {
    const s = stored?.[r];
    out[r] = Array.isArray(s) ? RIGHTS.filter((x) => s.includes(x)) : [...DEFAULT_RIGHTS[r]];
  }
  return out;
}

/** Numbers the dial plan already uses for something else (render.py): conference 30xx, park 70xx, echo, hold. */
const RESERVED = [/^30[0-9]{2}$/, /^70[0-9]{2}$/, /^9196$/, /^9300$/];

export const DEST_TYPES = ["voicemail", "extension", "ring_group", "queue", "external", "operator", "hangup"] as const;
const DestSchema = z.object({ type: z.enum(DEST_TYPES), value: z.string().trim().max(32).optional() });
type Dest = z.infer<typeof DestSchema>;

const HoursMode = z.enum(["always", "schedule", "parent"]);
const Color = z.string().regex(/^#[0-9a-f]{6}$/, "A colour like #2563eb");
const Ext = z.string().regex(/^[0-9]{3,6}$/, "An extension number");
const RightsSchema = z.object(Object.fromEntries(DEPT_ROLES.map((r) => [r, z.array(z.enum(RIGHTS)).max(RIGHTS.length).optional()])) as Record<DeptRole, z.ZodOptional<z.ZodArray<z.ZodEnum<{ [K in Right]: K }>>>>);

const DeptBase = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).nullable(),
  parent_id: z.uuid().nullable(),
  color: Color.nullable(),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "A language tag like en or ar").nullable(),
  hours_mode: HoursMode,
  schedule_id: z.uuid().nullable(),
  operator_extension: Ext.nullable(),
  closed_dest: DestSchema.nullable(),
  holiday_dest: DestSchema.nullable(),
  pickup_enabled: z.boolean(),
  publish_presence: z.boolean(),
  record_calls: z.boolean(),
  caller_id_e164: z.string().regex(/^\+[1-9][0-9]{6,14}$/, "E.164, e.g. +966112345678").nullable(),
  rights: RightsSchema,
};
const NewDept = z.object({
  ...Object.fromEntries(Object.entries(DeptBase).map(([k, v]) => [k, k === "name" ? v : (v as z.ZodType).optional()])) as {
    [K in keyof typeof DeptBase]: K extends "name" ? (typeof DeptBase)[K] : z.ZodOptional<(typeof DeptBase)[K]>
  },
  members: z.array(z.object({ user_id: z.uuid(), role: z.enum(DEPT_ROLES).default("member") })).max(500).optional(),
});
const EditDept = z.object(Object.fromEntries(Object.entries(DeptBase).map(([k, v]) => [k, (v as z.ZodType).optional()])) as {
  [K in keyof typeof DeptBase]: z.ZodOptional<(typeof DeptBase)[K]>
});
const AddMembers = z.object({ user_ids: z.array(z.uuid()).min(1).max(500), role: z.enum(DEPT_ROLES).default("member") });
const EditMember = z.object({ role: z.enum(DEPT_ROLES) });

const Member = z.union([
  z.object({ extension_id: z.string().regex(/^\d+$/) }),
  z.object({ external_number: z.string().trim().regex(/^\+?[0-9]{3,15}$/, "A phone number, e.g. +966501234567") }),
]);
const RgBase = {
  name: z.string().trim().min(1).max(80),
  number: Ext,
  department_id: z.uuid().nullable(),
  strategy: z.enum(["ring_all", "hunt", "round_robin"]),
  ring_seconds: z.number().int().min(1).max(300),
  rounds: z.number().int().min(1).max(3),
  caller_id_prefix: z.string().max(20).nullable(),
  ringback: z.enum(["ring", "music"]),
  hours_mode: z.enum(["always", "department", "schedule"]),
  schedule_id: z.uuid().nullable(),
  no_answer_dest: DestSchema.nullable(),
  closed_dest: DestSchema.nullable(),
  holiday_dest: DestSchema.nullable(),
  enabled: z.boolean(),
  members: z.array(Member).max(50),
};
const opt = <T extends Record<string, z.ZodType>>(o: T, keep: string[] = []) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, keep.includes(k) ? v : v.optional()])) as { [K in keyof T]: z.ZodOptional<T[K]> };
const NewRg = z.object({ ...opt(RgBase, ["name", "number"]) }) as unknown as z.ZodObject<any>;
const EditRg = z.object(opt(RgBase));
const PgBase = {
  name: z.string().trim().min(1).max(80),
  number: Ext,
  department_id: z.uuid().nullable(),
  mode: z.enum(["page", "intercom"]),
  allowed_callers: z.enum(["anyone", "department", "members"]),
  max_seconds: z.number().int().min(10).max(900),
  enabled: z.boolean(),
  members: z.array(z.string().regex(/^\d+$/)).max(100),
};
const NewPg = z.object({ ...opt(PgBase, ["name", "number"]) }) as unknown as z.ZodObject<any>;
const EditPg = z.object(opt(PgBase));

// ----------------------------------------------------------------------------- access
interface Access { admin: boolean; role: DeptRole | null; rights: Set<Right> }

async function deptAccess(c: Tx, p: Principal, roles: string[], deptId: string | null): Promise<Access> {
  const admin = roles.includes("tenant_admin");
  if (admin) return { admin, role: null, rights: new Set(RIGHTS) };
  if (!deptId) return { admin, role: null, rights: new Set() };
  const r = await c.query(
    `SELECT m.role, d.rights FROM department_members m JOIN departments d ON d.id = m.department_id
      WHERE m.department_id = $1 AND m.user_id = $2`, [deptId, p.id]);
  const row = r.rows[0];
  if (!row) return { admin, role: null, rights: new Set() };
  return { admin, role: row.role, rights: new Set(effectiveRights(row.rights)[row.role as DeptRole]) };
}
function need(a: Access, right: Right) {
  if (!a.admin && !a.rights.has(right)) throw forbidden(`Needs the department right "${right.replace(/_/g, " ")}"`);
}
/** Any signed-in user of the tenant may call these; what they see is checked per department. */
async function tenantUser(req: FastifyRequest, ctx: Ctx, tid: string) {
  requireUser(req);
  return requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "agent", "developer"]);
}

// ----------------------------------------------------------------------------- numbers and destinations
export async function numberProblem(c: Tx, number: string, own: { ring?: string; paging?: string } = {}): Promise<string | null> {
  if (RESERVED.some((re) => re.test(number))) return `${number} is reserved by the phone system (30xx conference, 70xx park, 9196, 9300)`;
  if (/^80[0-9]{2}$/.test(number)) {
    const used = await c.query("SELECT 1 FROM acd_queues WHERE number=$1 UNION ALL SELECT 1 FROM ivr_numbers WHERE number=$1", [number]);
    if (used.rowCount) return `A queue or IVR already uses ${number}`;
  }
  const s = await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [number]);
  if (s.rowCount) return `Extension ${number} already uses this number`;
  const rg = await c.query("SELECT name FROM ring_groups WHERE number = $1 AND id IS DISTINCT FROM $2", [number, own.ring ?? null]);
  if (rg.rowCount) return `Ring group “${rg.rows[0].name}” already uses ${number}`;
  const pg = await c.query("SELECT name FROM paging_groups WHERE number = $1 AND id IS DISTINCT FROM $2", [number, own.paging ?? null]);
  if (pg.rowCount) return `Paging group “${pg.rows[0].name}” already uses ${number}`;
  return null;
}

async function checkDest(c: Tx, d: Dest | null | undefined, field: string, operator: string | null | undefined, errors: Array<{ field: string; message: string }>) {
  if (!d) return;
  const v = d.value ?? "";
  const bad = (m: string) => errors.push({ field: `${field}.value`, message: m });
  switch (d.type) {
    case "voicemail":
    case "extension": {
      if (!/^[0-9]{3,6}$/.test(v)) return bad("An extension number");
      const r = await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [v]);
      if (!r.rowCount) bad(`Extension ${v} does not exist`);
      return;
    }
    case "ring_group": {
      const r = await c.query("SELECT 1 FROM ring_groups WHERE number = $1", [v]);
      if (!r.rowCount) bad(`No ring group ${v}`);
      return;
    }
    case "queue": {
      if (!/^80[0-9]{2}$/.test(v)) return bad("A queue number (80xx)");
      const r = await c.query("SELECT 1 FROM acd_queues WHERE number = $1", [v]);
      if (!r.rowCount) bad(`No queue ${v}`);
      return;
    }
    case "external":
      if (!/^\+?[0-9]{3,15}$/.test(v)) bad("A phone number, e.g. +966501234567");
      return;
    case "operator":
      if (v) bad("Not used for this destination");
      else if (!operator) errors.push({ field, message: "Set the department's receptionist first" });
      return;
    case "hangup":
      if (v) bad("Not used for this destination");
  }
}
/** Dest as a jsonb parameter; null stays SQL NULL. */
const jd = (d: Dest | null | undefined) => (d ? JSON.stringify(cleanDest(d)) : null);
const cleanDest = (d: Dest | null | undefined) => (d ? (d.type === "operator" || d.type === "hangup" ? { type: d.type } : { type: d.type, value: d.value }) : null);

// ----------------------------------------------------------------------------- office hours
/** Schedule a department follows, walking up "parent" (null = always open). */
export async function deptSchedule(c: Tx, deptId: string | null): Promise<{ doc: ScheduleDoc & { name?: string }; from: string } | null> {
  let id = deptId;
  for (let i = 0; id && i < 10; i++) {
    const r = await c.query("SELECT d.name, d.hours_mode, d.schedule_id, d.parent_id FROM departments d WHERE d.id = $1", [id]);
    const d = r.rows[0];
    if (!d) return null;
    if (d.hours_mode === "always") return null;
    if (d.hours_mode === "schedule") {
      const s = await c.query("SELECT name, timezone, weekly, holidays, override FROM ivr_schedules WHERE id = $1", [d.schedule_id]);
      return s.rows[0] ? { doc: s.rows[0], from: d.name } : null;
    }
    id = d.parent_id;
  }
  return null;
}
async function hoursState(c: Tx, mode: string, scheduleId: string | null, deptId: string | null, at: Date) {
  let s: { doc: ScheduleDoc & { name?: string }; from: string } | null = null;
  if (mode === "schedule" && scheduleId) {
    const r = await c.query("SELECT name, timezone, weekly, holidays, override FROM ivr_schedules WHERE id = $1", [scheduleId]);
    s = r.rows[0] ? { doc: r.rows[0], from: "own" } : null;
  } else if (mode === "department" || mode === "parent") {
    s = await deptSchedule(c, deptId);
  }
  if (!s) return { state: "open" as ScheduleState, schedule: null };
  return { state: evaluate(s.doc, at), schedule: s.doc.name ?? null };
}

/** The department's parent chain must not loop back to itself. */
async function checkParent(c: Tx, id: string | null, parent: string | null) {
  let cur = parent;
  for (let i = 0; cur && i < 12; i++) {
    if (cur === id) throw badRequest("A department cannot sit under itself", [{ field: "parent_id", message: "Would make a loop" }]);
    const r = await c.query("SELECT parent_id FROM departments WHERE id = $1", [cur]);
    if (!r.rowCount) throw badRequest("Parent department not found", [{ field: "parent_id", message: "Not found" }]);
    cur = r.rows[0].parent_id;
  }
}

// ----------------------------------------------------------------------------- loading
const DEPT_COLS = `d.id, d.name, d.description, d.parent_id, d.color, d.language, d.hours_mode, d.schedule_id, d.operator_extension,
  d.closed_dest, d.holiday_dest, d.pickup_enabled, d.publish_presence, d.record_calls, d.caller_id_e164, d.rights, d.version,
  d.created_at, d.updated_at`;

async function loadDept(c: Tx, id: string) {
  const r = await c.query(`SELECT ${DEPT_COLS}, p.name AS parent_name, s.name AS schedule_name
                             FROM departments d LEFT JOIN departments p ON p.id = d.parent_id
                             LEFT JOIN ivr_schedules s ON s.id = d.schedule_id WHERE d.id = $1`, [id]);
  const d = r.rows[0];
  if (!d) throw notFound("Department");
  const m = await c.query(
    `SELECT m.user_id, m.role, m.added_at, u.display_name, u.email, u.disabled, s.id::text AS extension_id, s.username AS extension,
            cp.status AS presence
       FROM department_members m JOIN web_users u ON u.id = m.user_id
       LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
       LEFT JOIN collab_profiles cp ON cp.user_id = m.user_id
      WHERE m.department_id = $1
      ORDER BY array_position(ARRAY['manager','supervisor','receptionist','member'], m.role), u.display_name`, [id]);
  const rg = await c.query("SELECT id, name, number, strategy, enabled FROM ring_groups WHERE department_id = $1 ORDER BY number", [id]);
  const pg = await c.query("SELECT id, name, number, mode, enabled FROM paging_groups WHERE department_id = $1 ORDER BY number", [id]);
  const subs = await c.query("SELECT id, name FROM departments WHERE parent_id = $1 ORDER BY name", [id]);
  const hours = await hoursState(c, d.hours_mode, d.schedule_id, id, new Date());
  return {
    ...d, rights: effectiveRights(d.rights), members: m.rows, ring_groups: rg.rows, paging_groups: pg.rows,
    sub_departments: subs.rows, hours_now: hours.state, hours_schedule: hours.schedule,
  };
}

async function loadRg(c: Tx, id: string) {
  const r = await c.query(`SELECT g.*, d.name AS department_name, s.name AS schedule_name FROM ring_groups g
                             LEFT JOIN departments d ON d.id = g.department_id LEFT JOIN ivr_schedules s ON s.id = g.schedule_id
                            WHERE g.id = $1`, [id]);
  const g = r.rows[0];
  if (!g) throw notFound("Ring group");
  const m = await c.query(
    `SELECT m.position, m.subscriber_id::text AS extension_id, s.username AS extension, s.display_name, m.external_number
       FROM ring_group_members m LEFT JOIN sip_subscribers s ON s.id = m.subscriber_id
      WHERE m.ring_group_id = $1 ORDER BY m.position`, [id]);
  const { tenant_id: _t, ...rest } = g;
  void _t;
  return { ...rest, members: m.rows };
}

async function loadPg(c: Tx, id: string) {
  const r = await c.query(`SELECT g.*, d.name AS department_name FROM paging_groups g
                             LEFT JOIN departments d ON d.id = g.department_id WHERE g.id = $1`, [id]);
  const g = r.rows[0];
  if (!g) throw notFound("Paging group");
  const m = await c.query(
    `SELECT m.subscriber_id::text AS extension_id, s.username AS extension, s.display_name
       FROM paging_group_members m JOIN sip_subscribers s ON s.id = m.subscriber_id
      WHERE m.paging_group_id = $1 ORDER BY s.username`, [id]);
  const { tenant_id: _t, ...rest } = g;
  void _t;
  return { ...rest, members: m.rows };
}

/** Where a ring-group call goes at `at`: open -> ring the members, else the closed/holiday rule. */
export async function rgRoute(c: Tx, g: Record<string, any>, at: Date) {
  const h = await hoursState(c, g.hours_mode, g.schedule_id, g.department_id, at);
  if (!g.enabled) return { hours: h.state, schedule: h.schedule, action: "disabled", destination: { type: "hangup" } };
  if (h.state === "open") return { hours: h.state, schedule: h.schedule, action: "ring", destination: g.no_answer_dest ?? { type: "hangup" } };
  let dept: Record<string, any> | undefined;
  if (g.department_id) dept = (await c.query("SELECT closed_dest, holiday_dest, operator_extension FROM departments WHERE id = $1", [g.department_id])).rows[0];
  const own = h.state === "holiday" ? g.holiday_dest ?? g.closed_dest : g.closed_dest;
  const fromDept = h.state === "holiday" ? dept?.holiday_dest ?? dept?.closed_dest : dept?.closed_dest;
  const fallback = dept?.operator_extension ? { type: "voicemail", value: dept.operator_extension } : { type: "hangup" };
  return { hours: h.state, schedule: h.schedule, action: h.state, destination: own ?? fromDept ?? fallback };
}

// ----------------------------------------------------------------------------- routes
export async function departmentRoutes(api: FastifyInstance, ctx: Ctx) {
  const publish = async (tid: string, kind: string, action: string, data: Record<string, unknown>, actor: string) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "group.updated", subject: `${kind}/${data.id}`,
      data: { kind, action, ...data, actor_user_id: actor } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };

  // ------------------------------------------------------------------ departments
  api.get<P>("/tenants/:tid/departments", async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    const all = roles.includes("tenant_admin") || roles.includes("supervisor");
    const r = await ctx.db.tenant(tid, async (c) => {
      const rows = await c.query(
        `SELECT ${DEPT_COLS}, p.name AS parent_name, s.name AS schedule_name,
                (SELECT count(*) FROM department_members m WHERE m.department_id = d.id)::int AS member_count,
                (SELECT count(*) FROM ring_groups g WHERE g.department_id = d.id)::int AS ring_group_count,
                (SELECT count(*) FROM paging_groups g WHERE g.department_id = d.id)::int AS paging_group_count,
                (SELECT m.role FROM department_members m WHERE m.department_id = d.id AND m.user_id = $1) AS my_role,
                (SELECT array_agg(u.display_name ORDER BY u.display_name) FROM department_members m JOIN web_users u ON u.id = m.user_id
                  WHERE m.department_id = d.id AND m.role = 'manager') AS managers
           FROM departments d LEFT JOIN departments p ON p.id = d.parent_id LEFT JOIN ivr_schedules s ON s.id = d.schedule_id
          ORDER BY d.name`, [principal.id]);
      const now = new Date();
      const out = [];
      for (const d of rows.rows) {
        if (!all && !d.my_role) continue;
        const h = await hoursState(c, d.hours_mode, d.schedule_id, d.id, now);
        out.push({ ...d, rights: effectiveRights(d.rights), hours_now: h.state, hours_schedule: h.schedule, managers: d.managers ?? [] });
      }
      return out;
    });
    return { items: r, next_cursor: null };
  });

  /** The signed-in user's departments, their role and rights there, and colleagues they may see. */
  api.get<P>("/tenants/:tid/departments/mine", async (req) => {
    const { tid } = req.params;
    const { principal } = await tenantUser(req, ctx, tid);
    const items = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT d.id, d.name, d.color, d.rights, d.pickup_enabled, d.operator_extension, m.role
           FROM department_members m JOIN departments d ON d.id = m.department_id WHERE m.user_id = $1 ORDER BY d.name`, [principal.id]);
      const out = [];
      for (const d of r.rows) {
        const rights = effectiveRights(d.rights)[d.role as DeptRole];
        let colleagues: unknown[] = [];
        if (rights.includes("view_members")) {
          colleagues = (await c.query(
            `SELECT m.user_id, u.display_name, m.role, s.username AS extension
               ${rights.includes("view_presence") ? ", cp.status AS presence" : ""}
               FROM department_members m JOIN web_users u ON u.id = m.user_id
               LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
               LEFT JOIN collab_profiles cp ON cp.user_id = m.user_id
              WHERE m.department_id = $1 AND m.user_id <> $2 ORDER BY u.display_name`, [d.id, principal.id])).rows;
        }
        const h = await hoursState(c, "department", null, d.id, new Date());
        out.push({ id: d.id, name: d.name, color: d.color, role: d.role, rights, pickup_code: d.pickup_enabled ? "*8" : null,
          operator_extension: d.operator_extension, hours_now: h.state, colleagues });
      }
      return out;
    });
    return { items };
  });

  api.get<P>("/tenants/:tid/departments/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Department");
    return ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, id);
      if (!a.admin && !roles.includes("supervisor") && !a.role) throw notFound("Department");
      const d = await loadDept(c, id);
      if (!a.admin && !roles.includes("supervisor") && !a.rights.has("view_members")) d.members = [];
      return { ...d, my_role: a.role, my_rights: [...a.rights] };
    });
  });

  api.post<P>("/tenants/:tid/departments", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(NewDept, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      await validateDept(c, null, b as Record<string, any>);
      const r = await c.query(
        `INSERT INTO departments (tenant_id, name, description, parent_id, color, language, hours_mode, schedule_id, operator_extension,
                                  closed_dest, holiday_dest, pickup_enabled, publish_presence, record_calls, caller_id_e164, rights, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
        [tid, b.name, b.description ?? null, b.parent_id ?? null, b.color ?? null, b.language ?? null, b.hours_mode ?? "always",
         b.hours_mode === "schedule" ? b.schedule_id : null, b.operator_extension ?? null,
         jd(b.closed_dest), jd(b.holiday_dest),
         b.pickup_enabled ?? true, b.publish_presence ?? true, b.record_calls ?? false, b.caller_id_e164 ?? null,
         JSON.stringify(b.rights ?? {}), principal.id]);
      const id = r.rows[0].id;
      for (const m of b.members ?? []) await addMember(c, tid, id, m.user_id, m.role);
      await audit(c, tid, principal.id, "pbx.department_created", `department/${id}`, { name: b.name, members: b.members?.length ?? 0 });
      return loadDept(c, id);
    });
    await publish(tid, "department", "created", { id: row.id, name: row.name }, principal.id);
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/departments/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Department");
    const b = parse(EditDept, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, id);
      if (!a.admin && !a.role) throw notFound("Department");
      need(a, "edit_settings");
      // Structure and rights stay with company admins.
      if (!a.admin && (b.name !== undefined || b.parent_id !== undefined || b.rights !== undefined)) {
        throw forbidden("Only a company admin can rename, move or change the rights of a department");
      }
      const cur = (await c.query(`SELECT ${DEPT_COLS} FROM departments d WHERE d.id = $1`, [id])).rows[0];
      if (!cur) throw notFound("Department");
      const next: Record<string, any> = { ...cur, ...b };
      if (next.hours_mode !== "schedule") next.schedule_id = null;
      await validateDept(c, id, next);
      await c.query(
        `UPDATE departments SET name = $2, description = $3, parent_id = $4, color = $5, language = $6, hours_mode = $7, schedule_id = $8,
                operator_extension = $9, closed_dest = $10, holiday_dest = $11, pickup_enabled = $12, publish_presence = $13,
                record_calls = $14, caller_id_e164 = $15, rights = $16, version = version + 1, updated_at = now() WHERE id = $1`,
        [id, next.name, next.description, next.parent_id, next.color, next.language, next.hours_mode, next.schedule_id,
         next.operator_extension, jd(next.closed_dest), jd(next.holiday_dest),
         next.pickup_enabled, next.publish_presence, next.record_calls, next.caller_id_e164, JSON.stringify(next.rights ?? {})]);
      await audit(c, tid, principal.id, "pbx.department_updated", `department/${id}`, b);
      return loadDept(c, id);
    });
    await publish(tid, "department", "updated", { id, name: row.name, version: row.version }, principal.id);
    return row;
  });

  api.delete<P>("/tenants/:tid/departments/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Department");
    const name = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM departments WHERE id = $1 RETURNING name", [id]);
      if (!r.rows[0]) throw notFound("Department");
      await audit(c, tid, principal.id, "pbx.department_deleted", `department/${id}`, { name: r.rows[0].name });
      return r.rows[0].name as string;
    });
    await publish(tid, "department", "deleted", { id, name }, principal.id);
    return reply.status(204).send();
  });

  // ------------------------------------------------------------------ members
  api.post<P>("/tenants/:tid/departments/:id/members", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Department");
    const b = parse(AddMembers, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, id);
      if (!a.admin && !a.role) throw notFound("Department");
      need(a, "manage_members");
      if (!a.admin && b.role === "manager") throw forbidden("Only a company admin can make someone a manager");
      if (!(await c.query("SELECT 1 FROM departments WHERE id = $1", [id])).rowCount) throw notFound("Department");
      for (const u of b.user_ids) await addMember(c, tid, id, u, b.role);
      await audit(c, tid, principal.id, "pbx.department_members_added", `department/${id}`, { user_ids: b.user_ids, role: b.role });
      return loadDept(c, id);
    });
    await publish(tid, "department", "members_changed", { id, name: row.name }, principal.id);
    return row;
  });

  api.patch<P>("/tenants/:tid/departments/:id/members/:uid", async (req) => {
    const { tid, id, uid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id) || !isUuid(uid)) throw notFound("Member");
    const b = parse(EditMember, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, id);
      if (!a.admin && !a.role) throw notFound("Department");
      need(a, "manage_members");
      const cur = await c.query("SELECT role FROM department_members WHERE department_id = $1 AND user_id = $2", [id, uid]);
      if (!cur.rows[0]) throw notFound("Member");
      if (!a.admin && (b.role === "manager" || cur.rows[0].role === "manager")) throw forbidden("Only a company admin can change a manager");
      await c.query("UPDATE department_members SET role = $3 WHERE department_id = $1 AND user_id = $2", [id, uid, b.role]);
      await audit(c, tid, principal.id, "pbx.department_member_role", `department/${id}`, { user_id: uid, role: b.role });
      return loadDept(c, id);
    });
    await publish(tid, "department", "members_changed", { id, name: row.name }, principal.id);
    return row;
  });

  api.delete<P>("/tenants/:tid/departments/:id/members/:uid", async (req) => {
    const { tid, id, uid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id) || !isUuid(uid)) throw notFound("Member");
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, id);
      if (!a.admin && !a.role) throw notFound("Department");
      need(a, "manage_members");
      const r = await c.query("DELETE FROM department_members WHERE department_id = $1 AND user_id = $2 RETURNING role", [id, uid]);
      if (!r.rows[0]) throw notFound("Member");
      if (!a.admin && r.rows[0].role === "manager") throw forbidden("Only a company admin can remove a manager");
      await audit(c, tid, principal.id, "pbx.department_member_removed", `department/${id}`, { user_id: uid });
      return loadDept(c, id);
    });
    await publish(tid, "department", "members_changed", { id, name: row.name }, principal.id);
    return row;
  });

  // ------------------------------------------------------------------ number check
  api.get<{ Params: { tid: string }; Querystring: { number?: string; ring_group_id?: string; paging_group_id?: string } }>(
    "/tenants/:tid/group-numbers/check", async (req) => {
      const { tid } = req.params;
      await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "agent", "developer"]);
      const n = String(req.query.number ?? "");
      if (!/^[0-9]{3,6}$/.test(n)) return { number: n, free: false, problem: "3 to 6 digits" };
      const problem = await ctx.db.tenant(tid, (c) => numberProblem(c, n, { ring: req.query.ring_group_id, paging: req.query.paging_group_id }));
      return { number: n, free: !problem, problem };
    });

  // ------------------------------------------------------------------ ring groups
  api.get<{ Params: { tid: string }; Querystring: { department_id?: string } }>("/tenants/:tid/ring-groups", async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    const all = roles.includes("tenant_admin") || roles.includes("supervisor");
    const items = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT g.id, g.name, g.number, g.strategy, g.ring_seconds, g.hours_mode, g.enabled, g.department_id, d.name AS department_name,
                (SELECT count(*) FROM ring_group_members m WHERE m.ring_group_id = g.id)::int AS member_count,
                (SELECT string_agg(coalesce(s.username, m.external_number), ', ' ORDER BY m.position)
                   FROM ring_group_members m LEFT JOIN sip_subscribers s ON s.id = m.subscriber_id WHERE m.ring_group_id = g.id) AS member_list,
                g.no_answer_dest, g.schedule_id, g.version
           FROM ring_groups g LEFT JOIN departments d ON d.id = g.department_id
          WHERE ($1::uuid IS NULL OR g.department_id = $1)
            AND ($2 OR g.department_id IN (SELECT department_id FROM department_members WHERE user_id = $3))
          ORDER BY g.number`, [isUuid(req.query.department_id) ? req.query.department_id : null, all, principal.id]);
      const now = new Date();
      for (const g of r.rows) g.hours_now = (await hoursState(c, g.hours_mode, g.schedule_id, g.department_id, now)).state;
      return r.rows;
    });
    return { items, next_cursor: null };
  });

  api.get<P>("/tenants/:tid/ring-groups/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Ring group");
    return ctx.db.tenant(tid, async (c) => {
      const g = await loadRg(c, id);
      const a = await deptAccess(c, principal, roles, g.department_id);
      if (!a.admin && !roles.includes("supervisor") && !a.role) throw notFound("Ring group");
      return { ...g, can_edit: a.admin || a.rights.has("manage_groups") };
    });
  });

  /** "Test the routing": where a call to this ring group would go at a time (default now). */
  api.get<{ Params: { tid: string; id: string }; Querystring: { at?: string } }>("/tenants/:tid/ring-groups/:id/preview", async (req) => {
    const { tid, id } = req.params;
    await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Ring group");
    const at = req.query.at ? new Date(req.query.at) : new Date();
    if (Number.isNaN(at.getTime())) throw badRequest("at must be a date-time", [{ field: "at", message: "ISO date-time" }]);
    return ctx.db.tenant(tid, async (c) => {
      const g = await loadRg(c, id);
      const route = await rgRoute(c, g, at);
      const ring = g.members.map((m: any) => m.extension ?? m.external_number);
      const steps: string[] = [];
      if (route.action === "disabled") steps.push("The ring group is turned off");
      else if (route.action === "ring") {
        steps.push(route.schedule ? `Open (“${route.schedule}”)` : "Always open");
        steps.push(g.strategy === "ring_all" ? `Rings ${ring.join(", ") || "nobody"} together for ${g.ring_seconds} s`
          : `Rings ${ring.join(", ") || "nobody"} one by one${g.strategy === "round_robin" ? ", starting one member further each call" : ""}, ${g.ring_seconds} s each${g.rounds > 1 ? `, ${g.rounds} rounds` : ""}`);
        steps.push("If nobody answers:");
      } else steps.push(`${route.action === "holiday" ? "Holiday" : "Closed"} (“${route.schedule}”)`);
      return { at: at.toISOString(), ...route, steps };
    });
  });

  api.post<P>("/tenants/:tid/ring-groups", async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    const b = parse(NewRg, req.body) as Record<string, any>;
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, b.department_id ?? null);
      if (!a.admin) {
        if (!b.department_id) throw forbidden("Only a company admin can add a ring group outside a department");
        need(a, "manage_groups");
      }
      const next: Record<string, any> = { strategy: "ring_all", ring_seconds: 20, rounds: 1, ringback: "ring", hours_mode: b.department_id ? "department" : "always", enabled: true, ...b };
      await validateRg(c, null, next);
      const r = await c.query(
        `INSERT INTO ring_groups (tenant_id, department_id, name, number, strategy, ring_seconds, rounds, caller_id_prefix, ringback,
                                  hours_mode, schedule_id, no_answer_dest, closed_dest, holiday_dest, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
        [tid, next.department_id ?? null, next.name, next.number, next.strategy, next.ring_seconds, next.rounds, next.caller_id_prefix || null,
         next.ringback, next.hours_mode, next.hours_mode === "schedule" ? next.schedule_id : null,
         jd(next.no_answer_dest), jd(next.closed_dest), jd(next.holiday_dest), next.enabled]);
      const id = r.rows[0].id;
      await setRgMembers(c, tid, id, next.members ?? []);
      await audit(c, tid, principal.id, "pbx.ring_group_created", `ring_group/${next.number}`, { name: next.name, strategy: next.strategy });
      return loadRg(c, id);
    });
    await publish(tid, "ring_group", "created", { id: row.id, number: row.number }, principal.id);
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/ring-groups/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Ring group");
    const b = parse(EditRg, req.body) as Record<string, any>;
    const row = await ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query("SELECT * FROM ring_groups WHERE id = $1", [id])).rows[0];
      if (!cur) throw notFound("Ring group");
      const a = await deptAccess(c, principal, roles, cur.department_id);
      if (!a.admin) {
        if (!a.role) throw notFound("Ring group");
        need(a, "manage_groups");
        if (b.department_id !== undefined && b.department_id !== cur.department_id) throw forbidden("Only a company admin can move a ring group");
      }
      const next = { ...cur, ...b };
      if (next.hours_mode !== "schedule") next.schedule_id = null;
      await validateRg(c, id, next);
      await c.query(
        `UPDATE ring_groups SET department_id = $2, name = $3, number = $4, strategy = $5, ring_seconds = $6, rounds = $7,
                caller_id_prefix = $8, ringback = $9, hours_mode = $10, schedule_id = $11, no_answer_dest = $12, closed_dest = $13,
                holiday_dest = $14, enabled = $15, version = version + 1, updated_at = now() WHERE id = $1`,
        [id, next.department_id, next.name, next.number, next.strategy, next.ring_seconds, next.rounds, next.caller_id_prefix || null,
         next.ringback, next.hours_mode, next.schedule_id, jd(next.no_answer_dest),
         jd(next.closed_dest), jd(next.holiday_dest), next.enabled]);
      if (b.members) await setRgMembers(c, tid, id, b.members);
      await audit(c, tid, principal.id, "pbx.ring_group_updated", `ring_group/${next.number}`, b);
      return loadRg(c, id);
    });
    await publish(tid, "ring_group", "updated", { id, number: row.number, version: row.version }, principal.id);
    return row;
  });

  api.delete<P>("/tenants/:tid/ring-groups/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Ring group");
    const number = await ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query("SELECT department_id, number FROM ring_groups WHERE id = $1", [id])).rows[0];
      if (!cur) throw notFound("Ring group");
      const a = await deptAccess(c, principal, roles, cur.department_id);
      if (!a.admin) { if (!a.role) throw notFound("Ring group"); need(a, "manage_groups"); }
      const used = await c.query(
        `SELECT name FROM ring_groups WHERE id <> $1 AND ($2 IN (no_answer_dest->>'value', closed_dest->>'value', holiday_dest->>'value'))
          AND 'ring_group' IN (no_answer_dest->>'type', closed_dest->>'type', holiday_dest->>'type')`, [id, cur.number]);
      if (used.rowCount) throw conflict("ring_group_in_use", `Ring group “${used.rows[0].name}” sends calls here; change it first`);
      await c.query("DELETE FROM ring_groups WHERE id = $1", [id]);
      await audit(c, tid, principal.id, "pbx.ring_group_deleted", `ring_group/${cur.number}`);
      return cur.number as string;
    });
    await publish(tid, "ring_group", "deleted", { id, number }, principal.id);
    return reply.status(204).send();
  });

  // ------------------------------------------------------------------ paging groups
  api.get<{ Params: { tid: string }; Querystring: { department_id?: string } }>("/tenants/:tid/paging-groups", async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    const all = roles.includes("tenant_admin") || roles.includes("supervisor");
    const r = await ctx.db.tenant(tid, (c) => c.query(
      `SELECT g.id, g.name, g.number, g.mode, g.allowed_callers, g.max_seconds, g.enabled, g.department_id, d.name AS department_name,
              (SELECT string_agg(s.username, ', ' ORDER BY s.username) FROM paging_group_members m JOIN sip_subscribers s ON s.id = m.subscriber_id
                WHERE m.paging_group_id = g.id) AS member_list,
              (SELECT count(*) FROM paging_group_members m WHERE m.paging_group_id = g.id)::int AS member_count
         FROM paging_groups g LEFT JOIN departments d ON d.id = g.department_id
        WHERE ($1::uuid IS NULL OR g.department_id = $1)
          AND ($2 OR g.department_id IN (SELECT department_id FROM department_members WHERE user_id = $3))
        ORDER BY g.number`, [isUuid(req.query.department_id) ? req.query.department_id : null, all, principal.id]));
    return { items: r.rows, next_cursor: null };
  });

  api.get<P>("/tenants/:tid/paging-groups/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Paging group");
    return ctx.db.tenant(tid, async (c) => {
      const g = await loadPg(c, id);
      const a = await deptAccess(c, principal, roles, g.department_id);
      if (!a.admin && !roles.includes("supervisor") && !a.role) throw notFound("Paging group");
      return { ...g, can_edit: a.admin || a.rights.has("manage_groups") };
    });
  });

  api.post<P>("/tenants/:tid/paging-groups", async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    const b = parse(NewPg, req.body) as Record<string, any>;
    const row = await ctx.db.tenant(tid, async (c) => {
      const a = await deptAccess(c, principal, roles, b.department_id ?? null);
      if (!a.admin) {
        if (!b.department_id) throw forbidden("Only a company admin can add a paging group outside a department");
        need(a, "manage_groups");
      }
      const next: Record<string, any> = { mode: "page", allowed_callers: "anyone", max_seconds: 120, enabled: true, ...b };
      await validatePg(c, null, next);
      const r = await c.query(
        `INSERT INTO paging_groups (tenant_id, department_id, name, number, mode, allowed_callers, max_seconds, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [tid, next.department_id ?? null, next.name, next.number, next.mode, next.allowed_callers, next.max_seconds, next.enabled]);
      const id = r.rows[0].id;
      await setPgMembers(c, tid, id, next.members ?? []);
      await audit(c, tid, principal.id, "pbx.paging_group_created", `paging_group/${next.number}`, { name: next.name, mode: next.mode });
      return loadPg(c, id);
    });
    await publish(tid, "paging_group", "created", { id: row.id, number: row.number }, principal.id);
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/paging-groups/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Paging group");
    const b = parse(EditPg, req.body) as Record<string, any>;
    const row = await ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query("SELECT * FROM paging_groups WHERE id = $1", [id])).rows[0];
      if (!cur) throw notFound("Paging group");
      const a = await deptAccess(c, principal, roles, cur.department_id);
      if (!a.admin) {
        if (!a.role) throw notFound("Paging group");
        need(a, "manage_groups");
        if (b.department_id !== undefined && b.department_id !== cur.department_id) throw forbidden("Only a company admin can move a paging group");
      }
      const next = { ...cur, ...b };
      await validatePg(c, id, next);
      await c.query(
        `UPDATE paging_groups SET department_id = $2, name = $3, number = $4, mode = $5, allowed_callers = $6, max_seconds = $7,
                enabled = $8, version = version + 1, updated_at = now() WHERE id = $1`,
        [id, next.department_id, next.name, next.number, next.mode, next.allowed_callers, next.max_seconds, next.enabled]);
      if (b.members) await setPgMembers(c, tid, id, b.members);
      await audit(c, tid, principal.id, "pbx.paging_group_updated", `paging_group/${next.number}`, b);
      return loadPg(c, id);
    });
    await publish(tid, "paging_group", "updated", { id, number: row.number, version: row.version }, principal.id);
    return row;
  });

  api.delete<P>("/tenants/:tid/paging-groups/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal, roles } = await tenantUser(req, ctx, tid);
    if (!isUuid(id)) throw notFound("Paging group");
    const number = await ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query("SELECT department_id, number FROM paging_groups WHERE id = $1", [id])).rows[0];
      if (!cur) throw notFound("Paging group");
      const a = await deptAccess(c, principal, roles, cur.department_id);
      if (!a.admin) { if (!a.role) throw notFound("Paging group"); need(a, "manage_groups"); }
      await c.query("DELETE FROM paging_groups WHERE id = $1", [id]);
      await audit(c, tid, principal.id, "pbx.paging_group_deleted", `paging_group/${cur.number}`);
      return cur.number as string;
    });
    await publish(tid, "paging_group", "deleted", { id, number }, principal.id);
    return reply.status(204).send();
  });
}

// ----------------------------------------------------------------------------- validation helpers
async function addMember(c: Tx, tid: string, dept: string, user: string, role: DeptRole) {
  const u = await c.query("SELECT 1 FROM web_users WHERE id = $1", [user]);
  if (!u.rowCount) throw badRequest("User not found", [{ field: "user_ids", message: `No user ${user}` }]);
  await c.query(
    `INSERT INTO department_members (department_id, user_id, tenant_id, role) VALUES ($1, $2, $3, $4)
     ON CONFLICT (department_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [dept, user, tid, role]);
}

async function validateDept(c: Tx, id: string | null, b: Record<string, any>) {
  const errors: Array<{ field: string; message: string }> = [];
  if (b.name !== undefined) {
    const r = await c.query("SELECT 1 FROM departments WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2", [b.name, id]);
    if (r.rowCount) errors.push({ field: "name", message: "Another department has this name" });
  }
  if (b.parent_id) await checkParent(c, id, b.parent_id);
  if (b.hours_mode === "schedule") {
    if (!b.schedule_id) errors.push({ field: "schedule_id", message: "Pick the business hours to follow" });
    else if (!(await c.query("SELECT 1 FROM ivr_schedules WHERE id = $1", [b.schedule_id])).rowCount) errors.push({ field: "schedule_id", message: "Not found" });
  }
  if (b.hours_mode === "parent" && !b.parent_id) errors.push({ field: "hours_mode", message: "Pick a parent department first" });
  if (b.operator_extension && !(await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [b.operator_extension])).rowCount) {
    errors.push({ field: "operator_extension", message: `Extension ${b.operator_extension} does not exist` });
  }
  await checkDest(c, b.closed_dest, "closed_dest", b.operator_extension, errors);
  await checkDest(c, b.holiday_dest, "holiday_dest", b.operator_extension, errors);
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function validateRg(c: Tx, id: string | null, b: Record<string, any>) {
  const errors: Array<{ field: string; message: string }> = [];
  const why = await numberProblem(c, b.number, { ring: id ?? undefined });
  if (why) errors.push({ field: "number", message: why });
  let operator: string | null = null;
  if (b.department_id) {
    const d = await c.query("SELECT operator_extension FROM departments WHERE id = $1", [b.department_id]);
    if (!d.rowCount) errors.push({ field: "department_id", message: "Not found" });
    operator = d.rows[0]?.operator_extension ?? null;
  }
  if (b.hours_mode === "department" && !b.department_id) errors.push({ field: "hours_mode", message: "Put the ring group in a department first" });
  if (b.hours_mode === "schedule") {
    if (!b.schedule_id) errors.push({ field: "schedule_id", message: "Pick the business hours to follow" });
    else if (!(await c.query("SELECT 1 FROM ivr_schedules WHERE id = $1", [b.schedule_id])).rowCount) errors.push({ field: "schedule_id", message: "Not found" });
  }
  for (const k of ["no_answer_dest", "closed_dest", "holiday_dest"]) {
    const d = b[k] as Dest | null | undefined;
    if (d?.type === "ring_group" && d.value === b.number) errors.push({ field: `${k}.value`, message: "Cannot send calls back to itself" });
    else await checkDest(c, d, k, operator, errors);
  }
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function setRgMembers(c: Tx, tid: string, id: string, members: Array<{ extension_id?: string; external_number?: string }>) {
  await c.query("DELETE FROM ring_group_members WHERE ring_group_id = $1", [id]);
  const seen = new Set<string>();
  for (const [i, m] of members.entries()) {
    const key = m.extension_id ? `e${m.extension_id}` : `x${m.external_number}`;
    if (seen.has(key)) throw badRequest("A member is listed twice", [{ field: `members.${i}`, message: "Listed twice" }]);
    seen.add(key);
    if (m.extension_id && !(await c.query("SELECT 1 FROM sip_subscribers WHERE id = $1", [m.extension_id])).rowCount) {
      throw badRequest("Extension not found", [{ field: `members.${i}`, message: "Extension not found" }]);
    }
    await c.query("INSERT INTO ring_group_members (ring_group_id, tenant_id, position, subscriber_id, external_number) VALUES ($1, $2, $3, $4, $5)",
      [id, tid, i, m.extension_id ?? null, m.external_number ?? null]);
  }
}

async function validatePg(c: Tx, id: string | null, b: Record<string, any>) {
  const errors: Array<{ field: string; message: string }> = [];
  const why = await numberProblem(c, b.number, { paging: id ?? undefined });
  if (why) errors.push({ field: "number", message: why });
  if (b.department_id && !(await c.query("SELECT 1 FROM departments WHERE id = $1", [b.department_id])).rowCount) errors.push({ field: "department_id", message: "Not found" });
  if (b.allowed_callers === "department" && !b.department_id) errors.push({ field: "allowed_callers", message: "Put the paging group in a department first" });
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function setPgMembers(c: Tx, tid: string, id: string, members: string[]) {
  await c.query("DELETE FROM paging_group_members WHERE paging_group_id = $1", [id]);
  for (const [i, ext] of [...new Set(members)].entries()) {
    if (!(await c.query("SELECT 1 FROM sip_subscribers WHERE id = $1", [ext])).rowCount) {
      throw badRequest("Extension not found", [{ field: `members.${i}`, message: "Extension not found" }]);
    }
    await c.query("INSERT INTO paging_group_members (paging_group_id, tenant_id, subscriber_id) VALUES ($1, $2, $3)", [id, tid, ext]);
  }
}
