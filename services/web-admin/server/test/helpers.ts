import pg from "pg";
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Db } from "../src/lib/db.js";
import { MemorySessions } from "../src/auth/sessions.js";
import { TokenIssuer } from "../src/auth/jwt.js";
import { Bus } from "../src/events/bus.js";
import { LiveHub } from "../src/live/hub.js";
import type { ClientDocs } from "../src/public/client-docs.js";
import { hashPassword } from "../src/auth/password.js";

/**
 * Integration tests need a PostgreSQL superuser connection to create a throw-away database
 * and apply the real schema (initdb 001 + migrations). Set TEST_PG_ADMIN_URL, e.g.
 *   TEST_PG_ADMIN_URL=postgres://postgres:pw@127.0.0.1:5432/postgres
 * Without it the database suites are skipped.
 */
export const ADMIN_URL = process.env.TEST_PG_ADMIN_URL;
const REPO = resolve(import.meta.dirname, "../../../..");
const APP_PASS = "test-app-pass";

export async function freshDatabase(): Promise<{ name: string; admin: pg.Client; host: string; port: number; drop: () => Promise<void> }> {
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  const name = `zc_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await root.query(`CREATE DATABASE ${name}`);
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${name}`;
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  // zen_app may already exist cluster-wide from an earlier run; 001 creates it, so drop first.
  const roleExists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'zen_app'")).rowCount;
  let sql001 = readFileSync(resolve(REPO, "deploy/compose/initdb/sql/001_schema.sql"), "utf8")
    .replace(/:"app_user"/g, "zen_app").replace(/:'app_pass'/g, `'${APP_PASS}'`).replace(/:"db_name"/g, name);
  if (roleExists) sql001 = sql001.replace(/CREATE ROLE zen_app LOGIN[^;]*;/, `ALTER ROLE zen_app PASSWORD '${APP_PASS}';`);
  await admin.query(sql001);
  // Every migration in order, as migrate.sh applies them, so other services' changes are covered too.
  // Same bookkeeping table as migrate.sh, since some migrations read or tidy it.
  await admin.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const dir = resolve(REPO, "deploy/compose/migrations");
  for (const f of readdirSync(dir).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort()) {
    const sql = readFileSync(resolve(dir, f), "utf8");
    const version = f.replace(/\.sql$/, "");
    await admin.query(`BEGIN; ${sql}; INSERT INTO schema_migrations (version) VALUES ('${version}'); COMMIT;`);
  }
  return {
    name,
    admin,
    host: u.hostname,
    port: Number(u.port || 5432),
    drop: async () => {
      await admin.end();
      await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await root.end();
    },
  };
}

export async function makeApp(dbInfo: { name: string; host: string; port: number }, opts: { simulate?: boolean; deployment?: "appliance" | "multi"; siteCompany?: string; livekit?: boolean; webRoot?: string; sharedAnswerMs?: number; publicUrl?: string; aiClients?: ClientDocs } = {}) {
  const cfg = loadConfig({
    NODE_ENV: "test",
    PGHOST: process.env.TEST_PGHOST ?? dbInfo.host,
    PGPORT: String(dbInfo.port),
    POSTGRES_DB: dbInfo.name,
    APP_DB_USER: "zen_app",
    APP_DB_PASSWORD: APP_PASS,
    LIVE_SIMULATOR: opts.simulate ? "1" : "0",
    WEB_ROOT: opts.webRoot ?? "/nonexistent",
    // Most suites check isolation between two companies, so they run as a multi-company install;
    // appliance.test.ts covers the default one-company appliance.
    ZC_DEPLOYMENT: opts.deployment ?? "multi",
    ...(opts.siteCompany ? { ZC_SITE_COMPANY: opts.siteCompany } : {}),
    ...(opts.publicUrl ? { PUBLIC_URL: opts.publicUrl } : {}),
    // Meetings: point at a LiveKit (or a test stand-in) given by the test's environment.
    ...(opts.livekit ? { LIVEKIT_URL: process.env.LIVEKIT_URL, LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY, LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET } : {}),
  });
  if (opts.sharedAnswerMs !== undefined) cfg.sharedAnswerMs = opts.sharedAnswerMs;
  const db = new Db(cfg.db);
  const sessions = new MemorySessions(3600);
  const { issuer } = await TokenIssuer.create(null);
  const bus = await Bus.create(null);
  const live = new LiveHub(bus, db, { simulate: !!opts.simulate });
  const app = await buildApp({ cfg, db, sessions, issuer, bus, live, ...(opts.aiClients ? { aiClients: opts.aiClients } : {}) });
  app.log.level = "silent";
  const events: Array<{ subject: string; type: string; data: any }> = [];
  bus.subscribe("zc.>", (subject, env) => events.push({ subject, type: env.type, data: env.data }));
  return {
    app, db, bus, live, events, issuer, cfg,
    close: async () => { live.stop(); await app.close(); await db.close(); },
  };
}

export async function bootstrapAdmin(db: Db, email = "root@zc.test", password = "Root-Passw0rd!") {
  const h = await hashPassword(password);
  await db.platform((c) => c.query("SELECT auth_bootstrap_admin($1, 'Root', $2)", [email, h]));
  return { email, password };
}

type App = Awaited<ReturnType<typeof makeApp>>["app"];

/** A cookie-carrying client for app.inject. */
export function client(app: App) {
  let cookie = "";
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({
      method: method as any,
      url: `/api/v1${url}`,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { "x-requested-with": "zenconnect" } : {}), ...headers },
      ...(body !== undefined ? { payload: body as any } : {}),
    });
    const set = res.headers["set-cookie"];
    if (set) cookie = String(Array.isArray(set) ? set[0] : set).split(";")[0]!;
    const json = String(res.headers["content-type"] ?? "").includes("json");
    return { status: res.statusCode, body: res.body ? (json ? JSON.parse(res.body) : res.rawPayload) : null, headers: res.headers };
  };
  return {
    get: (u: string, h?: Record<string, string>) => call("GET", u, undefined, h),
    post: (u: string, b: unknown = {}, h?: Record<string, string>) => call("POST", u, b, h),
    patch: (u: string, b: unknown) => call("PATCH", u, b),
    put: (u: string, b: unknown) => call("PUT", u, b),
    del: (u: string, h?: Record<string, string>) => call("DELETE", u, undefined, h),
    login: (email: string, password: string) => call("POST", "/auth/login", { email, password }),
    /** Headers a signed-in browser sends, for raw app.inject calls. */
    headers: (): Record<string, string> => ({ ...(cookie ? { cookie } : {}), "x-requested-with": "zenconnect" }),
  };
}

/**
 * Links a directory, so a test can put a path inside a tenant's folder that really points outside it.
 * Windows makes a junction, which needs no privilege; elsewhere a symlink.
 */
export function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Symlinks a file. Windows allows file symlinks only with Developer Mode or as administrator, so
 * there this returns false instead of failing; the directory-link checks still run.
 */
export function linkFile(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return false;
    throw e;
  }
}
