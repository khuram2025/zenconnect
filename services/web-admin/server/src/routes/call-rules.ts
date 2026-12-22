import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { supervisorScope } from "../auth/scope.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, conflict, notFound, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { toE164, DEFAULT_DIALING, type Dialing } from "../lib/dialing.js";

// Call rules, permissions, rates, quotas and usage (migrations 030-032; plan "Call rules, billing and
// quotas"). Everything is written under RLS as zen_app. Any change that alters what the phone system
// does is announced as zc.<tid>.pbx.routing.updated {tenant_id}, which makes pbx-provisioner render the
// dial plan again. Pricing, totals, quota alerts and blocks are written by the CDR trigger (032).

type P = { Params: { tid: string; id: string } };
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;

export const CLASSES = ["local", "national", "mobile", "tollfree", "international", "premium", "high_risk"] as const;

// ---- 3CX-style number tokens (030 call_rule_tokens_ok) ----------------------------------------

/** "0-3,5, +,00" -> ["0-3","5","+","00"]; spaces and empty entries dropped. */
export function splitTokens(v: string | string[] | undefined | null): string[] {
  if (v == null) return [];
  const list = Array.isArray(v) ? v : v.split(/[,;\s]+/);
  return list.map((x) => x.trim()).filter(Boolean);
}

export function tokenError(t: string, kind: "prefix" | "length" | "ext"): string | null {
  if (kind === "prefix") {
    if (t === "+" || /^\+?[0-9*#]{1,16}$/.test(t)) return null;
    const m = /^([0-9]{1,8})-([0-9]{1,8})$/.exec(t);
    if (m && m[1]!.length === m[2]!.length && m[1]! <= m[2]!) return null;
    return `"${t}" is not a prefix. Use digits (optionally starting with +) or a range like 0-3`;
  }
  if (kind === "length") {
    const m = /^([0-9]{1,2})(?:-([0-9]{1,2}))?$/.exec(t);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 32 && (!m[2] || Number(m[1]) <= Number(m[2]))) return null;
    return `"${t}" is not a length. Use a number like 10 or a range like 13-15`;
  }
  const m = /^([0-9]{2,6})(?:-([0-9]{2,6}))?$/.exec(t);
  if (m && (!m[2] || (m[1]!.length === m[2].length && m[1]! <= m[2]))) return null;
  return `"${t}" is not an extension. Use a number like 1001 or a range like 1000-1099`;
}

const tokens = (kind: "prefix" | "length" | "ext") =>
  z.union([z.string(), z.array(z.string())]).transform((v, ctx) => {
    const list = splitTokens(v);
    if (list.length > 200) ctx.addIssue({ code: "custom", message: "At most 200 entries" });
    for (const t of list) {
      const e = tokenError(t, kind);
      if (e) ctx.addIssue({ code: "custom", message: e });
    }
    return [...new Set(list)];
  });

/** A caller or destination pattern: +E.164 number, or a prefix ending in '*'. */
const NumberPattern = z.string().trim().regex(/^\+?[0-9]{1,15}\*?$/, "A number like +971501234567 or a prefix like +9715*");

const uuid = (what: string) => z.string().refine(isUuid, `Unknown ${what}`);

/** A JS regex check for rewrite patterns (the dial plan uses PCRE; the common subset works in both). */
export function regexError(p: string): string | null {
  try {
    new RegExp(p);
    return null;
  } catch (e) {
    return `Not a valid pattern: ${(e as Error).message}`;
  }
}

// ---- schemas ----------------------------------------------------------------------------------

const RouteBody = z.object({
  trunk_id: uuid("trunk"),
  strip: z.number().int().min(0).max(20).default(0),
  prepend: z.string().trim().regex(/^\+?[0-9*#]{0,20}$/, "Digits, optionally starting with +").default(""),
  caller_id: z.string().trim().regex(/^\+?[0-9]{3,15}$/, "A number like +97142345678").nullable().optional(),
});

const OutboundFields = {
  name: z.string().trim().min(1, "Required").max(120),
  enabled: z.boolean(),
  match_on: z.enum(["dialed", "e164"]),
  prefixes: tokens("prefix"),
  lengths: tokens("length"),
  from_extensions: tokens("ext"),
  from_department_ids: z.array(uuid("department")).max(50),
  action: z.enum(["route", "block"]),
  block_message: z.string().trim().max(200).nullable(),
  description: z.string().trim().max(500).nullable(),
  routes: z.array(RouteBody).max(5, "At most 5 routes"),
};
const NewOutbound = z.object({
  ...OutboundFields,
  enabled: OutboundFields.enabled.default(true),
  match_on: OutboundFields.match_on.default("dialed"),
  prefixes: OutboundFields.prefixes.default([]),
  lengths: OutboundFields.lengths.default([]),
  from_extensions: OutboundFields.from_extensions.default([]),
  from_department_ids: OutboundFields.from_department_ids.default([]),
  action: OutboundFields.action.default("route"),
  block_message: OutboundFields.block_message.optional(),
  description: OutboundFields.description.optional(),
  routes: OutboundFields.routes.default([]),
  priority: z.number().int().min(1).max(100000).optional(),
});
const EditOutbound = z.object(OutboundFields).partial();

const RewriteFields = {
  name: z.string().trim().min(1, "Required").max(120),
  enabled: z.boolean(),
  direction: z.enum(["in", "out"]),
  trunk_id: uuid("trunk").nullable(),
  pattern: z.string().min(1, "Required").max(200).superRefine((v, ctx) => {
    const e = regexError(v);
    if (e) ctx.addIssue({ code: "custom", message: e });
  }),
  replacement: z.string().trim().max(40).regex(/^(\+|[0-9]|\$[1-9])*$/, "Digits, + and $1 to $9 only"),
};
const NewRewrite = z.object({
  ...RewriteFields,
  enabled: RewriteFields.enabled.default(true),
  trunk_id: RewriteFields.trunk_id.optional(),
  priority: z.number().int().min(1).max(100000).optional(),
});
const EditRewrite = z.object(RewriteFields).partial();

const INBOUND_TARGETS = ["extension", "queue", "ivr", "voicemail", "external", "reject", "busy"] as const;
const InboundFields = {
  name: z.string().trim().min(1, "Required").max(120),
  enabled: z.boolean(),
  did_ids: z.array(uuid("number")).max(500),
  caller_match: z.enum(["any", "numbers", "anonymous"]),
  caller_patterns: z.array(NumberPattern).max(500),
  schedule_id: uuid("schedule").nullable(),
  schedule_state: z.enum(["always", "open", "closed", "holiday", "not_open"]),
  target_type: z.enum(INBOUND_TARGETS),
  target_value: z.string().trim().min(1).max(64).nullable(),
  description: z.string().trim().max(500).nullable(),
};
const NewInbound = z.object({
  ...InboundFields,
  enabled: InboundFields.enabled.default(true),
  did_ids: InboundFields.did_ids.default([]),
  caller_match: InboundFields.caller_match.default("any"),
  caller_patterns: InboundFields.caller_patterns.default([]),
  schedule_id: InboundFields.schedule_id.optional(),
  schedule_state: InboundFields.schedule_state.default("always"),
  target_value: InboundFields.target_value.optional(),
  description: InboundFields.description.optional(),
  priority: z.number().int().min(1).max(100000).optional(),
});
const EditInbound = z.object(InboundFields).partial();

const NumberListBody = z.object({
  direction: z.enum(["in", "out"]),
  kind: z.enum(["allow", "block"]),
  pattern: z.string().trim().min(1, "Required").max(40),
  note: z.string().trim().max(200).nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
});

const SettingsBody = z.object({
  reject_anonymous: z.boolean(),
  time_zone: z.string().trim().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/, "A time zone like Asia/Dubai").max(64),
  currency: z.string().trim().regex(/^[A-Z]{3}$/, "Three capital letters, like AED"),
  max_concurrent_external: z.number().int().min(1).max(10000).nullable(),
  fraud_intl_calls_per_hour: z.number().int().min(1).max(100000).nullable(),
  fraud_intl_cost_per_day: z.number().positive().max(1e9).nullable(),
  fraud_high_risk_alert: z.boolean(),
  fraud_action: z.enum(["alert", "block"]),
  alert_emails: z.array(z.string().trim().email("Not an e-mail address")).max(20),
}).partial();

const ClassPrefixBody = z.object({
  class: z.enum(CLASSES),
  prefix: z.string().trim().regex(/^\+[0-9]{1,14}$/, "A prefix like +9715"),
  note: z.string().trim().max(200).nullable().optional(),
});

const ProfileFields = {
  name: z.string().trim().min(1, "Required").max(80),
  description: z.string().trim().max(300).nullable(),
  allowed_classes: z.array(z.enum(CLASSES)).max(7),
  max_call_seconds: z.number().int().min(60).max(86400).nullable(),
  max_concurrent: z.number().int().min(1).max(100).nullable(),
  is_default: z.boolean(),
};
const NewProfile = z.object({
  ...ProfileFields,
  description: ProfileFields.description.optional(),
  max_call_seconds: ProfileFields.max_call_seconds.optional(),
  max_concurrent: ProfileFields.max_concurrent.optional(),
  is_default: ProfileFields.is_default.default(false),
});
const EditProfile = z.object(ProfileFields).partial();

const RateTableFields = {
  name: z.string().trim().min(1, "Required").max(120),
  currency: z.string().trim().regex(/^[A-Z]{3}$/, "Three capital letters, like AED"),
  is_default: z.boolean(),
  description: z.string().trim().max(300).nullable(),
};
const NewRateTable = z.object({
  ...RateTableFields,
  currency: RateTableFields.currency.default("AED"),
  is_default: RateTableFields.is_default.default(false),
  description: RateTableFields.description.optional(),
});
const EditRateTable = z.object(RateTableFields).partial();

const RateBody = z.object({
  create_only: z.boolean().optional(),
  prefix: z.string().trim().regex(/^\+[0-9]{0,14}$/, "A prefix like +44 (+ alone = every other number)"),
  description: z.string().trim().max(120).nullable().optional(),
  per_minute: z.number().min(0).max(1e6),
  connection_fee: z.number().min(0).max(1e6).default(0),
  first_increment: z.number().int().min(1).max(3600).default(60),
  next_increment: z.number().int().min(1).max(3600).default(60),
  min_seconds: z.number().int().min(0).max(3600).default(0),
});
const RatesImport = z.object({ csv: z.string().max(5_000_000), replace: z.boolean().default(false) });

const QuotaFields = {
  name: z.string().trim().min(1, "Required").max(120),
  enabled: z.boolean(),
  subject_type: z.enum(["company", "department", "extension"]),
  subject_id: z.string().trim().max(64),
  period: z.enum(["day", "month"]),
  max_cost: z.number().positive().max(1e9).nullable(),
  max_minutes: z.number().int().positive().max(1e7).nullable(),
  classes: z.array(z.enum(CLASSES)).max(7),
  warn_percent: z.number().int().min(1).max(99),
  action: z.enum(["alert", "block"]),
};
const NewQuota = z.object({
  ...QuotaFields,
  enabled: QuotaFields.enabled.default(true),
  subject_id: QuotaFields.subject_id.default(""),
  max_cost: QuotaFields.max_cost.optional(),
  max_minutes: QuotaFields.max_minutes.optional(),
  classes: QuotaFields.classes.default([]),
  warn_percent: QuotaFields.warn_percent.default(80),
  action: QuotaFields.action.default("block"),
});
const EditQuota = z.object(QuotaFields).partial();

const BlockBody = z.object({
  subject_type: z.enum(["company", "department", "extension"]),
  subject_id: z.string().trim().max(64).default(""),
  classes: z.array(z.enum(CLASSES)).max(7).default([]),
  message: z.string().trim().min(1, "Say why").max(300),
  until: z.string().datetime({ offset: true }).nullable().optional(),
});

const OrderBody = z.object({ ids: z.array(uuid("rule")).min(1).max(1000) });
const TestBody = z.object({ extension: z.string().trim().regex(/^[0-9]{2,6}$/, "An extension number").nullable().optional(), number: z.string().trim().min(1, "Type a number").max(40) });
const ProfileAssign = z.object({ profile_id: uuid("profile").nullable() });
const DeptAssign = z.object({ profile_id: uuid("profile").nullable(), priority: z.number().int().min(1).max(100000).default(100) });
const TrunkRate = z.object({ rate_table_id: uuid("rate table").nullable() });

// ---- helpers ----------------------------------------------------------------------------------

const CONSTRAINTS: Record<string, { field: string; message: string }> = {
  outbound_rules_tenant_id_name_key: { field: "name", message: "Another outbound rule has this name" },
  inbound_rules_tenant_id_name_key: { field: "name", message: "Another inbound rule has this name" },
  inbound_rules_schedule_required: { field: "schedule_id", message: "Pick a schedule, or choose \"always\"" },
  inbound_rules_target_value: { field: "target_value", message: "Choose where the call goes" },
  inbound_rules_callers: { field: "caller_patterns", message: "Add the callers' numbers, or choose any caller" },
  call_number_lists_tenant_id_direction_pattern_key: { field: "pattern", message: "This number is already in the list" },
  dial_class_prefixes_tenant_id_prefix_key: { field: "prefix", message: "This prefix already has a class" },
  call_permission_profiles_tenant_id_name_key: { field: "name", message: "Another profile has this name" },
  rate_tables_tenant_id_name_key: { field: "name", message: "Another rate table has this name" },
  rates_rate_table_id_prefix_key: { field: "prefix", message: "This prefix already has a rate in this table" },
  call_quotas_tenant_id_name_key: { field: "name", message: "Another quota has this name" },
  call_quotas_limit_required: { field: "max_cost", message: "Set a spend limit, a minutes limit, or both" },
  call_quotas_subject: { field: "subject_id", message: "Choose who the quota is for" },
};

function mapPg(e: unknown): unknown {
  const err = e as { code?: string; constraint?: string };
  const f = err?.constraint ? CONSTRAINTS[err.constraint] : undefined;
  if (f) return err.code === "23505" ? new Problem(409, `${f.field}_in_use`, "Conflict", f.message, [f]) : badRequest(f.message, [f]);
  if (err?.code === "23503") return badRequest("Something it refers to does not exist any more");
  return e;
}

async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapPg(e);
  }
}

async function loadDialing(c: Tx): Promise<Dialing> {
  const r = await c.query("SELECT country_code, national_prefix, international_prefix FROM tenant_dialing");
  return r.rows[0] ?? DEFAULT_DIALING;
}

/** Number patterns as typed (0501234567, +9715*, 00447*) in +E.164 form, using the dialling rules. */
export function patternToE164(p: string, d: Dialing): string | null {
  const star = p.endsWith("*");
  const body = star ? p.slice(0, -1) : p;
  if (/^\+[0-9]{1,15}$/.test(body)) return body + (star ? "*" : "");
  if (star) {
    // a prefix: international prefix, national prefix, or bare country code
    const ip = d.international_prefix || "00";
    if (body.startsWith(ip)) return `+${body.slice(ip.length)}*`;
    if (d.country_code && d.national_prefix && body.startsWith(d.national_prefix)) return `+${d.country_code}${body.slice(d.national_prefix.length)}*`;
    return null;
  }
  const r = toE164(body, d);
  return r.ok ? r.e164 : null;
}

function normPatterns(list: string[], d: Dialing, field: string): string[] {
  return list.map((p, i) => {
    const v = patternToE164(p, d);
    if (!v) throw badRequest(`${p} is not a full number or prefix`, [{ field: `${field}.${i}`, message: "Use +country code, like +9715 or +971501234567" }]);
    return v;
  });
}

const csvSplit = (line: string): string[] => {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === "," || ch === ";" || ch === "\t") { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
};

/** Rates from CSV: header with prefix, per_minute and optional description, connection_fee, first_increment, next_increment, min_seconds. */
export function parseRatesCsv(csv: string): { rows: z.infer<typeof RateBody>[]; errors: { line: number; message: string }[] } {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const errors: { line: number; message: string }[] = [];
  const rows: z.infer<typeof RateBody>[] = [];
  if (!lines.length) return { rows, errors: [{ line: 1, message: "The file is empty" }] };
  const head = csvSplit(lines[0]!).map((h) => h.toLowerCase().trim().replace(/[\s-]+/g, "_").replace(/[^a-z_]/g, ""));
  const col = (n: string, ...alts: string[]) => [n, ...alts].map((x) => head.indexOf(x)).find((i) => i >= 0) ?? -1;
  const ip = col("prefix", "destination", "code");
  const im = col("per_minute", "rate", "perminute", "price");
  if (ip < 0 || im < 0) return { rows, errors: [{ line: 1, message: "The first line must name the columns: prefix, per_minute (and optionally description, connection_fee, first_increment, next_increment, min_seconds)" }] };
  const idx = { d: col("description", "name"), c: col("connection_fee", "connection", "setup"), f: col("first_increment", "initial_increment"), n: col("next_increment", "increment"), m: col("min_seconds", "minimum") };
  lines.slice(1).forEach((l, i) => {
    const f = csvSplit(l);
    const num = (k: number) => (k >= 0 && f[k] !== undefined && f[k] !== "" ? Number(f[k]) : undefined);
    let prefix = (f[ip] ?? "").replace(/[\s-]/g, "");
    if (/^00[0-9]/.test(prefix)) prefix = `+${prefix.slice(2)}`;
    else if (/^[0-9]/.test(prefix)) prefix = `+${prefix}`;
    const r = RateBody.safeParse({
      prefix, per_minute: num(im), description: idx.d >= 0 ? f[idx.d] || null : null,
      connection_fee: num(idx.c), first_increment: num(idx.f), next_increment: num(idx.n), min_seconds: num(idx.m),
    });
    if (r.success) rows.push(r.data);
    else errors.push({ line: i + 2, message: r.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ") });
  });
  return { rows, errors };
}

async function checkInboundTarget(c: Tx, type: string, value: string | null | undefined) {
  const fail = (m: string) => badRequest(m, [{ field: "target_value", message: m }]);
  if (type === "reject" || type === "busy") return;
  if (!value) throw fail("Choose where the call goes");
  if (type === "extension" || type === "voicemail") {
    if (!(await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [value])).rowCount) throw fail(`There is no extension ${value}`);
  } else if (type === "queue") {
    if (!(await c.query("SELECT 1 FROM acd_queues WHERE number = $1", [value])).rowCount) throw fail(`There is no queue ${value}`);
  } else if (type === "ivr") {
    if (!isUuid(value) || !(await c.query("SELECT 1 FROM ivr_flows WHERE id = $1", [value])).rowCount) throw fail("Choose one of your IVR flows");
  }
}

const OUT_SELECT = `
  SELECT r.id, r.name, r.priority, r.enabled, r.match_on, r.prefixes, r.lengths, r.from_extensions, r.from_department_ids,
         r.action, r.block_message, r.description, r.updated_by, r.created_at, r.updated_at,
         coalesce((SELECT json_agg(json_build_object('position', x.position, 'trunk_id', x.trunk_id, 'trunk_name', t.name,
                   'strip', x.strip, 'prepend', x.prepend, 'caller_id', x.caller_id) ORDER BY x.position)
                     FROM outbound_rule_routes x JOIN sip_trunks t ON t.id = x.trunk_id WHERE x.rule_id = r.id), '[]') AS routes
    FROM outbound_rules r`;
const IN_SELECT = `
  SELECT r.id, r.name, r.priority, r.enabled, r.did_ids, r.caller_match, r.caller_patterns, r.schedule_id, s.name AS schedule_name,
         r.schedule_state, r.target_type, r.target_value, r.description, r.updated_by, r.created_at, r.updated_at
    FROM inbound_rules r LEFT JOIN ivr_schedules s ON s.id = r.schedule_id`;
const PROFILE_SELECT = `
  SELECT p.*, (SELECT count(*)::int FROM extension_call_policy e WHERE e.profile_id = p.id) AS extension_count,
         (SELECT count(*)::int FROM department_call_policy d WHERE d.profile_id = p.id) AS department_count
    FROM call_permission_profiles p`;
const SETTINGS_COLS = ["reject_anonymous", "time_zone", "currency", "max_concurrent_external", "fraud_intl_calls_per_hour",
  "fraud_intl_cost_per_day", "fraud_high_risk_alert", "fraud_action", "alert_emails"] as const;

function sets(b: Record<string, unknown>, cols: readonly string[], first = 2) {
  const s: string[] = [];
  const v: unknown[] = [];
  for (const k of cols) {
    if (b[k] === undefined) continue;
    v.push(b[k]);
    s.push(`${k} = $${first + v.length - 1}`);
  }
  return { s, v };
}

async function nextPriority(c: Tx, table: string): Promise<number> {
  const r = await c.query(`SELECT coalesce(max(priority), 0) + 10 AS p FROM ${table}`);
  return Math.min(Number(r.rows[0].p), 100000);
}

async function writeRoutes(c: Tx, tid: string, ruleId: string, routes: z.infer<typeof RouteBody>[]) {
  await c.query("DELETE FROM outbound_rule_routes WHERE rule_id = $1", [ruleId]);
  for (const [i, r] of routes.entries()) {
    await c.query(
      "INSERT INTO outbound_rule_routes (rule_id, tenant_id, position, trunk_id, strip, prepend, caller_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [ruleId, tid, i + 1, r.trunk_id, r.strip, r.prepend, r.caller_id ?? null],
    );
  }
}

/** Day/month window of a date in the company's time zone, for usage queries. */
const PeriodQuery = z.object({
  period: z.enum(["day", "month"]).default("month"),
  date: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/).optional(),
});

// ---- routes -----------------------------------------------------------------------------------

export async function callRuleRoutes(api: FastifyInstance, ctx: Ctx) {
  const routingChanged = async (tid: string, what: string) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "routing.updated", subject: `routing/${what}`, data: { tenant_id: tid, what } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };
  const base = "/tenants/:tid/call-rules";

  /** Admin write in one transaction, then the routing event. */
  const write = async <T>(req: { params: { tid: string } }, what: string, fn: (c: Tx, actor: string) => Promise<T>, publish = true) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    const r = await mapped(() => ctx.db.tenant(tid, (c) => fn(c, principal.id)));
    if (publish) await routingChanged(tid, what);
    return r;
  };
  const read = async <T>(req: { params: { tid: string } }, fn: (c: Tx) => Promise<T>) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, fn);
  };

  /**
   * read() for what single extensions did: fn also gets the extensions a supervisor limited to their own queues may
   * see (migration 115), or null for the whole company. Company and department totals are not theirs to see.
   */
  const readCalls = async <T>(req: { params: { tid: string } }, fn: (c: Tx, only: string[] | null) => Promise<T>) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...VIEW]);
    const scope = await supervisorScope(ctx.db, tid, principal);
    return ctx.db.tenant(tid, (c) => fn(c, scope && [...scope.extensions]));
  };
  /** Blocks, alerts, quotas and usage belong to the company, a department or an extension. */
  const ownSubject = (alias: string, arg: string) => `(${arg}::text[] IS NULL OR (${alias}.subject_type = 'extension' AND ${alias}.subject_id = ANY (${arg})))`;

  // ---- overview: everything the page needs to draw pickers --------------------------------------
  api.get<P>(`${base}/options`, async (req) => read(req, async (c) => {
    const q = (sql: string) => c.query(sql).then((r) => r.rows);
    const depts = await c.query("SELECT to_regclass('public.departments') IS NOT NULL AS ok");
    return {
      trunks: await q("SELECT id, name, enabled, is_default_outbound, outbound_prefix FROM sip_trunks ORDER BY name"),
      dids: await q("SELECT id, e164, description, target_type, target_value FROM did_numbers ORDER BY e164"),
      extensions: await q("SELECT username AS extension, display_name FROM sip_subscribers ORDER BY username"),
      queues: await q("SELECT number, display_name FROM acd_queues ORDER BY number"),
      ivrs: await q("SELECT id, name FROM ivr_flows ORDER BY name"),
      schedules: await q("SELECT id, name, timezone FROM ivr_schedules ORDER BY name"),
      departments: depts.rows[0].ok ? await q("SELECT id, name FROM departments ORDER BY name") : [],
      classes: CLASSES,
      dialing: (await c.query("SELECT country_code, national_prefix, international_prefix FROM tenant_dialing")).rows[0] ?? null,
    };
  }));

  // ---- settings ---------------------------------------------------------------------------------
  const getSettings = async (c: Tx, tid: string) => {
    await c.query("INSERT INTO tenant_call_settings (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING", [tid]);
    return (await c.query("SELECT * FROM tenant_call_settings")).rows[0];
  };
  api.get<P>(`${base}/settings`, async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, (c) => getSettings(c, tid));
  });
  api.put<P>(`${base}/settings`, async (req) => {
    const b = parse(SettingsBody, req.body);
    return write(req, "settings", async (c, actor) => {
      const tid = req.params.tid;
      await getSettings(c, tid);
      if (b.time_zone) {
        const ok = await c.query("SELECT 1 FROM pg_timezone_names WHERE name = $1", [b.time_zone]);
        if (!ok.rowCount) throw badRequest("Unknown time zone", [{ field: "time_zone", message: "Unknown time zone" }]);
      }
      const { s, v } = sets(b, SETTINGS_COLS);
      if (s.length) await c.query(`UPDATE tenant_call_settings SET ${s.join(", ")}, updated_at = now() WHERE tenant_id = $1`, [tid, ...v]);
      await audit(c, tid, actor, "callrules.settings_updated", "call_settings", { fields: Object.keys(b) });
      return getSettings(c, tid);
    });
  });

  // ---- outbound rules ---------------------------------------------------------------------------
  api.get<P>(`${base}/outbound`, async (req) => read(req, async (c) => ({ items: (await c.query(`${OUT_SELECT} ORDER BY r.priority, r.name`)).rows })));

  api.post<P>(`${base}/outbound`, async (req, reply) => {
    const b = parse(NewOutbound, req.body);
    if (b.action === "route" && !b.routes.length) throw badRequest("Add at least one route", [{ field: "routes", message: "Add at least one route, or choose Block" }]);
    const row = await write(req, "outbound", async (c, actor) => {
      const tid = req.params.tid;
      const pr = b.priority ?? (await nextPriority(c, "outbound_rules"));
      const r = await c.query(
        `INSERT INTO outbound_rules (tenant_id, name, priority, enabled, match_on, prefixes, lengths, from_extensions, from_department_ids,
                                     action, block_message, description, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) RETURNING id`,
        [tid, b.name, pr, b.enabled, b.match_on, b.prefixes, b.lengths, b.from_extensions, b.from_department_ids, b.action,
          b.block_message ?? null, b.description ?? null, actor],
      );
      const id = r.rows[0].id as string;
      await writeRoutes(c, tid, id, b.action === "route" ? b.routes : []);
      await audit(c, tid, actor, "callrules.outbound_created", `outbound_rule/${id}`, { name: b.name });
      return (await c.query(`${OUT_SELECT} WHERE r.id = $1`, [id])).rows[0];
    });
    reply.status(201);
    return row;
  });

  api.patch<P>(`${base}/outbound/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    const b = parse(EditOutbound, req.body);
    return write(req, "outbound", async (c, actor) => {
      const tid = req.params.tid;
      const cur = (await c.query(`${OUT_SELECT} WHERE r.id = $1`, [id])).rows[0];
      if (!cur) throw notFound("Rule");
      const action = b.action ?? cur.action;
      const routes = b.routes ?? (action === "route" ? cur.routes : []);
      if (action === "route" && !routes.length) throw badRequest("Add at least one route", [{ field: "routes", message: "Add at least one route, or choose Block" }]);
      const { s, v } = sets(b, ["name", "enabled", "match_on", "prefixes", "lengths", "from_extensions", "from_department_ids", "action", "block_message", "description"]);
      await c.query(`UPDATE outbound_rules SET ${[...s, `updated_by = $${v.length + 2}`].join(", ")}, updated_at = now() WHERE id = $1`, [id, ...v, actor]);
      if (b.routes !== undefined || action === "block") await writeRoutes(c, tid, id, action === "route" ? (b.routes ?? routes) : []);
      await audit(c, tid, actor, "callrules.outbound_updated", `outbound_rule/${id}`, { fields: Object.keys(b) });
      return (await c.query(`${OUT_SELECT} WHERE r.id = $1`, [id])).rows[0];
    });
  });

  api.delete<P>(`${base}/outbound/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    await write(req, "outbound", async (c, actor) => {
      const r = await c.query("DELETE FROM outbound_rules WHERE id = $1 RETURNING name", [id]);
      if (!r.rowCount) throw notFound("Rule");
      await audit(c, req.params.tid, actor, "callrules.outbound_deleted", `outbound_rule/${id}`, { name: r.rows[0].name });
    });
    reply.status(204);
  });

  const reorder = (table: string, what: string) => async (req: { params: { tid: string }; body: unknown }) => {
    const b = parse(OrderBody, req.body);
    return write(req, what, async (c, actor) => {
      const all = (await c.query(`SELECT id FROM ${table}`)).rows.map((r) => r.id as string);
      if (all.length !== b.ids.length || !all.every((x) => b.ids.includes(x))) {
        throw conflict("order_stale", "The list changed while you were editing; reload and try again");
      }
      for (const [i, id] of b.ids.entries()) await c.query(`UPDATE ${table} SET priority = $2 WHERE id = $1`, [id, (i + 1) * 10]);
      await audit(c, req.params.tid, actor, `callrules.${what}_reordered`, table, { count: b.ids.length });
      return { ids: b.ids };
    });
  };
  api.put<P>(`${base}/outbound-order`, reorder("outbound_rules", "outbound"));

  // ---- rewrite rules ----------------------------------------------------------------------------
  api.get<P>(`${base}/rewrites`, async (req) => read(req, async (c) => ({
    items: (await c.query("SELECT r.*, t.name AS trunk_name FROM number_rewrite_rules r LEFT JOIN sip_trunks t ON t.id = r.trunk_id ORDER BY r.direction, r.priority, r.name")).rows,
  })));
  api.post<P>(`${base}/rewrites`, async (req, reply) => {
    const b = parse(NewRewrite, req.body);
    const row = await write(req, "rewrites", async (c, actor) => {
      const tid = req.params.tid;
      const pr = b.priority ?? (await nextPriority(c, "number_rewrite_rules"));
      const r = await c.query(
        `INSERT INTO number_rewrite_rules (tenant_id, name, priority, enabled, direction, trunk_id, pattern, replacement)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [tid, b.name, pr, b.enabled, b.direction, b.trunk_id ?? null, b.pattern, b.replacement],
      );
      await audit(c, tid, actor, "callrules.rewrite_created", `rewrite_rule/${r.rows[0].id}`, { name: b.name });
      return r.rows[0];
    });
    reply.status(201);
    return row;
  });
  api.patch<P>(`${base}/rewrites/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    const b = parse(EditRewrite.extend({ priority: z.number().int().min(1).max(100000).optional() }), req.body);
    return write(req, "rewrites", async (c, actor) => {
      const { s, v } = sets(b, ["name", "enabled", "direction", "trunk_id", "pattern", "replacement", "priority"]);
      const r = await c.query(`UPDATE number_rewrite_rules SET ${[...s, "updated_at = now()"].join(", ")} WHERE id = $1 RETURNING *`, [id, ...v]);
      if (!r.rowCount) throw notFound("Rule");
      await audit(c, req.params.tid, actor, "callrules.rewrite_updated", `rewrite_rule/${id}`, { fields: Object.keys(b) });
      return r.rows[0];
    });
  });
  api.delete<P>(`${base}/rewrites/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    await write(req, "rewrites", async (c, actor) => {
      const r = await c.query("DELETE FROM number_rewrite_rules WHERE id = $1", [id]);
      if (!r.rowCount) throw notFound("Rule");
      await audit(c, req.params.tid, actor, "callrules.rewrite_deleted", `rewrite_rule/${id}`);
    });
    reply.status(204);
  });

  // ---- inbound rules ----------------------------------------------------------------------------
  api.get<P>(`${base}/inbound`, async (req) => read(req, async (c) => ({ items: (await c.query(`${IN_SELECT} ORDER BY r.priority, r.name`)).rows })));

  const inboundValues = async (c: Tx, b: Partial<z.infer<typeof NewInbound>>, cur?: Record<string, unknown>) => {
    const m = { ...(cur ?? {}), ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) } as Record<string, any>;
    if (b.caller_patterns) b.caller_patterns = normPatterns(b.caller_patterns, await loadDialing(c), "caller_patterns");
    if (m.caller_match !== "numbers" && b.caller_patterns === undefined) b.caller_patterns = [];
    if (m.caller_match !== "numbers") b.caller_patterns = [];
    if (m.schedule_state === "always") b.schedule_id = null;
    else if (!m.schedule_id) throw badRequest("Pick a schedule", [{ field: "schedule_id", message: "Pick the business hours this rule follows" }]);
    if (m.target_type === "reject" || m.target_type === "busy") b.target_value = null;
    if (m.target_type === "external" && m.target_value) {
      const e = toE164(String(m.target_value), await loadDialing(c));
      if (!e.ok) throw badRequest(e.message, [{ field: "target_value", message: e.message }]);
      b.target_value = e.e164;
    } else {
      await checkInboundTarget(c, m.target_type, m.target_value);
    }
    if (b.did_ids?.length) {
      const r = await c.query("SELECT count(*)::int AS n FROM did_numbers WHERE id = ANY ($1)", [b.did_ids]);
      if (r.rows[0].n !== new Set(b.did_ids).size) throw badRequest("Unknown number", [{ field: "did_ids", message: "One of the numbers does not exist" }]);
    }
  };

  api.post<P>(`${base}/inbound`, async (req, reply) => {
    const b = parse(NewInbound, req.body);
    const row = await write(req, "inbound", async (c, actor) => {
      const tid = req.params.tid;
      await inboundValues(c, b);
      const pr = b.priority ?? (await nextPriority(c, "inbound_rules"));
      const r = await c.query(
        `INSERT INTO inbound_rules (tenant_id, name, priority, enabled, did_ids, caller_match, caller_patterns, schedule_id, schedule_state,
                                    target_type, target_value, description, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) RETURNING id`,
        [tid, b.name, pr, b.enabled, b.did_ids, b.caller_match, b.caller_patterns, b.schedule_id ?? null, b.schedule_state,
          b.target_type, b.target_value ?? null, b.description ?? null, actor],
      );
      const id = r.rows[0].id as string;
      await audit(c, tid, actor, "callrules.inbound_created", `inbound_rule/${id}`, { name: b.name });
      return (await c.query(`${IN_SELECT} WHERE r.id = $1`, [id])).rows[0];
    });
    reply.status(201);
    return row;
  });
  api.patch<P>(`${base}/inbound/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    const b = parse(EditInbound, req.body);
    return write(req, "inbound", async (c, actor) => {
      const cur = (await c.query("SELECT * FROM inbound_rules WHERE id = $1", [id])).rows[0];
      if (!cur) throw notFound("Rule");
      await inboundValues(c, b, cur);
      const { s, v } = sets(b, ["name", "enabled", "did_ids", "caller_match", "caller_patterns", "schedule_id", "schedule_state", "target_type", "target_value", "description"]);
      await c.query(`UPDATE inbound_rules SET ${[...s, `updated_by = $${v.length + 2}`].join(", ")}, updated_at = now() WHERE id = $1`, [id, ...v, actor]);
      await audit(c, req.params.tid, actor, "callrules.inbound_updated", `inbound_rule/${id}`, { fields: Object.keys(b) });
      return (await c.query(`${IN_SELECT} WHERE r.id = $1`, [id])).rows[0];
    });
  });
  api.delete<P>(`${base}/inbound/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rule");
    await write(req, "inbound", async (c, actor) => {
      const r = await c.query("DELETE FROM inbound_rules WHERE id = $1 RETURNING name", [id]);
      if (!r.rowCount) throw notFound("Rule");
      await audit(c, req.params.tid, actor, "callrules.inbound_deleted", `inbound_rule/${id}`, { name: r.rows[0].name });
    });
    reply.status(204);
  });
  api.put<P>(`${base}/inbound-order`, reorder("inbound_rules", "inbound"));

  // ---- number lists -----------------------------------------------------------------------------
  api.get<P>(`${base}/numbers`, async (req) => read(req, async (c) => ({
    items: (await c.query("SELECT * FROM call_number_lists ORDER BY direction, kind, pattern")).rows,
  })));
  api.post<P>(`${base}/numbers`, async (req, reply) => {
    const b = parse(NumberListBody, req.body);
    const row = await write(req, "numbers", async (c, actor) => {
      const tid = req.params.tid;
      const [pattern] = normPatterns([b.pattern], await loadDialing(c), "pattern");
      const r = await c.query(
        "INSERT INTO call_number_lists (tenant_id, direction, kind, pattern, note, expires_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *",
        [tid, b.direction, b.kind, pattern!.startsWith("+") ? pattern : `+${pattern}`, b.note ?? null, b.expires_at ?? null, actor],
      );
      await audit(c, tid, actor, "callrules.number_listed", `number_list/${r.rows[0].id}`, { direction: b.direction, kind: b.kind, pattern });
      return r.rows[0];
    });
    reply.status(201);
    return row;
  });
  api.delete<P>(`${base}/numbers/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Entry");
    await write(req, "numbers", async (c, actor) => {
      const r = await c.query("DELETE FROM call_number_lists WHERE id = $1 RETURNING pattern", [id]);
      if (!r.rowCount) throw notFound("Entry");
      await audit(c, req.params.tid, actor, "callrules.number_unlisted", `number_list/${id}`, { pattern: r.rows[0].pattern });
    });
    reply.status(204);
  });

  // ---- classes ----------------------------------------------------------------------------------
  api.get<P>(`${base}/classes`, async (req) => read(req, async (c) => ({
    items: (await c.query("SELECT id, class, prefix, note FROM dial_class_prefixes ORDER BY class, prefix")).rows,
  })));
  api.post<P>(`${base}/classes`, async (req, reply) => {
    const b = parse(ClassPrefixBody, req.body);
    const row = await write(req, "classes", async (c, actor) => {
      const r = await c.query("INSERT INTO dial_class_prefixes (tenant_id, class, prefix, note) VALUES ($1, $2, $3, $4) RETURNING id, class, prefix, note",
        [req.params.tid, b.class, b.prefix, b.note ?? null]);
      await audit(c, req.params.tid, actor, "callrules.class_added", `class_prefix/${r.rows[0].id}`, b);
      return r.rows[0];
    });
    reply.status(201);
    return row;
  });
  api.delete<P>(`${base}/classes/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Prefix");
    await write(req, "classes", async (c, actor) => {
      const r = await c.query("DELETE FROM dial_class_prefixes WHERE id = $1 RETURNING prefix", [id]);
      if (!r.rowCount) throw notFound("Prefix");
      await audit(c, req.params.tid, actor, "callrules.class_removed", `class_prefix/${id}`, { prefix: r.rows[0].prefix });
    });
    reply.status(204);
  });
  api.post<P>(`${base}/classes/seed`, async (req) => write(req, "classes", async (c, actor) => {
    const n = (await c.query("SELECT call_classes_seed($1) AS n", [req.params.tid])).rows[0].n as number;
    await audit(c, req.params.tid, actor, "callrules.classes_seeded", "class_prefix", { added: n });
    return { added: n };
  }));

  // ---- profiles ---------------------------------------------------------------------------------
  const ensureProfiles = (c: Tx, tid: string) => c.query("SELECT call_profiles_seed($1)", [tid]);
  api.get<P>(`${base}/profiles`, async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      await ensureProfiles(c, tid);
      await c.query("SELECT call_classes_seed($1) WHERE NOT EXISTS (SELECT 1 FROM dial_class_prefixes)", [tid]);
      return { items: (await c.query(`${PROFILE_SELECT} ORDER BY p.name`)).rows };
    });
  });
  api.post<P>(`${base}/profiles`, async (req, reply) => {
    const b = parse(NewProfile, req.body);
    const row = await write(req, "profiles", async (c, actor) => {
      if (b.is_default) await c.query("UPDATE call_permission_profiles SET is_default = false WHERE is_default");
      const r = await c.query(
        `INSERT INTO call_permission_profiles (tenant_id, name, description, allowed_classes, max_call_seconds, max_concurrent, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [req.params.tid, b.name, b.description ?? null, b.allowed_classes, b.max_call_seconds ?? null, b.max_concurrent ?? null, b.is_default],
      );
      await audit(c, req.params.tid, actor, "callrules.profile_created", `call_profile/${r.rows[0].id}`, { name: b.name });
      return (await c.query(`${PROFILE_SELECT} WHERE p.id = $1`, [r.rows[0].id])).rows[0];
    });
    reply.status(201);
    return row;
  });
  api.patch<P>(`${base}/profiles/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Profile");
    const b = parse(EditProfile, req.body);
    return write(req, "profiles", async (c, actor) => {
      if (b.is_default === false) {
        const cur = await c.query("SELECT is_default FROM call_permission_profiles WHERE id = $1", [id]);
        if (cur.rows[0]?.is_default) throw badRequest("Make another profile the default instead", [{ field: "is_default", message: "One profile is always the default" }]);
      }
      if (b.is_default) await c.query("UPDATE call_permission_profiles SET is_default = false WHERE is_default AND id <> $1", [id]);
      const { s, v } = sets(b, ["name", "description", "allowed_classes", "max_call_seconds", "max_concurrent", "is_default"]);
      const r = await c.query(`UPDATE call_permission_profiles SET ${[...s, "updated_at = now()"].join(", ")} WHERE id = $1`, [id, ...v]);
      if (!r.rowCount) throw notFound("Profile");
      await audit(c, req.params.tid, actor, "callrules.profile_updated", `call_profile/${id}`, { fields: Object.keys(b) });
      return (await c.query(`${PROFILE_SELECT} WHERE p.id = $1`, [id])).rows[0];
    });
  });
  api.delete<P>(`${base}/profiles/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Profile");
    await write(req, "profiles", async (c, actor) => {
      const r = await c.query("SELECT name, is_default FROM call_permission_profiles WHERE id = $1", [id]);
      if (!r.rowCount) throw notFound("Profile");
      if (r.rows[0].is_default) throw conflict("profile_is_default", "Make another profile the default before deleting this one");
      await c.query("DELETE FROM call_permission_profiles WHERE id = $1", [id]);
      await audit(c, req.params.tid, actor, "callrules.profile_deleted", `call_profile/${id}`, { name: r.rows[0].name });
    });
    reply.status(204);
  });

  // who has which profile: every extension with its own and effective profile
  api.get<P>(`${base}/assignments`, async (req) => read(req, async (c) => {
    await ensureProfiles(c, req.params.tid);
    const ext = await c.query(
      `SELECT s.username AS extension, s.display_name, e.profile_id AS own_profile_id,
              call_profile_for($1, s.username) AS effective_profile_id
         FROM sip_subscribers s LEFT JOIN extension_call_policy e ON e.subscriber_id = s.id ORDER BY s.username`,
      [req.params.tid],
    );
    const dept = await c.query("SELECT department_id, profile_id, priority FROM department_call_policy ORDER BY priority");
    return { extensions: ext.rows, departments: dept.rows };
  }));
  api.put<{ Params: { tid: string; ext: string } }>(`${base}/assignments/extensions/:ext`, async (req) => {
    const b = parse(ProfileAssign, req.body);
    return write(req, "profiles", async (c, actor) => {
      const s = await c.query("SELECT id FROM sip_subscribers WHERE username = $1", [req.params.ext]);
      if (!s.rowCount) throw notFound("Extension");
      if (b.profile_id) {
        await c.query(
          `INSERT INTO extension_call_policy (subscriber_id, tenant_id, profile_id) VALUES ($1, $2, $3)
           ON CONFLICT (subscriber_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, updated_at = now()`,
          [s.rows[0].id, req.params.tid, b.profile_id],
        );
      } else {
        await c.query("DELETE FROM extension_call_policy WHERE subscriber_id = $1", [s.rows[0].id]);
      }
      await audit(c, req.params.tid, actor, "callrules.profile_assigned", `extension/${req.params.ext}`, { profile_id: b.profile_id });
      return { extension: req.params.ext, profile_id: b.profile_id };
    });
  });
  api.put<P>(`${base}/assignments/departments/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Department");
    const b = parse(DeptAssign, req.body);
    return write(req, "profiles", async (c, actor) => {
      if (b.profile_id) {
        await c.query(
          `INSERT INTO department_call_policy (department_id, tenant_id, profile_id, priority) VALUES ($1, $2, $3, $4)
           ON CONFLICT (department_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, priority = EXCLUDED.priority, updated_at = now()`,
          [id, req.params.tid, b.profile_id, b.priority],
        );
      } else {
        await c.query("DELETE FROM department_call_policy WHERE department_id = $1", [id]);
      }
      await audit(c, req.params.tid, actor, "callrules.profile_assigned", `department/${id}`, { profile_id: b.profile_id });
      return { department_id: id, profile_id: b.profile_id, priority: b.priority };
    });
  });

  // ---- rates ------------------------------------------------------------------------------------
  const TABLE_SELECT = `SELECT t.*, (SELECT count(*)::int FROM rates r WHERE r.rate_table_id = t.id) AS rate_count,
      coalesce((SELECT json_agg(tr.trunk_id) FROM trunk_rates tr WHERE tr.rate_table_id = t.id), '[]') AS trunk_ids
    FROM rate_tables t`;
  api.get<P>(`${base}/rate-tables`, async (req) => read(req, async (c) => ({ items: (await c.query(`${TABLE_SELECT} ORDER BY t.is_default DESC, t.name`)).rows })));
  api.post<P>(`${base}/rate-tables`, async (req, reply) => {
    const b = parse(NewRateTable, req.body);
    const row = await write(req, "rates", async (c, actor) => {
      const first = !(await c.query("SELECT 1 FROM rate_tables LIMIT 1")).rowCount;
      if (b.is_default) await c.query("UPDATE rate_tables SET is_default = false WHERE is_default");
      const r = await c.query("INSERT INTO rate_tables (tenant_id, name, currency, is_default, description) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [req.params.tid, b.name, b.currency, b.is_default || first, b.description ?? null]);
      await audit(c, req.params.tid, actor, "callrules.rate_table_created", `rate_table/${r.rows[0].id}`, { name: b.name });
      return (await c.query(`${TABLE_SELECT} WHERE t.id = $1`, [r.rows[0].id])).rows[0];
    }, false);
    reply.status(201);
    return row;
  });
  api.patch<P>(`${base}/rate-tables/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    const b = parse(EditRateTable, req.body);
    return write(req, "rates", async (c, actor) => {
      if (b.is_default) await c.query("UPDATE rate_tables SET is_default = false WHERE is_default AND id <> $1", [id]);
      const { s, v } = sets(b, ["name", "currency", "is_default", "description"]);
      const r = await c.query(`UPDATE rate_tables SET ${[...s, "updated_at = now()"].join(", ")} WHERE id = $1`, [id, ...v]);
      if (!r.rowCount) throw notFound("Rate table");
      await audit(c, req.params.tid, actor, "callrules.rate_table_updated", `rate_table/${id}`, { fields: Object.keys(b) });
      return (await c.query(`${TABLE_SELECT} WHERE t.id = $1`, [id])).rows[0];
    }, false);
  });
  api.delete<P>(`${base}/rate-tables/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    await write(req, "rates", async (c, actor) => {
      const r = await c.query("DELETE FROM rate_tables WHERE id = $1 RETURNING name", [id]);
      if (!r.rowCount) throw notFound("Rate table");
      await audit(c, req.params.tid, actor, "callrules.rate_table_deleted", `rate_table/${id}`, { name: r.rows[0].name });
    }, false);
    reply.status(204);
  });
  api.get<P>(`${base}/rate-tables/:id/rates`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    return read(req, async (c) => ({ items: (await c.query("SELECT * FROM rates WHERE rate_table_id = $1 ORDER BY prefix", [id])).rows }));
  });
  api.get<P>(`${base}/rate-tables/:id/rates.csv`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    const rows = await read(req, async (c) => (await c.query("SELECT * FROM rates WHERE rate_table_id = $1 ORDER BY prefix", [id])).rows);
    const q = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const csv = ["prefix,description,per_minute,connection_fee,first_increment,next_increment,min_seconds",
      ...rows.map((r) => [r.prefix, r.description, r.per_minute, r.connection_fee, r.first_increment, r.next_increment, r.min_seconds].map(q).join(","))].join("\n");
    reply.type("text/csv").header("content-disposition", 'attachment; filename="rates.csv"');
    return `${csv}\n`;
  });
  const upsertRate = (c: Tx, tid: string, tableId: string, r: z.infer<typeof RateBody>) => c.query(
    `INSERT INTO rates (tenant_id, rate_table_id, prefix, description, per_minute, connection_fee, first_increment, next_increment, min_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (rate_table_id, prefix) ${r.create_only ? "DO NOTHING" : `DO UPDATE SET description = EXCLUDED.description, per_minute = EXCLUDED.per_minute,
       connection_fee = EXCLUDED.connection_fee, first_increment = EXCLUDED.first_increment, next_increment = EXCLUDED.next_increment,
       min_seconds = EXCLUDED.min_seconds`}
     RETURNING *`,
    [tid, tableId, r.prefix, r.description ?? null, r.per_minute, r.connection_fee, r.first_increment, r.next_increment, r.min_seconds],
  );
  api.post<P>(`${base}/rate-tables/:id/rates`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    const b = parse(RateBody, req.body);
    const row = await write(req, "rates", async (c, actor) => {
      if (!(await c.query("SELECT 1 FROM rate_tables WHERE id = $1", [id])).rowCount) throw notFound("Rate table");
      const r = await upsertRate(c, req.params.tid, id, b);
      if (!r.rowCount) throw badRequest("This rate already exists. Refresh the rate table.");
      await audit(c, req.params.tid, actor, "callrules.rate_set", `rate_table/${id}`, { prefix: b.prefix });
      return r.rows[0];
    }, false);
    reply.status(201);
    return row;
  });
  api.delete<{ Params: { tid: string; id: string; rid: string } }>(`${base}/rate-tables/:id/rates/:rid`, async (req, reply) => {
    const { id, rid } = req.params;
    if (!isUuid(id) || !isUuid(rid)) throw notFound("Rate");
    await write(req, "rates", async (c, actor) => {
      const r = await c.query("DELETE FROM rates WHERE id = $1 AND rate_table_id = $2 RETURNING prefix", [rid, id]);
      if (!r.rowCount) throw notFound("Rate");
      await audit(c, req.params.tid, actor, "callrules.rate_removed", `rate_table/${id}`, { prefix: r.rows[0].prefix });
    }, false);
    reply.status(204);
  });
  api.post<P>(`${base}/rate-tables/:id/import`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Rate table");
    const b = parse(RatesImport, req.body);
    const { rows, errors } = parseRatesCsv(b.csv);
    if (errors.length) throw new Problem(422, "csv_invalid", "Some lines need attention", `${errors.length} line(s) could not be read`,
      errors.slice(0, 50).map((e) => ({ field: `line.${e.line}`, message: e.message })));
    return write(req, "rates", async (c, actor) => {
      if (!(await c.query("SELECT 1 FROM rate_tables WHERE id = $1", [id])).rowCount) throw notFound("Rate table");
      if (b.replace) await c.query("DELETE FROM rates WHERE rate_table_id = $1", [id]);
      for (const r of rows) await upsertRate(c, req.params.tid, id, r);
      await audit(c, req.params.tid, actor, "callrules.rates_imported", `rate_table/${id}`, { rows: rows.length, replace: b.replace });
      return { imported: rows.length, replaced: b.replace };
    }, false);
  });
  api.put<P>(`${base}/trunk-rates/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Trunk");
    const b = parse(TrunkRate, req.body);
    return write(req, "rates", async (c, actor) => {
      if (!(await c.query("SELECT 1 FROM sip_trunks WHERE id = $1", [id])).rowCount) throw notFound("Trunk");
      if (b.rate_table_id) {
        await c.query(`INSERT INTO trunk_rates (trunk_id, tenant_id, rate_table_id) VALUES ($1, $2, $3)
                       ON CONFLICT (trunk_id) DO UPDATE SET rate_table_id = EXCLUDED.rate_table_id`, [id, req.params.tid, b.rate_table_id]);
      } else {
        await c.query("DELETE FROM trunk_rates WHERE trunk_id = $1", [id]);
      }
      await audit(c, req.params.tid, actor, "callrules.trunk_rate_set", `sip_trunk/${id}`, { rate_table_id: b.rate_table_id });
      return { trunk_id: id, rate_table_id: b.rate_table_id };
    }, false);
  });
  api.post<P>(`${base}/reprice`, async (req) => {
    const b = parse(z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }), req.body);
    return write(req, "rates", async (c, actor) => {
      const n = (await c.query("SELECT call_reprice($1, $2, $3) AS n", [req.params.tid, b.from, b.to])).rows[0].n as number;
      await audit(c, req.params.tid, actor, "callrules.repriced", "call_charges", { ...b, calls: n });
      return { priced: n };
    }, false);
  });

  // ---- quotas -----------------------------------------------------------------------------------
  const quotaSubject = async (c: Tx, b: { subject_type?: string; subject_id?: string }) => {
    if (b.subject_type === "company") b.subject_id = "";
    if (b.subject_type === "extension" && b.subject_id && !(await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [b.subject_id])).rowCount) {
      throw badRequest(`There is no extension ${b.subject_id}`, [{ field: "subject_id", message: `There is no extension ${b.subject_id}` }]);
    }
  };
  api.get<P>(`${base}/quotas`, async (req) => readCalls(req, async (c, only) => {
    const tz = (await c.query("SELECT time_zone FROM tenant_call_settings")).rows[0]?.time_zone ?? "Asia/Dubai";
    const r = await c.query(
      `SELECT q.*, u.cost AS used_cost, u.seconds AS used_seconds
         FROM call_quotas q
         LEFT JOIN LATERAL (
           SELECT coalesce(sum(cost), 0) AS cost, coalesce(sum(seconds), 0)::bigint AS seconds FROM call_usage x
            WHERE x.subject_type = q.subject_type AND x.subject_id = q.subject_id AND x.period = q.period
              AND x.period_start = CASE q.period WHEN 'day' THEN (now() AT TIME ZONE $1)::date
                                                ELSE date_trunc('month', now() AT TIME ZONE $1)::date END
              AND (cardinality(q.classes) = 0 OR x.call_class = ANY (q.classes))) u ON true
        WHERE ${ownSubject("q", "$2")}
        ORDER BY q.subject_type, q.name`,
      [tz, only],
    );
    return { items: r.rows };
  }));
  api.post<P>(`${base}/quotas`, async (req, reply) => {
    const b = parse(NewQuota, req.body);
    const row = await write(req, "quotas", async (c, actor) => {
      await quotaSubject(c, b);
      const r = await c.query(
        `INSERT INTO call_quotas (tenant_id, name, enabled, subject_type, subject_id, period, max_cost, max_minutes, classes, warn_percent, action)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [req.params.tid, b.name, b.enabled, b.subject_type, b.subject_id, b.period, b.max_cost ?? null, b.max_minutes ?? null, b.classes, b.warn_percent, b.action],
      );
      await audit(c, req.params.tid, actor, "callrules.quota_created", `call_quota/${r.rows[0].id}`, { name: b.name });
      return r.rows[0];
    }, false);
    reply.status(201);
    return row;
  });
  api.patch<P>(`${base}/quotas/:id`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Quota");
    const b = parse(EditQuota, req.body);
    return write(req, "quotas", async (c, actor) => {
      await quotaSubject(c, b);
      const { s, v } = sets(b, ["name", "enabled", "subject_type", "subject_id", "period", "max_cost", "max_minutes", "classes", "warn_percent", "action"]);
      const r = await c.query(`UPDATE call_quotas SET ${[...s, "updated_at = now()"].join(", ")} WHERE id = $1 RETURNING *`, [id, ...v]);
      if (!r.rowCount) throw notFound("Quota");
      await audit(c, req.params.tid, actor, "callrules.quota_updated", `call_quota/${id}`, { fields: Object.keys(b) });
      return r.rows[0];
    }, false);
  });
  api.delete<P>(`${base}/quotas/:id`, async (req, reply) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Quota");
    await write(req, "quotas", async (c, actor) => {
      // its active blocks end with it
      await c.query("UPDATE call_policy_blocks SET lifted_at = now(), lifted_by = $2 WHERE quota_id = $1 AND lifted_at IS NULL", [id, actor]);
      const r = await c.query("DELETE FROM call_quotas WHERE id = $1 RETURNING name", [id]);
      if (!r.rowCount) throw notFound("Quota");
      await audit(c, req.params.tid, actor, "callrules.quota_deleted", `call_quota/${id}`, { name: r.rows[0].name });
    });
    reply.status(204);
  });

  // ---- blocks and alerts ------------------------------------------------------------------------
  api.get<P>(`${base}/blocks`, async (req) => readCalls(req, async (c, only) => ({
    items: (await c.query(
      `SELECT b.*, q.name AS quota_name, (b.lifted_at IS NULL AND (b.until IS NULL OR b.until > now())) AS active
         FROM call_policy_blocks b LEFT JOIN call_quotas q ON q.id = b.quota_id
        WHERE (b.created_at > now() - interval '90 days' OR (b.lifted_at IS NULL AND (b.until IS NULL OR b.until > now())))
          AND ${ownSubject("b", "$1")}
        ORDER BY active DESC, b.created_at DESC LIMIT 200`, [only])).rows,
  })));
  api.post<P>(`${base}/blocks`, async (req, reply) => {
    const b = parse(BlockBody, req.body);
    const row = await write(req, "blocks", async (c, actor) => {
      await quotaSubject(c, b);
      const r = await c.query(
        `INSERT INTO call_policy_blocks (tenant_id, subject_type, subject_id, classes, reason, message, until)
         VALUES ($1, $2, $3, $4, 'manual', $5, $6) RETURNING *`,
        [req.params.tid, b.subject_type, b.subject_id, b.classes, b.message, b.until ?? null],
      );
      await audit(c, req.params.tid, actor, "callrules.blocked", `call_block/${r.rows[0].id}`, b);
      return r.rows[0];
    });
    reply.status(201);
    return row;
  });
  api.post<P>(`${base}/blocks/:id/lift`, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Block");
    return write(req, "blocks", async (c, actor) => {
      const r = await c.query("UPDATE call_policy_blocks SET lifted_at = now(), lifted_by = $2 WHERE id = $1 AND lifted_at IS NULL RETURNING *", [id, actor]);
      if (!r.rowCount) throw notFound("Active block");
      const blk = r.rows[0];
      await c.query(
        `INSERT INTO call_policy_alerts (tenant_id, kind, subject_type, subject_id, quota_id, dedupe_key, message, notified_at)
         VALUES ($1, 'unblocked', $2, $3, $4, $5, $6, now()) ON CONFLICT DO NOTHING`,
        [req.params.tid, blk.subject_type, blk.subject_id, blk.quota_id, id, `Block lifted: ${blk.message}`.slice(0, 500)],
      );
      await audit(c, req.params.tid, actor, "callrules.unblocked", `call_block/${id}`, { message: blk.message });
      return blk;
    });
  });
  api.get<P>(`${base}/alerts`, async (req) => readCalls(req, async (c, only) => ({
    items: (await c.query(`SELECT a.* FROM call_policy_alerts a WHERE ${ownSubject("a", "$1")} ORDER BY a.created_at DESC LIMIT 200`, [only])).rows,
    unacknowledged: (await c.query(`SELECT count(*)::int AS n FROM call_policy_alerts a WHERE a.acknowledged_at IS NULL AND ${ownSubject("a", "$1")}`, [only])).rows[0].n,
  })));
  api.post<P>(`${base}/alerts/ack`, async (req) => {
    const b = parse(z.object({ ids: z.array(uuid("alert")).max(500).optional() }), req.body);
    return write(req, "alerts", async (c, actor) => {
      const r = await c.query(
        `UPDATE call_policy_alerts SET acknowledged_at = now(), acknowledged_by = $1
          WHERE acknowledged_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY ($2))`,
        [actor, b.ids ?? null],
      );
      return { acknowledged: r.rowCount };
    }, false);
  });

  // ---- usage and reports ------------------------------------------------------------------------
  api.get<P>(`${base}/usage`, async (req) => readCalls(req, async (c, only) => {
    const q = parse(PeriodQuery, req.query);
    const tz = (await c.query("SELECT time_zone, currency FROM tenant_call_settings")).rows[0] ?? { time_zone: "Asia/Dubai", currency: "AED" };
    const start = q.date
      ? (q.period === "month" ? `${q.date.slice(0, 7)}-01` : q.date)
      : (await c.query(q.period === "day" ? "SELECT (now() AT TIME ZONE $1)::date::text AS d" : "SELECT date_trunc('month', now() AT TIME ZONE $1)::date::text AS d", [tz.time_zone])).rows[0].d;
    const rows = (await c.query(
      `SELECT u.subject_type, u.subject_id, u.call_class, u.calls, u.seconds, u.cost FROM call_usage u
        WHERE u.period = $1 AND u.period_start = $2::date AND ${ownSubject("u", "$3")} ORDER BY u.subject_type, u.subject_id, u.call_class`,
      [q.period, start, only],
    )).rows;
    return { period: q.period, period_start: start, time_zone: tz.time_zone, currency: tz.currency, rows };
  }));
  const ReportQuery = z.object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    group_by: z.enum(["extension", "class", "trunk", "destination", "day"]).default("extension"),
  });
  api.get<P>(`${base}/report`, async (req) => readCalls(req, async (c, only) => {
    const q = parse(ReportQuery, req.query);
    const tz = (await c.query("SELECT time_zone FROM tenant_call_settings")).rows[0]?.time_zone ?? "Asia/Dubai";
    const key = {
      extension: "coalesce(ch.extension, '(forwarded)')",
      class: "ch.call_class",
      trunk: "coalesce(t.name, '(unknown)')",
      // the destination country or area: the rate's prefix, else the first 4 characters
      destination: "coalesce(ch.rate_prefix, left(ch.dialed_e164, 4))",
      day: "to_char(ch.start_stamp AT TIME ZONE $4, 'YYYY-MM-DD')",
    }[q.group_by];
    const r = await c.query(
      `SELECT ${key} AS key, count(*)::int AS calls, sum(ch.billsec)::bigint AS seconds, sum(ch.billed_seconds)::bigint AS billed_seconds,
              coalesce(sum(ch.cost), 0) AS cost, count(*) FILTER (WHERE ch.cost IS NULL)::int AS unrated, min(ch.currency) AS currency
         FROM call_charges ch LEFT JOIN sip_trunks t ON t.id = ch.trunk_id
        WHERE ch.start_stamp >= $1 AND ch.start_stamp < $2 AND ($3::text[] IS NULL OR ch.extension = ANY ($3))
        GROUP BY 1 ORDER BY ${q.group_by === "day" ? "1" : "cost DESC, calls DESC"} LIMIT 500`,
      q.group_by === "day" ? [q.from, q.to, only, tz] : [q.from, q.to, only],
    );
    const denied = await c.query(
      `SELECT route_tag AS reason, count(*)::int AS calls FROM cdrs
        WHERE start_stamp >= $1 AND start_stamp < $2 AND route_tag LIKE 'denied%'
          AND ($3::text[] IS NULL OR coalesce(caller_extension, caller_id_number) = ANY ($3)) GROUP BY 1 ORDER BY 2 DESC`,
      [q.from, q.to, only],
    );
    return { group_by: q.group_by, rows: r.rows, denied: denied.rows };
  }));
  api.get<P>(`${base}/charges`, async (req) => readCalls(req, async (c, only) => {
    const q = parse(z.object({ extension: z.string().regex(/^[0-9]{2,6}$/).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    const r = await c.query(
      `SELECT ch.cdr_id, ch.call_uuid, ch.start_stamp, ch.extension, ch.dialed_e164, ch.call_class, t.name AS trunk_name, ch.rate_prefix,
              ch.billsec, ch.billed_seconds, ch.cost, ch.currency
         FROM call_charges ch LEFT JOIN sip_trunks t ON t.id = ch.trunk_id
        WHERE ($1::text IS NULL OR ch.extension = $1) AND ($3::text[] IS NULL OR ch.extension = ANY ($3))
        ORDER BY ch.start_stamp DESC LIMIT $2`,
      [q.extension ?? null, q.limit, only],
    );
    return { items: r.rows };
  }));

  // ---- test a number ----------------------------------------------------------------------------
  api.post<P>(`${base}/test`, async (req) => {
    const b = parse(TestBody, req.body);
    return read(req, async (c) => (await c.query("SELECT call_policy_check($1, $2, $3) AS r", [req.params.tid, b.extension ?? null, b.number])).rows[0].r);
  });
}
