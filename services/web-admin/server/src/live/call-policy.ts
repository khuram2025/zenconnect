import pg from "pg";
import type { Config } from "../config.js";
import type { Db } from "../lib/db.js";
import type { Bus } from "../events/bus.js";
import { makeEvent } from "../events/envelope.js";

/**
 * Forwards what the CDR pricing trigger (migration 032) raises: it calls pg_notify('zc_call_policy',
 * {tenant_id, alert_id | block_id, kind}). For each alert we publish zc.<tid>.callpolicy.alert with the
 * alert row and mark it notified; for each new block we publish zc.<tid>.pbx.routing.updated so the
 * dial plan stops the blocked calls at once (pbx-provisioner also resyncs every 60 s, and expired blocks
 * drop out on that resync).
 * Alerts the listener missed (web-admin down) are picked up by the sweep on start and every minute.
 */
export class CallPolicyForwarder {
  private client: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private cfg: Config["db"],
    private db: Db,
    private bus: Bus,
    private log: { warn: (o: unknown, m: string) => void } = { warn: () => {} },
  ) {}

  async start(): Promise<void> {
    await this.connect();
    await this.sweep().catch((e) => this.log.warn({ err: String(e) }, "call policy sweep failed"));
    this.timer = setInterval(() => void this.sweep().catch((e) => this.log.warn({ err: String(e) }, "call policy sweep failed")), 60_000);
    this.timer.unref();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const c = new pg.Client({ ...this.cfg, application_name: "web-admin-call-policy" });
    c.on("notification", (n) => void this.onNotify(n.payload ?? "").catch((e) => this.log.warn({ err: String(e) }, "call policy notification failed")));
    c.on("error", (e) => {
      this.log.warn({ err: String(e) }, "call policy listener lost its connection; reconnecting");
      this.client = null;
      setTimeout(() => void this.connect().catch(() => {}), 3000).unref();
    });
    try {
      await c.connect();
      await c.query("LISTEN zc_call_policy");
      this.client = c;
    } catch (e) {
      this.log.warn({ err: String(e) }, "call policy listener could not connect; retrying");
      setTimeout(() => void this.connect().catch(() => {}), 5000).unref();
    }
  }

  async onNotify(payload: string): Promise<void> {
    let m: { tenant_id?: string; alert_id?: string; block_id?: string; kind?: string };
    try {
      m = JSON.parse(payload);
    } catch {
      return;
    }
    if (!m.tenant_id) return;
    if (m.block_id) {
      const ev = makeEvent({ tenantId: m.tenant_id, domain: "pbx", event: "routing.updated", subject: `block/${m.block_id}`, data: { tenant_id: m.tenant_id, what: "blocks" } });
      await this.bus.publish(ev.subject, ev.envelope);
    }
    if (m.alert_id) await this.publishAlerts(m.tenant_id, m.alert_id);
  }

  /** Publishes not-yet-notified alerts (one, or all of a tenant). */
  private async publishAlerts(tid: string, id?: string): Promise<void> {
    const rows = await this.db.tenant(tid, (c) => c.query(
      `UPDATE call_policy_alerts SET notified_at = now()
        WHERE notified_at IS NULL AND ($1::uuid IS NULL OR id = $1)
        RETURNING id, kind, subject_type, subject_id, quota_id, message, data, created_at`,
      [id ?? null],
    ));
    for (const a of rows.rows) {
      const ev = makeEvent({ tenantId: tid, domain: "callpolicy", event: "alert", subject: `alert/${a.id}`, data: { ...a } });
      await this.bus.publish(ev.subject, ev.envelope);
    }
  }

  /** Alerts raised while nobody listened. */
  async sweep(): Promise<void> {
    const r = await this.db.platform((c) => c.query("SELECT DISTINCT tenant_id FROM call_policy_pending_alerts()"));
    for (const row of r.rows) await this.publishAlerts(row.tenant_id as string);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.client?.end().catch(() => {});
  }
}
