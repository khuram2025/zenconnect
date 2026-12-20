import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { SECURITY_READERS, requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Db, Tx } from "../lib/db.js";
import { Problem, badRequest, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

// Retention per data store (build plan P6-06, ADR 0034 section 6, migration 108). Each company sets how many days
// four stores keep customer data, and whether the daily job only reports what is past that age ('report', the
// default) or removes it ('apply'). privacy_retention_run() does the work inside the company (deletes old
// finished conversations, campaign records and callback requests; masks numbers in old call records). Every run,
// manual or scheduled, is recorded in privacy_retention_runs and the audit log.
// Transcripts, recordings, reports and voicemail already age out with their own settings; they are shown here
// read-only with a link to where they are changed.

export const STORES = ["messages", "call_records", "campaign_records", "callback_requests"] as const;
export type Store = (typeof STORES)[number];
const StoreParam = z.enum(STORES);

const Put = z.object({
  days: z.number().int().min(30, "At least 30 days").max(3660, "At most 3660 days (ten years)").nullable(),
  mode: z.enum(["report", "apply"]).optional(),
});
const Run = z.object({
  store: StoreParam.optional(),
  apply: z.boolean().optional(),
  // A preview with a period that is not saved yet (never with apply).
  days: z.number().int().min(30).max(3660).optional(),
});

interface Setting { store: Store; days: number | null; mode: "report" | "apply"; updated_at: string | null }
export interface RunRow {
  id: string; store: Store; mode: "report" | "apply"; days: number; cutoff: string; counts: Record<string, number>;
  trigger: "schedule" | "manual"; started_at: string; finished_at: string | null; error: string | null;
}

/** Runs one store's retention in one company and records it. Errors are recorded, then thrown. */
export async function runStore(db: Db, tid: string, store: Store, days: number, apply: boolean,
  trigger: "schedule" | "manual", by: string | null): Promise<RunRow> {
  try {
    return await db.tenant(tid, async (tx) => {
      const r = await tx.query<{ counts: Record<string, number> }>("SELECT privacy_retention_run($1, $2, $3) AS counts", [store, days, apply]);
      const counts = r.rows[0]!.counts;
      const row = await tx.query<RunRow>(
        `INSERT INTO privacy_retention_runs (tenant_id, store, mode, days, cutoff, counts, trigger, requested_by, finished_at)
         VALUES ($1, $2, $3, $4, now() - make_interval(days => $4), $5, $6, $7, clock_timestamp())
         RETURNING id, store, mode, days, cutoff, counts, trigger, started_at, finished_at, error`,
        [tid, store, apply ? "apply" : "report", days, JSON.stringify(counts), trigger, by]);
      await tx.query(
        "INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, $5)",
        [tid, by, apply ? "privacy.retention_applied" : "privacy.retention_report", `privacy_retention:${store}`,
          JSON.stringify({ run_id: row.rows[0]!.id, days, trigger, counts })]);
      return row.rows[0]!;
    });
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 500);
    await db.tenant(tid, (tx) => tx.query(
      `INSERT INTO privacy_retention_runs (tenant_id, store, mode, days, cutoff, trigger, requested_by, finished_at, error)
       VALUES ($1, $2, $3, $4, now() - make_interval(days => $4), $5, $6, now(), $7)`,
      [tid, store, apply ? "apply" : "report", days, trigger, by, msg])).catch(() => {});
    throw e;
  }
}

async function settings(tx: Tx, tid: string): Promise<Setting[]> {
  const r = await tx.query<Setting>("SELECT store, days, mode, updated_at FROM privacy_retention WHERE tenant_id = $1", [tid]);
  const by = new Map(r.rows.map((x) => [x.store, x]));
  return STORES.map((s) => by.get(s) ?? { store: s, days: null, mode: "report", updated_at: null });
}

/** The stores that already age data out with their own setting (read-only here). */
async function otherStores(tx: Tx, tid: string) {
  const r = await tx.query<{ transcripts: string | null; recordings: string | null; reports: number | null; vm_days: number | null; vm_purge: boolean | null }>(
    `SELECT (SELECT settings->>'retention_days' FROM insight_settings WHERE tenant_id = $1) AS transcripts,
            (SELECT policy->>'retention_days' FROM rec_policies WHERE tenant_id = $1) AS recordings,
            (SELECT retention_days FROM rpt_settings WHERE tenant_id = $1) AS reports,
            (SELECT retention_days FROM pbx_voicemail_policy WHERE tenant_id = $1) AS vm_days,
            (SELECT purge_enabled FROM pbx_voicemail_policy WHERE tenant_id = $1) AS vm_purge`, [tid]);
  const x = r.rows[0]!;
  const num = (v: string | null, d: number) => (v !== null && /^\d+$/.test(v) ? Number(v) : d);
  const rec = num(x.recordings, 365);
  return [
    { store: "transcripts", days: num(x.transcripts, 90), deletes: true, page: "recording" },
    { store: "recordings", days: rec === 0 ? null : rec, deletes: rec !== 0, page: "recording" },
    { store: "reports", days: x.reports ?? 400, deletes: true, page: null },
    { store: "voicemail", days: x.vm_days ?? 30, deletes: x.vm_purge === true, page: "dial-codes" },
  ];
}

export async function retentionRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<{ Params: { tid: string } }>("/tenants/:tid/privacy/retention", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return ctx.db.tenant(tid, async (tx) => {
      const stores = await settings(tx, tid);
      const last = await tx.query<RunRow>(
        `SELECT DISTINCT ON (store) id, store, mode, days, cutoff, counts, trigger, started_at, finished_at, error
           FROM privacy_retention_runs WHERE tenant_id = $1 ORDER BY store, started_at DESC`, [tid]);
      const lastBy = new Map(last.rows.map((x) => [x.store, x]));
      const runs = await tx.query<RunRow>(
        `SELECT id, store, mode, days, cutoff, counts, trigger, started_at, finished_at, error
           FROM privacy_retention_runs WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 30`, [tid]);
      return {
        stores: stores.map((s) => ({ ...s, last_run: lastBy.get(s.store) ?? null })),
        other: await otherStores(tx, tid),
        runs: runs.rows,
        schedule_hour: retentionHour(),
      };
    });
  });

  api.put<{ Params: { tid: string; store: string } }>("/tenants/:tid/privacy/retention/:store", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const store = StoreParam.safeParse(req.params.store);
    if (!store.success) throw notFound("Data store");
    const b = parse(Put, req.body);
    const mode = b.days === null ? "report" : (b.mode ?? "report");
    return ctx.db.tenant(tid, async (tx) => {
      const before = (await settings(tx, tid)).find((s) => s.store === store.data)!;
      const r = await tx.query<Setting>(
        `INSERT INTO privacy_retention (tenant_id, store, days, mode, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, store) DO UPDATE SET days = EXCLUDED.days, mode = EXCLUDED.mode,
           updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING store, days, mode, updated_at`, [tid, store.data, b.days, mode, principal.id]);
      await audit(tx, tid, principal.id, "privacy.retention_changed", `privacy_retention:${store.data}`, {
        before: { days: before.days, mode: before.mode }, after: { days: b.days, mode },
      });
      return r.rows[0]!;
    });
  });

  api.post<{ Params: { tid: string } }>("/tenants/:tid/privacy/retention/run", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Run, req.body ?? {});
    const apply = b.apply === true;
    if (apply && b.days !== undefined) throw badRequest("Save the period first", [{ field: "days", message: "Only a preview can use a period that is not saved" }]);
    if (b.days !== undefined && !b.store) throw badRequest("Choose a data store", [{ field: "store", message: "A preview period applies to one store" }]);
    const all = await ctx.db.tenant(tid, (tx) => settings(tx, tid));
    const chosen = all.filter((s) => !b.store || s.store === b.store);
    const items: RunRow[] = [];
    for (const s of chosen) {
      const days = b.days ?? s.days;
      if (days === null) continue;
      if (apply && s.mode !== "apply") {
        if (b.store) {
          throw new Problem(409, "retention_report_only", "Removal is off for this store",
            "This store only reports what is past its period. Choose \"Remove\" for it first, then run again.");
        }
        continue;
      }
      items.push(await runStore(ctx.db, tid, s.store, days, apply, "manual", principal.id));
    }
    if (b.store && items.length === 0) {
      throw badRequest("No period set", [{ field: "days", message: "Set how many days this store keeps data, or give days for a preview" }]);
    }
    return { apply, items };
  });
}

/** Hour of the day (appliance local time) for the daily run: PRIVACY_RETENTION_HOUR, default 3. */
export function retentionHour(): number {
  const h = Number(process.env.PRIVACY_RETENTION_HOUR ?? "3");
  return Number.isInteger(h) && h >= 0 && h < 24 ? h : 3;
}

/**
 * Daily run: at the configured hour, every company that set a period gets one run per store, in the store's
 * mode. A store already run by the schedule in the last 20 hours is skipped, so a restart or a second
 * web-admin does not run it twice.
 */
export class RetentionKeeper {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  constructor(private db: Db, private hour: number,
    private log?: { info: (m: string) => void; warn: (o: unknown, m: string) => void }, private now: () => Date = () => new Date()) {}

  start() {
    this.timer = setInterval(() => void this.tick(), 5 * 60_000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.busy || this.now().getHours() !== this.hour) return;
    this.busy = true;
    try { await this.runAll(); } catch (e) { this.log?.warn({ err: e }, "data retention run"); } finally { this.busy = false; }
  }

  /** One pass over every company with a period set. Returns the runs made. */
  async runAll(): Promise<{ tenant_id: string; run: RunRow }[]> {
    const tenants = await this.db.platform((c) => c.query<{ t: string }>("SELECT t FROM privacy_retention_tenants() AS t"));
    const done: { tenant_id: string; run: RunRow }[] = [];
    for (const { t } of tenants.rows) {
      const due = await this.db.tenant(t, (tx) => tx.query<{ store: Store; days: number; mode: string }>(
        `SELECT s.store, s.days, s.mode FROM privacy_retention s
          WHERE s.tenant_id = $1 AND s.days IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM privacy_retention_runs r WHERE r.tenant_id = s.tenant_id AND r.store = s.store
                              AND r.trigger = 'schedule' AND r.started_at > now() - interval '20 hours')`, [t]));
      for (const s of due.rows) {
        try {
          const run = await runStore(this.db, t, s.store, s.days, s.mode === "apply", "schedule", null);
          done.push({ tenant_id: t, run });
        } catch (e) {
          this.log?.warn({ err: e, tenant: t, store: s.store }, "data retention run failed");
        }
      }
    }
    if (done.length) this.log?.info(`data retention: ${done.length} run(s) in ${tenants.rows.length} company(ies)`);
    return done;
  }
}
