import pg from "pg";
import type { Config } from "../config.js";

export type Tx = pg.PoolClient;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);

/**
 * PostgreSQL access as the non-superuser role zen_app.
 * Tenant work always runs in a transaction that sets app.tenant_id transaction-locally
 * (ADR 0003 §6), so a pooled connection can never carry one tenant into another request.
 */
export class Db {
  readonly pool: pg.Pool;

  constructor(cfg: Config["db"]) {
    this.pool = new pg.Pool({
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      password: cfg.password,
      max: cfg.max,
      application_name: "web-admin",
    });
  }

  private async tx<T>(tenantId: string | null, fn: (c: Tx) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      if (tenantId !== null) {
        if (!isUuid(tenantId)) throw new Error("invalid tenant id");
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      }
      const r = await fn(c);
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Runs fn with RLS scoped to one tenant. */
  tenant<T>(tenantId: string, fn: (c: Tx) => Promise<T>): Promise<T> {
    return this.tx(tenantId, fn);
  }

  /** No tenant set: only SECURITY DEFINER auth_* / platform_* functions return rows. */
  platform<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
    return this.tx(null, fn);
  }

  async ready(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
