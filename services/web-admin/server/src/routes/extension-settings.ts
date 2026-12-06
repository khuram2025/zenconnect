import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/problem.js";
import type { Tx } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

/**
 * Call handling per extension (migration 023, docs/user-settings.md): ring time, call waiting,
 * status, forwarding rules per status, voicemail options and a few restrictions. web-admin stores
 * and validates them; the phone system builds the dial plan from them on pbx.extension.updated.
 */

type P = { Params: { tid: string; id: string } };

export const STATUSES = ["available", "away", "dnd", "out_of_office"] as const;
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
  ring: z.boolean().optional(),
  no_answer: Dest.optional(),
  busy: Dest.optional(),
  offline: Dest.optional(),
  log_out_queues: z.boolean().optional(),
  ring_groups: z.boolean().optional(),
});
const Forwarding = z.object(Object.fromEntries(STATUSES.map((s) => [s, StatusRule.optional()])) as Record<(typeof STATUSES)[number], z.ZodOptional<typeof StatusRule>>);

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
  // Voicemail PIN: digits, never returned; null removes it.
  vm_pin: z.string().regex(/^[0-9]{4,10}$/, "4 to 10 digits").nullable().optional(),
});
type Edit = z.infer<typeof EditSettings>;
type DestT = z.infer<typeof Dest>;

/** What each status does when nobody has set it: available and away ring, DND and out of office go to voicemail. */
export function defaultForwarding() {
  const vm = { type: "voicemail" as const };
  return Object.fromEntries(
    STATUSES.map((s) => [s, {
      ring: s === "available" || s === "away",
      no_answer: vm, busy: vm, offline: vm,
      log_out_queues: s !== "available",
      ring_groups: s === "available",
    }]),
  );
}

export const DEFAULTS = {
  ring_seconds: 30, call_waiting: true, manual_status: "auto", status_until: null,
  voicemail_enabled: true, voicemail_email: "off", voicemail_play_caller_id: true,
  apps_allowed: true, external_calls: true, missed_call_email: false, hidden: false, version: 0,
};

/** Stored rules over the defaults, status by status and case by case. */
export function mergeForwarding(stored: Record<string, any> | null | undefined) {
  const base = defaultForwarding() as Record<string, any>;
  for (const s of STATUSES) if (stored?.[s]) base[s] = { ...base[s], ...stored[s] };
  return base;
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

async function load(c: Tx, id: string) {
  const r = await c.query(
    `SELECT s.id::text, s.username AS extension, s.domain, u.id AS user_id, u.mobile,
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
  out.updated_at = row.updated_at ?? null;
  out.has_vm_pin = !!row.has_vm_pin;
  out.greetings_version = row.greetings_version ?? 0;
  return out;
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
    const row = await ctx.db.tenant(tid, async (c) => {
      const cur = await load(c, id);
      if (!cur) throw notFound("Extension");
      if (b.forwarding) await checkForwarding(c, b.forwarding, cur.mobile ?? null);
      const next: Record<string, any> = {};
      for (const k of Object.keys(DEFAULTS)) if (k !== "version") next[k] = (b as any)[k] !== undefined ? (b as any)[k] : cur[k] ?? (DEFAULTS as any)[k];
      // Rules sent replace the stored ones status by status; statuses not sent stay.
      const forwarding = { ...(cur.forwarding ?? {}), ...(b.forwarding ?? {}) };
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
      if (b.vm_pin !== undefined) await c.query("UPDATE extension_settings SET vm_pin = $2 WHERE subscriber_id = $1", [id, b.vm_pin]);
      const { vm_pin, ...logged } = b;
      await audit(c, tid, principal.id, "pbx.extension_settings_updated", `extension/${cur.extension}`,
        vm_pin === undefined ? logged : { ...logged, vm_pin: vm_pin === null ? "removed" : "changed" });
      return (await load(c, id))!;
    });
    const ev = makeEvent({
      tenantId: tid, domain: "pbx", event: "extension.updated", subject: `extension/${row.extension}`,
      data: { extension: row.extension, domain: row.domain, settings_version: row.version, greetings_version: row.greetings_version ?? 0, actor_user_id: principal.id },
    });
    await ctx.bus.publish(ev.subject, ev.envelope);
    return view(row);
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

export const GREETING_KINDS = ["default", "available", "away", "dnd", "out_of_office", "busy"] as const;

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
