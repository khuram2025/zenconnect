import type { FastifyInstance, FastifyReply } from "fastify";
import type { Ctx } from "../app.js";
import type { Db } from "../lib/db.js";
import type { Bus } from "../events/bus.js";
import { SECURITY_READERS, requireTenant } from "../auth/principal.js";
import { audit, decodeCursor, encodeCursor, limitOf } from "../lib/audit.js";
import { Problem } from "../lib/problem.js";
import { makeEvent } from "../events/envelope.js";
import { csvField } from "./analytics-calls.js";

/**
 * Audit log (build plan P3-05, migration 074, ADR 0027): search, CSV export, the chain check and the
 * last nightly result. Company administrators only.
 */

type P = { Params: { tid: string } };
type Q = {
  Querystring: {
    limit?: string; cursor?: string; q?: string; category?: string; actor?: string; from?: string; to?: string; format?: string;
  };
};

/** Category filter -> action prefixes. "ai" is everything AI agents and the copilot did in other systems. */
export const CATEGORIES: Record<string, string[]> = {
  ai: ["ai.action.", "ai_agent.", "ai.chat."],
  sign_in: ["auth."],
  users: ["admin.user_", "admin."],
  phone: ["pbx.", "trunk.", "did."],
  calls: ["calls.", "recording.", "live.monitor."],
  audit: ["audit."],
};

const EXPORT_MAX = 50_000;
const bad = (detail: string) => new Problem(422, "invalid", "Invalid filter", detail);

function isDate(s: string) {
  return /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(s) && !Number.isNaN(Date.parse(s));
}

/** WHERE clauses for the list and the export (same filters, so an export matches what is on screen). */
export function auditFilters(qs: Q["Querystring"], args: unknown[]): string[] {
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  const where: string[] = [];
  const q = (qs.q ?? "").trim();
  if (q.length > 200) throw bad("search text is at most 200 characters");
  if (q) {
    const p = arg(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(a.action ILIKE ${p} OR a.target ILIKE ${p} OR a.detail::text ILIKE ${p} OR u.display_name ILIKE ${p} OR u.email ILIKE ${p})`);
  }
  if (qs.category) {
    const prefixes = CATEGORIES[qs.category];
    if (!prefixes) throw bad(`category is one of ${Object.keys(CATEGORIES).join(", ")}`);
    where.push(`(${prefixes.map((x) => `a.action LIKE ${arg(`${x}%`)}`).join(" OR ")})`);
  }
  if (qs.actor) {
    if (qs.actor === "system") where.push("a.actor_user_id IS NULL");
    else if (/^[0-9a-f-]{36}$/i.test(qs.actor)) where.push(`a.actor_user_id = ${arg(qs.actor)}::uuid`);
    else throw bad("actor is a user id or system");
  }
  for (const [k, op] of [["from", ">="], ["to", "<"]] as const) {
    const v = qs[k];
    if (!v) continue;
    if (!isDate(v)) throw bad(`${k} is a date (YYYY-MM-DD) or an ISO time`);
    // A bare date "to" means through the end of that day.
    const at = k === "to" && v.length === 10 ? `(${arg(v)}::date + 1)` : `${arg(v)}::timestamptz`;
    where.push(`a.at ${op} ${at}`);
  }
  return where;
}

const SELECT = `SELECT a.id::text, a.action, a.target, a.detail, a.at, a.actor_user_id, u.display_name AS actor_name,
                       a.seal_seq::text, a.row_hash
                  FROM audit_log a LEFT JOIN web_users u ON u.id = a.actor_user_id`;

interface Row {
  id: string; action: string; target: string | null; detail: Record<string, unknown>; at: Date | string;
  actor_user_id: string | null; actor_name: string | null; seal_seq: string | null; row_hash: string | null;
}

const CSV_COLUMNS: Array<[string, (r: Row) => unknown]> = [
  ["id", (r) => r.id],
  ["time_utc", (r) => new Date(r.at).toISOString()],
  ["actor", (r) => r.actor_name ?? (r.actor_user_id ? r.actor_user_id : "system")],
  ["actor_id", (r) => r.actor_user_id],
  ["action", (r) => r.action],
  ["target", (r) => r.target],
  ["outcome", (r) => r.detail?.outcome],
  ["system", (r) => r.detail?.connector],
  ["record", (r) => r.detail?.record_id],
  ["conversation", (r) => r.detail?.conversation_id],
  ["approvals", (r) => (Array.isArray(r.detail?.approvals) ? (r.detail.approvals as unknown[]).join(" ") : r.detail?.approvals)],
  ["detail_json", (r) => JSON.stringify(r.detail ?? {})],
  ["chain_position", (r) => r.seal_seq],
  ["row_hash", (r) => r.row_hash],
];

export async function auditRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P & Q>("/tenants/:tid/audit", async (req, reply: FastifyReply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const args: unknown[] = [];
    const where = auditFilters(req.query, args);

    if (req.query.format === "csv") {
      const rows = await ctx.db.tenant(tid, async (c) => {
        const r = await c.query<Row>(`${SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT ${EXPORT_MAX}`, args);
        await audit(c, tid, principal.id, "audit.export", "audit", {
          rows: r.rowCount, filters: { ...req.query, cursor: undefined, format: undefined, limit: undefined },
        });
        return r.rows;
      });
      const lines = [CSV_COLUMNS.map(([h]) => h).join(","), ...rows.map((r) => CSV_COLUMNS.map(([, f]) => csvField(f(r))).join(","))];
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", `attachment; filename="audit-${stamp}.csv"`)
        .header("X-Row-Count", String(rows.length))
        .header("Cache-Control", "no-store")
        .send("﻿" + lines.join("\r\n") + "\r\n");
    }
    if (req.query.format) throw bad("format is csv or left out");

    const limit = limitOf(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    if (cursor) where.push(`a.id < $${args.push(cursor)}`);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<Row>(`${SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT $${args.push(limit + 1)}`, args),
    );
    const items = r.rows.slice(0, limit);
    return { items, next_cursor: r.rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  });

  // Last check of this company's chain (nightly or on demand), and entries waiting to be sealed.
  api.get<P>("/tenants/:tid/audit/integrity", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return ctx.db.tenant(tid, async (c) => {
      const last = await c.query(`SELECT ${CHECK_COLS} FROM audit_checks ORDER BY at DESC, id DESC LIMIT 1`);
      const nightly = await c.query(`SELECT ${CHECK_COLS} FROM audit_checks WHERE kind = 'nightly' ORDER BY at DESC, id DESC LIMIT 1`);
      const head = await c.query("SELECT last_seq::text AS seq, last_hash AS hash, sealed_at FROM audit_chain_heads LIMIT 1");
      const waiting = await c.query("SELECT count(*)::int AS n FROM audit_log WHERE seal_seq IS NULL");
      return { last_check: last.rows[0] ?? null, last_nightly: nightly.rows[0] ?? null, head: head.rows[0] ?? null, unsealed: waiting.rows[0].n };
    });
  });

  // Receipt: the chain's current position and hash, for keeping outside the appliance (an auditor's e-mail,
  // a ticket, a SIEM). Someone able to rewrite the whole database can recompute every hash, but not make an old
  // receipt match again: checking it later shows whether anything up to that position changed (ADR 0027 s7).
  api.get<P>("/tenants/:tid/audit/integrity/receipt", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const out = await ctx.db.tenant(tid, async (c) => {
      const h = await c.query("SELECT h.last_seq::text AS seq, h.last_hash AS hash, h.sealed_at, t.name FROM audit_chain_heads h JOIN tenants t ON t.id = h.tenant_id LIMIT 1");
      if (!h.rows[0]) return null;
      await audit(c, tid, principal.id, "audit.receipt_issued", `tenant/${tid}`, { seq: Number(h.rows[0].seq), hash: h.rows[0].hash });
      return h.rows[0];
    });
    if (!out) throw new Problem(409, "nothing_sealed", "Nothing sealed yet", "Entries are sealed into the chain within a minute of being written. Try again shortly.");
    void reply.header("content-disposition", `attachment; filename="audit-receipt-${out.seq}.json"`);
    return { format: RECEIPT_FORMAT, company_id: tid, company_name: out.name, seq: Number(out.seq), hash: out.hash, sealed_at: out.sealed_at, issued_at: new Date().toISOString() };
  });

  // Check a receipt kept outside: is the entry at that position still the one it was, and is the chain whole?
  api.post<P & { Body: unknown }>("/tenants/:tid/audit/integrity/receipt-check", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const seq = typeof b.seq === "number" ? b.seq : typeof b.seq === "string" && /^\d{1,18}$/.test(b.seq) ? Number(b.seq) : NaN;
    if (!Number.isSafeInteger(seq) || seq < 1) throw bad("seq is the receipt's position, a whole number from 1");
    if (typeof b.hash !== "string" || !/^[0-9a-f]{64}$/.test(b.hash)) throw bad("hash is the receipt's 64-character fingerprint");
    if (b.format !== undefined && b.format !== RECEIPT_FORMAT) throw bad(`this is not a ZenConnect audit receipt (format ${RECEIPT_FORMAT})`);
    if (b.company_id !== undefined && b.company_id !== tid) throw new Problem(422, "other_company", "Receipt of another company", "This receipt was issued for another company.");
    const hash = b.hash;
    return ctx.db.tenant(tid, async (c) => {
      const row = await c.query("SELECT id::text, row_hash, at FROM audit_log WHERE seal_seq = $1 LIMIT 1", [seq]);
      const v = (await c.query("SELECT ok, problem, head_seq::text, first_bad_id::text FROM audit_verify()")).rows[0];
      const now = row.rows[0]?.row_hash ?? null;
      const outcome = !row.rows[0] ? (Number(v?.head_seq ?? 0) < seq ? "not_reached" : "missing") : now !== hash ? "changed" : v?.ok ? "matches" : "chain_broken";
      await audit(c, tid, principal.id, "audit.receipt_checked", `tenant/${tid}`, { seq, outcome });
      return {
        outcome, match: now === hash, seq, entry_id: row.rows[0]?.id ?? null, entry_at: row.rows[0]?.at ?? null, hash_now: now,
        chain_ok: !!v?.ok, chain_problem: v?.problem ?? null, first_bad_id: v?.first_bad_id ?? null, head_seq: v?.head_seq ? Number(v.head_seq) : null,
      };
    });
  });

  // Check now: seals what is waiting, walks the chain and the AI action runs, records the result.
  api.post<P>("/tenants/:tid/audit/integrity/check", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute", keyGenerator: (req) => `audit-check:${(req.params as { tid?: string }).tid ?? ""}` } },
  }, async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(`SELECT ${CHECK_COLS} FROM audit_check_now()`);
      return r.rows[0];
    });
    await publishCheck(ctx.bus, row);
    return row;
  });
}

export const RECEIPT_FORMAT = "zenconnect-audit-receipt/1";

const CHECK_COLS = `id::text, tenant_id, at, kind, ok, checked::text, unsealed::text, first_bad_id::text, problem,
  head_seq::text, head_hash, runs_checked::text, runs_missing::text, missing_run_ids`;

async function publishCheck(bus: Bus, row: Record<string, any>) {
  if (!row?.tenant_id) return;
  const { subject, envelope } = makeEvent({
    tenantId: row.tenant_id, domain: "audit", event: row.ok ? "check.passed" : "check.failed",
    subject: `audit/${row.id}`, data: { ...row },
  });
  await bus.publish(subject, envelope);
}

/**
 * Seals new audit rows every minute and runs the full check once a night (AUDIT_CHECK_HOUR, local
 * time of the appliance, default 2). Results go to audit_checks and the audit log itself; failures
 * are published as zc.<tid>.audit.check.failed and logged with the chain head hash.
 */
export class AuditKeeper {
  private sealTimer: NodeJS.Timeout | null = null;
  private lastNightly = "";
  private busy = false;
  constructor(
    private db: Db,
    private bus: Bus,
    private log: { info: (m: string) => void; warn: (o: unknown, m: string) => void },
    private opts: { checkHour: number; sealEveryMs?: number; now?: () => Date } = { checkHour: 2 },
  ) {}

  start() {
    this.sealTimer = setInterval(() => void this.tick(), this.opts.sealEveryMs ?? 60_000);
    this.sealTimer.unref?.();
    void this.tick();
  }

  stop() {
    if (this.sealTimer) clearInterval(this.sealTimer);
    this.sealTimer = null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = (this.opts.now ?? (() => new Date()))();
      const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
      if (now.getHours() === this.opts.checkHour && this.lastNightly !== day) {
        this.lastNightly = day;
        await this.nightly();
      } else {
        await this.seal();
      }
    } catch (e) {
      this.log.warn({ err: e }, "audit keeper");
    } finally {
      this.busy = false;
    }
  }

  async seal(): Promise<number> {
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const r = await this.db.platform((c) => c.query<{ n: number }>("SELECT audit_seal(5000) AS n"));
      const n = Number(r.rows[0]?.n ?? 0);
      total += n;
      if (n < 5000) break;
    }
    return total;
  }

  async nightly() {
    const r = await this.db.platform((c) => c.query(`SELECT ${CHECK_COLS} FROM audit_nightly_check()`));
    for (const row of r.rows) {
      const who = row.tenant_id ?? "platform";
      if (row.ok) this.log.info(`audit check passed for ${who}: ${row.checked} entries, head ${row.head_seq ?? 0}/${row.head_hash ?? "-"}, ${row.runs_checked} AI action runs`);
      else this.log.warn({ tenant: who, first_bad_id: row.first_bad_id, problem: row.problem, runs_missing: row.runs_missing, head_hash: row.head_hash }, "audit check FAILED");
      await publishCheck(this.bus, row).catch((e) => this.log.warn({ err: e }, "could not publish the audit check"));
    }
    return r.rows;
  }
}
