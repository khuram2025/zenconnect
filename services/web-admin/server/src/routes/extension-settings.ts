import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound, Problem } from "../lib/problem.js";
import type { Tx } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { DAYS, evaluate, type ScheduleDoc } from "../lib/schedule.js";

/**
 * Call handling per extension (migration 023, docs/user-settings.md): ring time, call waiting,
 * status, forwarding rules per status, voicemail options and a few restrictions. web-admin stores
 * and validates them; the phone system builds the dial plan from them on pbx.extension.updated.
 */

type P = { Params: { tid: string; id: string } };

export const STATUSES = ["available", "away", "dnd", "out_of_office", "lunch", "business_trip"] as const;
type Status = (typeof STATUSES)[number];
/**
 * 063: lunch and business_trip. Without a rule (or greeting) of their own they act as the status they
 * are based on: forwarding.lunch is merged over the extension's available rule, business_trip over
 * out_of_office. An unpinned rule equal to what it would inherit is not kept, so a company that never
 * gives anyone these statuses keeps the same stored settings and dial plan.
 */
export const STATUS_BASE = { lunch: "available", business_trip: "out_of_office" } as const;
type ExtraStatus = keyof typeof STATUS_BASE;
const EXTRA_STATUSES = Object.keys(STATUS_BASE) as ExtraStatus[];
const BASE_STATUSES = STATUSES.filter((x) => !(x in STATUS_BASE)) as Status[];
export const CASES = ["no_answer", "busy", "offline"] as const;
export const DEST_TYPES = ["voicemail", "extension", "mobile", "external", "queue", "ivr", "busy"] as const;
type DestType = (typeof DEST_TYPES)[number];

const VALUE_RULE: Record<DestType, { re: RegExp | null; message: string }> = {
  voicemail: { re: /^[0-9]{3,6}$/, message: "An extension number" }, // optional: another box
  extension: { re: /^[0-9]{3,6}$/, message: "An extension number" },
  mobile: { re: null, message: "" },
  external: { re: /^\+?[0-9]{3,15}$/, message: "A phone number, e.g. +966501234567" },
  queue: { re: /^[0-9]{3,6}$/, message: "A queue number" },
  ivr: { re: /^[A-Za-z0-9_-]{1,64}$/, message: "An IVR" },
  busy: { re: null, message: "" },
};
const NEEDS_VALUE = new Set<DestType>(["extension", "external", "queue", "ivr"]);

const BaseDest = z.object({ type: z.enum(DEST_TYPES), value: z.string().trim().max(64).optional() });
const Dest = BaseDest.extend({ internal: BaseDest.nullable().optional() });
const StatusRule = z.object({
  independent: z.literal(true).optional(),
  ring: z.boolean().optional(),
  no_answer: Dest.optional(),
  busy: Dest.optional(),
  offline: Dest.optional(),
  log_out_queues: z.boolean().optional(),
  ring_groups: z.boolean().optional(),
});
const Forwarding = z.object(Object.fromEntries(STATUSES.map((s) => [s, StatusRule.optional()])) as Record<(typeof STATUSES)[number], z.ZodOptional<typeof StatusRule>>);

const HHMM = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$/, "HH:MM");
const Window = z.object({ days: z.array(z.enum(DAYS as [string, ...string[]])).min(1).max(7), open: HHMM, close: HHMM })
  .refine((w) => w.close === "00:00" || w.close === "24:00" || w.close > w.open, { message: "Closes before it opens", path: ["close"] });
function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz);
  } catch {
    return false;
  }
}

const EditSettings = z.object({
  ring_seconds: z.number().int().min(5).max(120).optional(),
  call_waiting: z.boolean().optional(),
  manual_status: z.enum(["auto", ...STATUSES]).optional(),
  status_until: z.iso.datetime({ offset: true }).nullable().optional(),
  forwarding: Forwarding.optional(),
  voicemail_enabled: z.boolean().optional(),
  voicemail_email: z.enum(["off", "notify", "attach", "attach_delete"]).optional(),
  voicemail_play_caller_id: z.boolean().optional(),
  apps_allowed: z.boolean().optional(),
  external_calls: z.boolean().optional(),
  missed_call_email: z.boolean().optional(),
  hidden: z.boolean().optional(),
  hours_mode: z.enum(["none", "company", "own"]).optional(),
  schedule_id: z.uuid().nullable().optional(),
  own_hours: z.array(Window).max(28).optional(),
  own_timezone: z.string().trim().max(64).refine(validZone, "Unknown time zone").nullable().optional(),
  after_hours_status: z.enum(["away", "dnd", "out_of_office"]).optional(),
  block_outbound_after_hours: z.boolean().optional(),
  // Voicemail PIN: digits, never returned; null removes it.
  vm_pin: z.string().regex(/^[0-9]{4,10}$/, "4 to 10 digits").nullable().optional(),
});
type Edit = z.infer<typeof EditSettings>;
type DestT = z.infer<typeof Dest>;

/** What each status does when nobody has set it: available and away ring, DND and out of office go to
 * voicemail; lunch as available, business trip as out of office. */
export function defaultForwarding() {
  const vm = { type: "voicemail" as const };
  const out: Record<string, any> = Object.fromEntries(
    BASE_STATUSES.map((s) => [s, {
      ring: s === "available" || s === "away",
      no_answer: vm, busy: vm, offline: vm,
      log_out_queues: s !== "available",
      ring_groups: s === "available",
    }]),
  );
  for (const x of EXTRA_STATUSES) out[x] = { ...out[STATUS_BASE[x]] };
  return out;
}

export const DEFAULTS = {
  ring_seconds: 30, call_waiting: true, manual_status: "auto", status_until: null,
  voicemail_enabled: true, voicemail_email: "off", voicemail_play_caller_id: true,
  apps_allowed: true, external_calls: true, missed_call_email: false, hidden: false, version: 0,
  hours_mode: "none", schedule_id: null, own_hours: [] as unknown[], own_timezone: null,
  after_hours_status: "out_of_office", block_outbound_after_hours: false,
};
/** Columns added by migration 025, written after the main upsert. */
const HOURS_KEYS = ["hours_mode", "schedule_id", "own_hours", "own_timezone", "after_hours_status", "block_outbound_after_hours"] as const;

/** Stored rules over the defaults, status by status and case by case. */
export function mergeForwarding(stored: Record<string, any> | null | undefined) {
  const base = defaultForwarding() as Record<string, any>;
  for (const s of BASE_STATUSES) if (stored?.[s]) base[s] = { ...base[s], ...stored[s] };
  for (const x of EXTRA_STATUSES) base[x] = { ...base[STATUS_BASE[x]], ...(stored?.[x] ?? {}) };
  return base;
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).filter((k) => (v as any)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon((v as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Drops lunch / business_trip rules that add nothing to the rule they inherit (an empty object = "same as"). */
export function pruneForwarding(f: Record<string, any>) {
  const out = { ...f };
  for (const x of EXTRA_STATUSES) {
    if (!out[x]) continue;
    // Snapshots stay independent even if both statuses happen to match today.
    if (out[x].independent === true) {
      out[x] = mergeForwarding(out)[x];
      continue;
    }
    const inherited = mergeForwarding({ ...out, [x]: undefined })[x];
    if (canon({ ...inherited, ...out[x] }) === canon(inherited)) delete out[x];
  }
  return out;
}

/** Which of lunch / business_trip have a rule of their own (else they follow available / out of office). */
export function ownRules(stored: Record<string, any> | null | undefined) {
  const kept = pruneForwarding(stored ?? {});
  return Object.fromEntries(EXTRA_STATUSES.map((x) => [x, !!kept[x]]));
}

/** Checks values and that targets exist; returns field errors with paths like forwarding.away.no_answer.value. */
async function checkForwarding(c: Tx, f: NonNullable<Edit["forwarding"]>, mobile: string | null) {
  const errors: Array<{ field: string; message: string }> = [];
  const exts = new Set<string>();
  const check = (d: Omit<DestT, "internal">, path: string) => {
    const rule = VALUE_RULE[d.type];
    if (NEEDS_VALUE.has(d.type) && !d.value) return errors.push({ field: `${path}.value`, message: "Required" });
    if (d.value && rule.re && !rule.re.test(d.value)) return errors.push({ field: `${path}.value`, message: rule.message });
    if (d.value && !rule.re) return errors.push({ field: `${path}.value`, message: "Not used for this destination" });
    if (d.type === "mobile" && !mobile) return errors.push({ field: path, message: "Add a mobile number to the user first" });
    if ((d.type === "extension" || (d.type === "voicemail" && d.value)) && d.value) exts.add(d.value);
  };
  for (const s of STATUSES) {
    for (const k of CASES) {
      const d = f[s]?.[k];
      if (!d) continue;
      check(d, `forwarding.${s}.${k}`);
      if (d.internal) check(d.internal, `forwarding.${s}.${k}.internal`);
    }
  }
  if (exts.size) {
    const r = await c.query("SELECT username FROM sip_subscribers WHERE username = ANY($1)", [[...exts]]);
    const found = new Set(r.rows.map((x) => x.username));
    for (const e of exts) if (!found.has(e)) errors.push({ field: "forwarding", message: `Extension ${e} does not exist` });
  }
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function checkHours(c: Tx, next: Record<string, any>) {
  if (next.hours_mode === "company") {
    if (!next.schedule_id) throw badRequest("Pick the business hours to follow", [{ field: "schedule_id", message: "Required" }]);
    const r = await c.query("SELECT 1 FROM ivr_schedules WHERE id = $1", [next.schedule_id]);
    if (!r.rowCount) throw badRequest("Business hours not found", [{ field: "schedule_id", message: "Not found" }]);
  }
  if (next.hours_mode === "own" && !(next.own_hours ?? []).length) {
    throw badRequest("Add at least one working-hours window", [{ field: "own_hours", message: "Required" }]);
  }
}

/** Where a call would go now (or at `at`), and why. Same precedence the phone system uses. */
export async function preview(c: Tx, row: Record<string, any>, settings: Record<string, any>, q: { at: Date; caller: "internal" | "external"; outcome: "no_answer" | "busy" | "offline" }) {
  const steps: string[] = [];
  let status: string = "available";
  let reason = "No status set and inside office hours";
  const manualLive = settings.manual_status !== "auto" && (!settings.status_until || q.at < new Date(settings.status_until));
  let afterHours = false;
  let hoursState: string | null = null;
  if (settings.hours_mode === "company" && settings.schedule_id) {
    const r = await c.query("SELECT name, timezone, weekly, holidays, override FROM ivr_schedules WHERE id = $1", [settings.schedule_id]);
    if (r.rows[0]) {
      hoursState = evaluate(r.rows[0] as ScheduleDoc, q.at);
      afterHours = hoursState !== "open";
      if (afterHours) reason = `Outside \u201c${r.rows[0].name}\u201d (${hoursState === "holiday" ? "holiday" : "closed"})`;
    }
  } else if (settings.hours_mode === "own") {
    hoursState = evaluate({ timezone: settings.own_timezone ?? row.user_time_zone ?? "UTC", weekly: settings.own_hours ?? [] }, q.at);
    afterHours = hoursState !== "open";
    if (afterHours) reason = "Outside their own working hours";
  }
  let chat: string | null = null;
  if (row.user_id) {
    const r = await c.query("SELECT status, status_until FROM collab_profiles WHERE user_id = $1", [row.user_id]);
    const p = r.rows[0];
    if (p && (!p.status_until || q.at < new Date(p.status_until))) chat = p.status;
  }
  if (manualLive) {
    status = settings.manual_status;
    reason = settings.status_until ? `Set on the extension until ${new Date(settings.status_until).toISOString()}` : "Set on the extension";
  } else if (chat === "dnd" || chat === "away") {
    status = chat;
    reason = "Their team chat status";
  } else if (afterHours) {
    status = settings.after_hours_status;
  }
  steps.push(`Status: ${status.replace(/_/g, " ")} (${reason})`);
  const rule = (settings.forwarding ?? defaultForwarding())[status];
  const rings = !!rule.ring;
  let d = rings ? rule[q.outcome] : rule.no_answer;
  if (rings) {
    steps.push(q.outcome === "offline" ? "No phone or app is signed in" : q.outcome === "busy" ? "They are on another call" : `Rings their phones for ${settings.ring_seconds} seconds, no answer`);
  } else {
    steps.push("Phones don't ring in this status");
  }
  if (q.caller === "internal" && d?.internal) {
    d = d.internal;
    steps.push("Internal callers have their own rule");
  }
  const { internal: _i, ...destination } = d ?? { type: "voicemail" };
  void _i;
  if (destination.type === "voicemail" && settings.voicemail_enabled === false) {
    steps.push("Voicemail is off, so the call ends with a busy tone");
    return { status, reason, rings, ring_seconds: settings.ring_seconds, destination: { type: "busy" }, steps, office_hours: hoursState };
  }
  return { status, reason, rings, ring_seconds: settings.ring_seconds, destination, steps, office_hours: hoursState };
}

async function load(c: Tx, id: string) {
  const r = await c.query(
    `SELECT s.id::text, s.username AS extension, s.domain, u.id AS user_id, u.mobile, u.time_zone AS user_time_zone,
            e.hours_mode, e.schedule_id, e.own_hours, e.own_timezone, e.after_hours_status, e.block_outbound_after_hours,
            e.ring_seconds, e.call_waiting, e.manual_status, e.status_until, e.forwarding,
            e.voicemail_enabled, e.voicemail_email, e.voicemail_play_caller_id, e.apps_allowed,
            e.external_calls, e.missed_call_email, e.hidden, e.version, e.updated_at,
            e.vm_pin IS NOT NULL AS has_vm_pin, coalesce(e.greetings_version, 0) AS greetings_version
       FROM sip_subscribers s
       LEFT JOIN extension_settings e ON e.subscriber_id = s.id
       LEFT JOIN web_users u ON u.sip_subscriber_id = s.id
      WHERE s.id = $1`,
    [id],
  );
  return r.rows[0] as Record<string, any> | undefined;
}

function view(row: Record<string, any>) {
  const out: Record<string, unknown> = { extension_id: row.id, extension: row.extension, user_id: row.user_id ?? null, has_mobile: !!row.mobile };
  for (const [k, v] of Object.entries(DEFAULTS)) out[k] = row[k] ?? v;
  out.forwarding = mergeForwarding(row.forwarding);
  out.forwarding_own = ownRules(row.forwarding);
  out.updated_at = row.updated_at ?? null;
  out.has_vm_pin = !!row.has_vm_pin;
  out.greetings_version = row.greetings_version ?? 0;
  return out;
}

/** What each copy section carries. Status, PIN and greetings are personal and never copied. */
export const COPY_SECTIONS = {
  call_handling: ["ring_seconds", "call_waiting", "forwarding"],
  voicemail: ["voicemail_enabled", "voicemail_email", "voicemail_play_caller_id"],
  office_hours: ["hours_mode", "schedule_id", "own_hours", "own_timezone", "after_hours_status", "block_outbound_after_hours"],
  options: ["apps_allowed", "external_calls", "missed_call_email", "hidden"],
} as const;
const COPY_SECTION_NAMES = Object.keys(COPY_SECTIONS) as [keyof typeof COPY_SECTIONS, ...(keyof typeof COPY_SECTIONS)[]];

/** Validates and stores settings for one extension inside a tenant transaction; returns the stored row. */
async function saveSettings(c: Tx, tid: string, actorId: string, id: string, b: Edit,
  action = "pbx.extension_settings_updated", extra: Record<string, unknown> = {}) {
  const cur = await load(c, id);
  if (!cur) throw notFound("Extension");
  if (b.forwarding) await checkForwarding(c, b.forwarding, cur.mobile ?? null);
  const next: Record<string, any> = {};
  for (const k of Object.keys(DEFAULTS)) if (k !== "version") next[k] = (b as any)[k] !== undefined ? (b as any)[k] : cur[k] ?? (DEFAULTS as any)[k];
  // Rules sent replace the stored ones status by status; statuses not sent stay.
  const forwarding = pruneForwarding({ ...(cur.forwarding ?? {}), ...(b.forwarding ?? {}) });
  if (next.manual_status === "auto") next.status_until = null;
  await c.query(
    `INSERT INTO extension_settings (subscriber_id, tenant_id, ring_seconds, call_waiting, manual_status, status_until, forwarding,
                                     voicemail_enabled, voicemail_email, voicemail_play_caller_id, apps_allowed,
                                     external_calls, missed_call_email, hidden)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (subscriber_id) DO UPDATE SET
       ring_seconds = EXCLUDED.ring_seconds, call_waiting = EXCLUDED.call_waiting,
       manual_status = EXCLUDED.manual_status, status_until = EXCLUDED.status_until, forwarding = EXCLUDED.forwarding,
       voicemail_enabled = EXCLUDED.voicemail_enabled, voicemail_email = EXCLUDED.voicemail_email,
       voicemail_play_caller_id = EXCLUDED.voicemail_play_caller_id, apps_allowed = EXCLUDED.apps_allowed,
       external_calls = EXCLUDED.external_calls, missed_call_email = EXCLUDED.missed_call_email, hidden = EXCLUDED.hidden,
       version = extension_settings.version + 1, updated_at = now()`,
    [id, tid, next.ring_seconds, next.call_waiting, next.manual_status, next.status_until, JSON.stringify(forwarding),
     next.voicemail_enabled, next.voicemail_email, next.voicemail_play_caller_id, next.apps_allowed,
     next.external_calls, next.missed_call_email, next.hidden],
  );
  await checkHours(c, next);
  if (next.hours_mode === "own" && !next.own_timezone) next.own_timezone = cur.user_time_zone ?? "UTC";
  await c.query(
    `UPDATE extension_settings SET ${HOURS_KEYS.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE subscriber_id = $1`,
    [id, ...HOURS_KEYS.map((k) => (k === "own_hours" ? JSON.stringify(next[k]) : next[k]))],
  );
  if (b.vm_pin !== undefined) await c.query("UPDATE extension_settings SET vm_pin = $2 WHERE subscriber_id = $1", [id, b.vm_pin]);
  const { vm_pin, ...logged } = b;
  await audit(c, tid, actorId, action, `extension/${cur.extension}`,
    { ...(vm_pin === undefined ? logged : { ...logged, vm_pin: vm_pin === null ? "removed" : "changed" }), ...extra });
  return (await load(c, id))!;
}

async function publishUpdated(ctx: Ctx, tid: string, row: Record<string, any>, actorId: string) {
  const ev = makeEvent({
    tenantId: tid, domain: "pbx", event: "extension.updated", subject: `extension/${row.extension}`,
    data: { extension: row.extension, domain: row.domain, settings_version: row.version, greetings_version: row.greetings_version ?? 0, actor_user_id: actorId },
  });
  await ctx.bus.publish(ev.subject, ev.envelope);
}

export async function extensionSettingsRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P>("/tenants/:tid/extensions/:id/settings", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const row = await ctx.db.tenant(tid, (c) => load(c, id));
    if (!row) throw notFound("Extension");
    return view(row);
  });

  api.put<P>("/tenants/:tid/extensions/:id/settings", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const b = parse(EditSettings, req.body);
    const row = await ctx.db.tenant(tid, (c) => saveSettings(c, tid, principal.id, id, b));
    await publishUpdated(ctx, tid, row, principal.id);
    return view(row);
  });

  // Copy parts of one extension's settings to others (the quick form of a role template).
  // Never copies status, voicemail PIN or greetings. All targets are saved or none.
  api.post<P>("/tenants/:tid/extensions/:id/settings/copy", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const b = parse(z.object({
      to: z.array(z.string().regex(/^\d+$/)).min(1).max(500),
      sections: z.array(z.enum(COPY_SECTION_NAMES)).min(1),
    }), req.body);
    const targets = [...new Set(b.to)].filter((t) => t !== id);
    if (!targets.length) throw badRequest("Pick at least one other extension", [{ field: "to", message: "Required" }]);
    const rows = await ctx.db.tenant(tid, async (c) => {
      const src = await load(c, id);
      if (!src) throw notFound("Extension");
      const from = view(src) as Record<string, any>;
      const edit: Record<string, unknown> = {};
      for (const sec of b.sections) for (const k of COPY_SECTIONS[sec]) edit[k] = from[k];
      const out: Array<Record<string, any>> = [];
      for (const t of targets) {
        const cur = await load(c, t);
        if (!cur) throw badRequest("Extension not found", [{ field: "to", message: `Extension id ${t} not found` }]);
        try {
          out.push(await saveSettings(c, tid, principal.id, t, parse(EditSettings, edit), "pbx.extension_settings_copied",
            { from_extension: src.extension, sections: b.sections }));
        } catch (e) {
          if (e instanceof Problem) {
            throw badRequest(`Extension ${cur.extension}: ${e.errors?.[0]?.message ?? e.message}`,
              [{ field: "to", message: `${cur.extension}: ${(e.errors ?? []).map((x) => x.message).join("; ") || e.message}` }]);
          }
          throw e;
        }
      }
      return out;
    });
    for (const r of rows) await publishUpdated(ctx, tid, r, principal.id);
    return { copied: rows.map((r) => ({ extension_id: r.id, extension: r.extension })), sections: b.sections };
  });

  api.post<P>("/tenants/:tid/extensions/:id/settings/preview", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const b = parse(z.object({
      at: z.iso.datetime({ offset: true }).optional(),
      caller: z.enum(["internal", "external"]).default("external"),
      outcome: z.enum(["no_answer", "busy", "offline"]).default("no_answer"),
      // Unsaved changes to try out; nothing is stored.
      settings: EditSettings.omit({ vm_pin: true }).optional(),
    }), req.body);
    return ctx.db.tenant(tid, async (c) => {
      const row = await load(c, id);
      if (!row) throw notFound("Extension");
      const cur = view(row) as Record<string, any>;
      const draft = { ...cur, ...(b.settings ?? {}) };
      draft.forwarding = mergeForwarding({ ...(row.forwarding ?? {}), ...(b.settings?.forwarding ?? {}) });
      return preview(c, row, draft, { at: b.at ? new Date(b.at) : new Date(), caller: b.caller, outcome: b.outcome });
    });
  });

  // ---------------------------------------------------------------- voicemail greetings

  type G = { Params: { tid: string; id: string; kind: string } };
  const kindOf = (k: string) => {
    if (!(GREETING_KINDS as readonly string[]).includes(k)) throw notFound("Greeting");
    return k;
  };
  /** Bumps greetings_version (creating the settings row if needed) and tells the phone system. */
  const greetingsChanged = async (c: Tx, tid: string, id: string) => {
    const r = await c.query(
      `INSERT INTO extension_settings (subscriber_id, tenant_id, greetings_version) VALUES ($1, $2, 1)
       ON CONFLICT (subscriber_id) DO UPDATE SET greetings_version = extension_settings.greetings_version + 1, updated_at = now()
       RETURNING version, greetings_version`,
      [id, tid],
    );
    return r.rows[0] as { version: number; greetings_version: number };
  };
  const announce = async (tid: string, ext: { extension: string; domain: string }, v: { version: number; greetings_version: number }, actor: string) => {
    const ev = makeEvent({
      tenantId: tid, domain: "pbx", event: "extension.updated", subject: `extension/${ext.extension}`,
      data: { extension: ext.extension, domain: ext.domain, settings_version: v.version, greetings_version: v.greetings_version, actor_user_id: actor },
    });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };
  const extRow = async (c: Tx, id: string) => {
    if (!/^\d+$/.test(id)) throw notFound("Extension");
    const r = await c.query("SELECT id::text, username AS extension, domain FROM sip_subscribers WHERE id = $1", [id]);
    if (!r.rows[0]) throw notFound("Extension");
    return r.rows[0] as { id: string; extension: string; domain: string };
  };

  api.get<P>("/tenants/:tid/extensions/:id/greetings", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const rows = await ctx.db.tenant(tid, async (c) => {
      await extRow(c, id);
      const r = await c.query(
        "SELECT kind, duration_ms, sample_rate, sha256, updated_at FROM voicemail_greetings WHERE subscriber_id = $1 ORDER BY kind",
        [id],
      );
      return r.rows;
    });
    return { items: rows };
  });

  api.get<G>("/tenants/:tid/extensions/:id/greetings/:kind", async (req, reply) => {
    const { tid, id } = req.params;
    const kind = kindOf(req.params.kind);
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const row = await ctx.db.tenant(tid, async (c) => {
      await extRow(c, id);
      const r = await c.query("SELECT audio, sha256 FROM voicemail_greetings WHERE subscriber_id = $1 AND kind = $2", [id, kind]);
      return r.rows[0] as { audio: Buffer; sha256: string } | undefined;
    });
    if (!row) throw notFound("Greeting");
    return reply.type("audio/wav").header("cache-control", "private, no-cache").header("etag", `"${row.sha256}"`).send(row.audio);
  });

  api.put<G>("/tenants/:tid/extensions/:id/greetings/:kind", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const { tid, id } = req.params;
    const kind = kindOf(req.params.kind);
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(z.object({ audio_base64: z.string().min(60).max(7_200_000) }), req.body);
    const audio = Buffer.from(b.audio_base64, "base64");
    const info = wavInfo(audio);
    if (!info) throw badRequest("The recording must be WAV, 16-bit PCM, mono, 8 or 16 kHz, up to 5 MB", [{ field: "audio_base64", message: "Not a supported WAV file" }]);
    const sha256 = createHash("sha256").update(audio).digest("hex");
    const { ext, v, out } = await ctx.db.tenant(tid, async (c) => {
      const ext = await extRow(c, id);
      const r = await c.query(
        `INSERT INTO voicemail_greetings (subscriber_id, tenant_id, kind, audio, sample_rate, duration_ms, sha256, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (subscriber_id, kind) DO UPDATE SET audio = EXCLUDED.audio, sample_rate = EXCLUDED.sample_rate,
           duration_ms = EXCLUDED.duration_ms, sha256 = EXCLUDED.sha256, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING kind, duration_ms, sample_rate, sha256, updated_at`,
        [id, tid, kind, audio, info.sampleRate, info.durationMs, sha256, principal.id],
      );
      const v = await greetingsChanged(c, tid, id);
      await audit(c, tid, principal.id, "pbx.voicemail_greeting_saved", `extension/${ext.extension}`, { kind, duration_ms: info.durationMs, sha256 });
      return { ext, v, out: r.rows[0] };
    });
    await announce(tid, ext, v, principal.id);
    return out;
  });

  api.delete<G>("/tenants/:tid/extensions/:id/greetings/:kind", async (req, reply) => {
    const { tid, id } = req.params;
    const kind = kindOf(req.params.kind);
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const { ext, v } = await ctx.db.tenant(tid, async (c) => {
      const ext = await extRow(c, id);
      const r = await c.query("DELETE FROM voicemail_greetings WHERE subscriber_id = $1 AND kind = $2 RETURNING kind", [id, kind]);
      if (!r.rowCount) throw notFound("Greeting");
      const v = await greetingsChanged(c, tid, id);
      await audit(c, tid, principal.id, "pbx.voicemail_greeting_deleted", `extension/${ext.extension}`, { kind });
      return { ext, v };
    });
    await announce(tid, ext, v, principal.id);
    return reply.status(204).send();
  });
}

export const GREETING_KINDS = ["default", "available", "away", "dnd", "out_of_office", "lunch", "business_trip", "busy"] as const;

/** Format of a WAV the phone system can play directly (16-bit PCM mono, 8 or 16 kHz), or null. */
export function wavInfo(b: Buffer): { sampleRate: number; durationMs: number } | null {
  if (b.length < 44 || b.length > 5 * 1024 * 1024) return null;
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") return null;
  let off = 12;
  let fmt: { channels: number; rate: number; bits: number; format: number } | null = null;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= b.length) {
      fmt = { format: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || (fmt.rate !== 8000 && fmt.rate !== 16000)) return null;
      const bytes = Math.min(size, b.length - body);
      return { sampleRate: fmt.rate, durationMs: Math.round((bytes / 2 / fmt.rate) * 1000) };
    }
    off = body + size + (size % 2);
  }
  return null;
}
