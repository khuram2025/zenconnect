import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { hashPassword } from "../auth/password.js";
import { DEFAULT_RULES, generateFor, type SignInRules } from "../auth/policy.js";
import { audit } from "../lib/audit.js";
import { badRequest } from "../lib/problem.js";
import type { Tx } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { credentials, domainOf } from "./extensions.js";
import { Profile, roles as Roles } from "./users.js";

/**
 * Bulk users as CSV (3CX-style import/export). Export is every user with profile, roles, extension
 * and the main call settings. Import creates or updates users by e-mail, links or creates their
 * extension, and sets ring time and voicemail e-mail; it is all-or-nothing, with a dry run first.
 */

type P = { Params: { tid: string } };

export const COLUMNS = ["email", "display_name", "first_name", "last_name", "mobile", "language", "time_zone", "roles", "extension", "ring_seconds", "voicemail_email", "disabled"] as const;
type Col = (typeof COLUMNS)[number];
const MAX_ROWS = 2000;

/** RFC 4180 CSV: quoted fields, "" escapes, CRLF or LF; returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/** Quotes a cell when needed; a leading = + - @ is prefixed with ' so spreadsheets don't run it. */
export function csvCell(v: unknown): string {
  let t = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

const Row = z.object({
  email: z.email().max(254).transform((s) => s.toLowerCase()),
  display_name: z.string().trim().min(1).max(120).optional(),
  ...Profile,
  roles: Roles.optional(),
  extension: z.string().regex(/^[0-9]{3,6}$/, "3 to 6 digits").optional(),
  ring_seconds: z.coerce.number().int().min(5).max(120).optional(),
  voicemail_email: z.enum(["off", "notify", "attach", "attach_delete"]).optional(),
  disabled: z.enum(["yes", "no", "true", "false"]).transform((v) => v === "yes" || v === "true").optional(),
});
type RowT = z.infer<typeof Row>;

/** A row problem in words an admin can act on, not validator jargon. */
function plainIssue(x: { path: PropertyKey[]; message: string }): string {
  const col = String(x.path[0] ?? "row");
  switch (col) {
    case "email": return "email: not a valid e-mail address";
    case "roles": return "roles: use admin, supervisor, agent, developer, quality, integration_admin or auditor, separated by ;";
    case "ring_seconds": return "ring_seconds: a number from 5 to 120";
    case "voicemail_email": return "voicemail_email: off, notify, attach or attach_delete";
    case "disabled": return "disabled: yes or no";
    case "mobile": return "mobile: international format, e.g. +971501234567";
    default: return `${col}: ${x.message}`;
  }
}
interface Result {
  row: number; email: string; action: "create" | "update" | "error";
  extension_action?: "link" | "create" | "keep"; errors?: string[]; initial_password?: string;
}

function toRecord(header: string[], cells: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  header.forEach((h, i) => {
    // Undo the ' that export puts before cells starting with = + - @ (spreadsheet formula guard).
    const v = (cells[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "");
    if (v === "") return;
    if (h === "roles") o.roles = v.split(/[;|]/).map((x) => x.trim().toLowerCase().replace(/[ -]+/g, "_").replace(/^admin$/, "tenant_admin")).filter(Boolean);
    else o[h] = v;
  });
  return o;
}

export async function bulkUserRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P>("/tenants/:tid/users/export.csv", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const rows = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT u.email, u.display_name, u.first_name, u.last_name, u.mobile, u.language, u.time_zone, u.roles, u.disabled,
                s.username AS extension, e.ring_seconds, e.voicemail_email
           FROM web_users u
           LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
           LEFT JOIN extension_settings e ON e.subscriber_id = s.id
          ORDER BY u.display_name`,
      );
      await audit(c, tid, principal.id, "admin.users_exported", "web_user/*", { rows: r.rowCount });
      return r.rows;
    });
    const lines = [COLUMNS.join(",")];
    for (const r of rows) {
      lines.push(COLUMNS.map((k: Col) => {
        if (k === "roles") return csvCell((r.roles as string[]).map((x) => (x === "tenant_admin" ? "admin" : x)).join(";"));
        if (k === "disabled") return r.disabled ? "yes" : "no";
        if (k === "ring_seconds") return csvCell(r.extension ? r.ring_seconds ?? 30 : "");
        if (k === "voicemail_email") return csvCell(r.extension ? r.voicemail_email ?? "off" : "");
        return csvCell(r[k]);
      }).join(","));
    }
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="users.csv"')
      .header("cache-control", "no-store")
      .send("﻿" + lines.join("\r\n") + "\r\n");
  });

  api.post<P>("/tenants/:tid/users/import", { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(z.object({ csv: z.string().min(1).max(2_000_000), create_only: z.boolean().default(false), dry_run: z.boolean().default(true) }), req.body);
    const table = parseCsv(b.csv);
    if (table.length < 2) throw badRequest("The file needs a header row and at least one user", [{ field: "csv", message: "No rows" }]);
    if (table.length - 1 > MAX_ROWS) throw badRequest(`At most ${MAX_ROWS} users per file`, [{ field: "csv", message: "Too many rows" }]);
    const header = table[0]!.map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
    const unknown = header.filter((h) => h && !(COLUMNS as readonly string[]).includes(h));
    if (!header.includes("email")) throw badRequest("The header row needs an email column", [{ field: "csv", message: "No email column" }]);
    if (unknown.length) throw badRequest(`Unknown columns: ${unknown.join(", ")}`, [{ field: "csv", message: `Columns can be: ${COLUMNS.join(", ")}` }]);

    const created: Array<{ extension: string; domain: string; display_name: string }> = [];
    const touched: Array<{ extension: string; domain: string }> = [];
    let results: Result[] = [];
    try {
      results = await ctx.db.tenant(tid, async (c) => {
        const out = await importRows(c, tid, principal.id, header, table.slice(1), !b.dry_run, created, touched);
        if (b.create_only && out.some(r => r.action !== "create" || r.extension_action === "link")) throw badRequest("This account or extension already exists.");
        if (!b.dry_run && out.some((r) => r.action === "error")) throw new RollBack(out);
        if (!b.dry_run) await audit(c, tid, principal.id, "admin.users_imported", "web_user/*", {
          created: out.filter((r) => r.action === "create").length, updated: out.filter((r) => r.action === "update").length,
        });
        return out;
      });
    } catch (e) {
      if (!(e instanceof RollBack)) throw e;
      reply.status(422);
      return { applied: false, results: e.results.map(({ initial_password: _p, ...r }) => r) };
    }
    if (!b.dry_run) {
      for (const x of created) await publish(ctx, tid, "extension.created", { extension: x.extension, domain: x.domain, display_name: x.display_name, record_calls: false }, principal.id);
      for (const x of touched) await publish(ctx, tid, "extension.updated", { extension: x.extension, domain: x.domain, settings_changed: true }, principal.id);
    }
    return { applied: !b.dry_run && results.every((r) => r.action !== "error"), results };
  });
}

class RollBack extends Error {
  constructor(public results: Result[]) { super("rollback"); }
}

async function publish(ctx: Ctx, tid: string, event: string, data: Record<string, unknown>, actor: string) {
  const ev = makeEvent({ tenantId: tid, domain: "pbx", event, subject: `extension/${data.extension}`, data: { ...data, actor_user_id: actor } });
  await ctx.bus.publish(ev.subject, ev.envelope);
}

async function importRows(
  c: Tx, tid: string, actor: string, header: string[], rows: string[][], apply: boolean,
  created: Array<{ extension: string; domain: string; display_name: string }>, touched: Array<{ extension: string; domain: string }>,
): Promise<Result[]> {
  const domain = await domainOf(c, tid);
  const users = new Map((await c.query("SELECT id, email, sip_subscriber_id::text FROM web_users")).rows.map((u) => [u.email as string, u]));
  const exts = new Map((await c.query(
    "SELECT s.id::text, s.username, u.email AS owner FROM sip_subscribers s LEFT JOIN web_users u ON u.sip_subscriber_id = s.id",
  )).rows.map((x) => [x.username as string, x]));
  const seenEmail = new Set<string>();
  const seenExt = new Map<string, string>();
  const results: Result[] = [];

  for (let i = 0; i < rows.length; i++) {
    const rec = toRecord(header, rows[i]!);
    const parsed = Row.safeParse(rec);
    const email = String(rec.email ?? "").toLowerCase();
    if (!parsed.success) {
      results.push({ row: i + 2, email, action: "error", errors: [...new Set(parsed.error.issues.map(plainIssue))] });
      continue;
    }
    const r: RowT = parsed.data;
    const errors: string[] = [];
    if (seenEmail.has(r.email)) errors.push("email: appears twice in the file");
    seenEmail.add(r.email);
    const existing = users.get(r.email);
    if (!existing && !r.display_name && !(r.first_name || r.last_name)) errors.push("display_name: required for a new user (or first/last name)");
    let extAction: Result["extension_action"];
    if (r.extension) {
      const other = seenExt.get(r.extension);
      if (other && other !== r.email) errors.push(`extension: ${r.extension} is also given to ${other} in the file`);
      seenExt.set(r.extension, r.email);
      const e = exts.get(r.extension);
      if (!e) extAction = "create";
      else if (e.owner && e.owner !== r.email) errors.push(`extension: ${r.extension} belongs to ${e.owner}`);
      else extAction = e.owner === r.email ? "keep" : "link";
    }
    if (!r.extension && (r.ring_seconds !== undefined || r.voicemail_email) && !existing?.sip_subscriber_id) {
      errors.push("ring_seconds/voicemail_email: the user has no extension");
    }
    if (errors.length) {
      results.push({ row: i + 2, email: r.email, action: "error", errors });
      continue;
    }
    const res: Result = { row: i + 2, email: r.email, action: existing ? "update" : "create", ...(extAction ? { extension_action: extAction } : {}) };
    results.push(res);
    if (!apply) continue;

    // Extension first, so the user can be linked to it.
    let subId: string | null = existing?.sip_subscriber_id ?? null;
    const name = r.display_name ?? ([r.first_name, r.last_name].filter(Boolean).join(" ") || r.email);
    if (r.extension) {
      if (extAction === "create") {
        const cr = credentials(r.extension, domain);
        const x = await c.query(
          `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
          [tid, r.extension, domain, cr.ha1, cr.ha1b, name.slice(0, 80)],
        );
        subId = x.rows[0].id;
        exts.set(r.extension, { id: subId, username: r.extension, owner: r.email });
        created.push({ extension: r.extension, domain, display_name: name.slice(0, 80) });
        await audit(c, tid, actor, "pbx.extension_created", `extension/${r.extension}`, { display_name: name, via: "import" });
      } else {
        subId = exts.get(r.extension)!.id;
      }
    }
    const profile = { first_name: r.first_name, last_name: r.last_name, mobile: r.mobile, language: r.language, time_zone: r.time_zone };
    if (existing) {
      const sets: string[] = [];
      const vals: unknown[] = [existing.id];
      const add = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (r.display_name) add("display_name", r.display_name);
      for (const [k, v] of Object.entries(profile)) if (v !== undefined && v !== null) add(k, v);
      if (r.roles) add("roles", r.roles);
      if (r.disabled !== undefined) add("disabled", r.disabled);
      if (r.extension) add("sip_subscriber_id", subId);
      if (sets.length) await c.query(`UPDATE web_users SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
    } else {
      // Long and mixed enough for the company's password rules (migration 113).
      const pol = (await c.query("SELECT min_length, require_mix FROM auth_sign_in_policy WHERE tenant_id = $1", [tid])).rows[0];
      const password = generateFor({ ...DEFAULT_RULES, ...(pol ?? {}) } as SignInRules);
      const h = await hashPassword(password);
      const x = await c.query(
        `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, first_name, last_name, mobile, language, time_zone, disabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [tid, r.email, name.slice(0, 120), h, r.roles ?? ["agent"], subId, r.first_name ?? null, r.last_name ?? null, r.mobile ?? null, r.language ?? null, r.time_zone ?? null, r.disabled ?? false],
      );
      users.set(r.email, { id: x.rows[0].id, email: r.email, sip_subscriber_id: subId });
      res.initial_password = password;
    }
    if (subId && (r.ring_seconds !== undefined || r.voicemail_email)) {
      await c.query(
        `INSERT INTO extension_settings (subscriber_id, tenant_id, ring_seconds, voicemail_email) VALUES ($1, $2, coalesce($3, 30), coalesce($4, 'off'))
         ON CONFLICT (subscriber_id) DO UPDATE SET ring_seconds = coalesce($3, extension_settings.ring_seconds),
           voicemail_email = coalesce($4, extension_settings.voicemail_email), version = extension_settings.version + 1, updated_at = now()`,
        [subId, tid, r.ring_seconds ?? null, r.voicemail_email ?? null],
      );
      const username = r.extension ?? [...exts.values()].find((x) => x.id === subId)?.username;
      if (username) touched.push({ extension: username, domain });
    }
  }
  return results;
}
