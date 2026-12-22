import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { badRequest, conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { applyPlan, type Result } from "../switchover/apply.js";
import { STEP_IDS, checklist } from "../switchover/checklist.js";
import { FORMATS, FileError, type FileInfo, type Source, type Vendor } from "../switchover/model.js";
import { build, readState, type Choices, type Created } from "../switchover/preview.js";
import { readFiles } from "../switchover/read.js";

/**
 * Moving over from 3CX or Genesys (improvement plan phase 6, ADR 0173): upload export files, look at a
 * preview, choose, then create. Nothing is created before the administrator approves the exact preview they
 * saw: apply takes the preview's revision and refuses when the company or the choices changed since.
 * Company administrators only.
 */

const MAX_BYTES = 8 * 1024 * 1024;
const MAX = { people: 1000, queues: 100, groups: 200, menus: 200 };
/** An apply that stopped without a word (a restart) can be taken up again after this. */
const STALE = "15 minutes";
const KEEP = "30 days";

const Upload = z.object({
  files: z.array(z.object({ name: z.string().trim().min(1).max(200), content: z.string().max(MAX_BYTES) })).min(1, "Choose a file").max(20, "At most 20 files at a time"),
  language: z.enum(["en", "ar"]).default("en"),
}).strict();
const Change = z.object({
  language: z.enum(["en", "ar"]).optional(),
  items: z.record(z.string().max(300), z.object({ include: z.boolean().optional(), number: z.string().trim().regex(/^[0-9]{0,6}$/, "digits only").optional() }).strict()).optional(),
}).strict();
const Apply = z.object({ revision: z.string().min(1).max(64) }).strict();
const Ticks = z.object({ step: z.enum(STEP_IDS as [string, ...string[]]), done: z.boolean() }).strict();

interface Row {
  id: string; vendor: Vendor; status: "ready" | "applying" | "partial" | "done"; files: FileInfo[]; source: Source | null; choices: Partial<Choices>;
  created: Record<string, Created>; results: Result[]; checklist: Record<string, unknown>; created_at: Date; updated_at: Date; applied_at: Date | null;
}
const COLS = `id::text, vendor, CASE WHEN status = 'applying' AND updated_at < now() - interval '${STALE}' THEN 'partial' ELSE status END AS status, files, source, choices, created, results, checklist, created_at, updated_at, applied_at`;
type P = { Params: { tid: string; id: string } };

const choicesOf = (r: Row): Choices => ({ language: r.choices.language ?? "en", items: r.choices.items ?? {} });
const ticks = (r: Row) => Object.fromEntries(STEP_IDS.map((s) => [s, r.checklist[s] === true]));

export async function switchoverRoutes(api: FastifyInstance, ctx: Ctx) {
  const load = async (tid: string, id: string): Promise<Row> => {
    if (!isUuid(id)) throw notFound("Import");
    const r = (await ctx.db.tenant(tid, (c) => c.query<Row>(`SELECT ${COLS} FROM system_imports WHERE id = $1`, [id]))).rows[0];
    if (!r) throw notFound("Import");
    return r;
  };
  const view = async (tid: string, r: Row) => {
    const numbers = r.source?.numbers ?? (r.checklist.numbers_found as string[] | undefined) ?? [];
    const preview = r.source && r.status !== "applying" ? await ctx.db.tenant(tid, async (c) => build(r.source!, choicesOf(r), await readState(c, tid), r.created).preview) : null;
    return {
      id: r.id, vendor: r.vendor, status: r.status, files: r.files, language: choicesOf(r).language, created_at: r.created_at, applied_at: r.applied_at,
      preview, results: r.results, checklist: r.applied_at ? checklist(r.vendor, r.results, numbers).map((s) => ({ ...s, done: ticks(r)[s.id] })) : [],
    };
  };

  api.get<P>("/tenants/:tid/switchover/formats", async (req) => {
    await requireTenant(req, ctx.db, req.params.tid, ["tenant_admin"]);
    return { items: FORMATS };
  });

  api.get<P>("/tenants/:tid/switchover", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const rows = await ctx.db.tenant(tid, (c) => c.query(
      `SELECT id::text, vendor, status, files, created_at, applied_at, jsonb_array_length(results) AS results FROM system_imports
        WHERE status = 'done' OR updated_at > now() - interval '${KEEP}' ORDER BY created_at DESC LIMIT 50`));
    return { items: rows.rows, next_cursor: null };
  });

  /** Reads the files and answers with the preview. Creates nothing but the import itself. */
  api.post<P>("/tenants/:tid/switchover", { bodyLimit: MAX_BYTES + 1024 * 1024 }, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Upload, req.body);
    let read: ReturnType<typeof readFiles>;
    try { read = readFiles(b.files); } catch (e) {
      if (e instanceof FileError) throw badRequest(e.message, [{ field: "files", message: e.message }]);
      throw e;
    }
    const s = read.source;
    for (const [k, max] of Object.entries(MAX)) {
      const n = s[k as keyof typeof MAX].length;
      if (n > max) throw badRequest(`There are ${n} ${k} in these files. At most ${max} can be moved at a time: split the file`, [{ field: "files", message: `At most ${max} ${k}` }]);
    }
    const row = await ctx.db.tenant(tid, async (c) => {
      // Unfinished imports hold a copy of the old directory: don't keep them for ever.
      await c.query(`DELETE FROM system_imports WHERE status IN ('ready', 'partial') AND updated_at < now() - interval '${KEEP}'`);
      const r = (await c.query<Row>(`INSERT INTO system_imports (tenant_id, vendor, files, source, choices, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLS}`,
        [tid, s.vendor, JSON.stringify(read.files), JSON.stringify(s), JSON.stringify({ language: b.language, items: {} }), principal.id])).rows[0]!;
      await audit(c, tid, principal.id, "admin.system_import_read", `system_import/${r.id}`, { vendor: s.vendor, formats: read.files.map((f) => f.format), people: s.people.length, queues: s.queues.length, groups: s.groups.length, menus: s.menus.length });
      return r;
    });
    reply.status(201);
    return view(tid, row);
  });

  api.get<P>("/tenants/:tid/switchover/:id", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    return view(tid, await load(tid, id));
  });

  /** Leave items out, give them other numbers, or change the language of the phone menus. Answers with the new preview. */
  api.patch<P>("/tenants/:tid/switchover/:id", { bodyLimit: 1024 * 1024 }, async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Change, req.body);
    if (!isUuid(id)) throw notFound("Import");
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = (await c.query<Row>(`SELECT ${COLS} FROM system_imports WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!r) throw notFound("Import");
      if (!r.source || r.status === "applying") throw conflict("import_closed", r.status === "applying" ? "This import is running" : "This import is finished");
      const now = choicesOf(r);
      for (const [k, v] of Object.entries(b.items ?? {})) {
        const next = { ...now.items[k], ...v };
        if (next.number === "") delete next.number;
        if (next.include === true) delete next.include;
        if (Object.keys(next).length) now.items[k] = next; else delete now.items[k];
      }
      // Only items of this import can be named, so the row can't be used to store anything else.
      const known = new Set([...r.source.people.map((x) => `person:${x.key}`), ...r.source.queues.map((x) => `queue:${x.key}`), ...r.source.groups.map((x) => `group:${x.key}`), ...r.source.menus.map((x) => `menu:${x.flow}`)]);
      for (const k of Object.keys(now.items)) if (!known.has(k)) throw badRequest("An item is not part of this import", [{ field: `items.${k}`, message: "Not in this import" }]);
      if (b.language) now.language = b.language;
      return (await c.query<Row>(`UPDATE system_imports SET choices = $2, updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [id, JSON.stringify(now)])).rows[0]!;
    });
    return view(tid, row);
  });

  /** Creates what the preview with this revision shows. First passwords are in this answer only. */
  api.post<P>("/tenants/:tid/switchover/:id/apply", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Apply, req.body);
    if (!isUuid(id)) throw notFound("Import");
    const job = await ctx.db.tenant(tid, async (c) => {
      const r = (await c.query<Row>(`SELECT ${COLS} FROM system_imports WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!r) throw notFound("Import");
      if (!r.source) throw conflict("import_closed", "This import is finished");
      if (r.status === "applying") throw conflict("import_running", "This import is already running");
      const state = await readState(c, tid);
      const choices = choicesOf(r);
      const { preview, plan } = build(r.source, choices, state, r.created);
      if (preview.revision !== b.revision) throw conflict("preview_changed", "Something changed since you looked at the preview. Check it again before you create anything");
      const blocked = preview.items.filter((i) => i.action === "blocked").length;
      if (blocked) throw conflict("items_blocked", `${blocked} item${blocked === 1 ? " needs" : "s need"} another number, or can be left out`);
      if (!preview.items.some((i) => i.action === "create")) throw conflict("nothing_to_create", "Everything in these files is already here or left out");
      await c.query("UPDATE system_imports SET status = 'applying', applied_by = $2, updated_at = now() WHERE id = $1", [id, principal.id]);
      await audit(c, tid, principal.id, "admin.system_import_applied", `system_import/${id}`, { vendor: r.vendor, create: Object.fromEntries(Object.entries(preview.counts).map(([k, v]) => [k, v.create])) });
      return { r, state, choices, plan };
    });
    const created = { ...job.r.created };
    const save = async (x: Record<string, Created>) => { await ctx.db.tenant(tid, (c) => c.query("UPDATE system_imports SET created = $2, updated_at = now() WHERE id = $1", [id, JSON.stringify(x)])); };
    const finish = async (results: Result[], ok: boolean) => {
      // Later tries only cover what was missing: keep what earlier ones did.
      const all = [...job.r.results.filter((x) => !results.some((y) => y.id === x.id)), ...results];
      return (await ctx.db.tenant(tid, (c) => c.query<Row>(
        `UPDATE system_imports SET status = $2, results = $3, created = $4, source = CASE WHEN $5 THEN NULL ELSE source END,
                choices = CASE WHEN $5 THEN jsonb_build_object('language', choices->>'language') ELSE choices END,
                checklist = checklist || $6, applied_at = coalesce(applied_at, now()), updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
        [id, ok ? "done" : "partial", JSON.stringify(all), JSON.stringify(created), ok, JSON.stringify({ numbers_found: job.r.source!.numbers })]))).rows[0]!;
    };
    let out: Awaited<ReturnType<typeof applyPlan>>;
    try {
      out = await applyPlan(ctx, tid, principal.id, { plan: job.plan, state: job.state, choices: job.choices, created, save });
    } catch (e) {
      await finish([], false).catch(() => {});
      throw e;
    }
    const row = await finish(out.results, out.results.every((x) => x.ok));
    return { ...(await view(tid, row)), passwords: out.passwords };
  });

  api.post<P>("/tenants/:tid/switchover/:id/checklist", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Ticks, req.body);
    if (!isUuid(id)) throw notFound("Import");
    const r = (await ctx.db.tenant(tid, (c) => c.query<Row>(`UPDATE system_imports SET checklist = checklist || $2, updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [id, JSON.stringify({ [b.step]: b.done })]))).rows[0];
    if (!r) throw notFound("Import");
    return view(tid, r);
  });

  /** Forgets an import and what it read. What it created stays. */
  api.delete<P>("/tenants/:tid/switchover/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const r = await load(tid, id);
    await ctx.db.tenant(tid, async (c) => {
      const d = await c.query(`DELETE FROM system_imports WHERE id = $1 AND (status <> 'applying' OR updated_at < now() - interval '${STALE}')`, [id]);
      if (!d.rowCount) throw conflict("import_running", "This import is running");
      await audit(c, tid, principal.id, "admin.system_import_removed", `system_import/${id}`, { vendor: r.vendor, status: r.status });
    });
    reply.status(204);
    return reply.send();
  });
}
