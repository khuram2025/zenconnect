/**
 * System page (build plan P6-03, P6-04, P6-09, P6-13). Serves dist/web with an in-memory stand-in for the
 * ops service (the shapes in services/ops/openapi.yaml) holding synthetic data, and checks:
 *   - Status: tiles (alerts firing, services up, free disk, last good backup), a down service named, the
 *     firing alert listed, services grouped, data stores, certificates, the support bundle downloads;
 *   - Alerts: firing list, Acknowledge reaches the API, rules table, channels with a field error from the
 *     server, a Teams channel without its webhook marked, what became of each message;
 *   - Logs: search and level reach the API, lines show;
 *   - Backups: failed backup and passed restore drill;
 *   - Licence: grace state with its warning, calls never stopped, usage bars, install sends the file;
 *   - Change history: list with who, the change dialog with before/after, Revert reaches the API;
 *   - Export and import: download, chosen file is sent as the exact bytes, check result, Apply;
 *   - Status: the standby server; Backups: a takeover with its time;
 *   - Capacity: figures, range in the request, a figure close to its limit marked, table view;
 *   - Public page tab: switch and name with the server's field error, publishing and ending a notice;
 *   - /status without signing in: English and Arabic (right to left), a part that is down, notices, a page that
 *     is off, a server that does not answer; nothing but /status-page is asked with the page open;
 *   - ?tab= deep links and the Audit log page's link to the history; the page opens under the Audit log
 *     menu item (/audit/system) until the menu has a System item, so a supervisor gets the access notice;
 *   - axe (WCAG 2.1 A/AA), light and dark, 320/768/1440 px, no sideways scroll; axe on every tab at 1440.
 *
 *   npm run build && npx tsx e2e/system.e2e.ts      (SHOT=dir saves screenshots)
 */
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const me = (roles: string[], name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "ops@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const now = Date.now();
const ago = (s: number) => new Date(now - s * 1000).toISOString();
const svcRow = (name: string, group: string, label: string, state = "up", extra: Record<string, unknown> = {}) => ({ name, group, label, check: "http", state, latency_ms: 4 + name.length, ...extra });
const firingAlert = { id: 41, tenant_id: TID, rule: "queue_no_agents", subject: "queue:support", severity: "critical", state: "firing", summary: "Queue Support has 3 callers waiting and no agent signed in", started_at: ago(600), last_seen_at: ago(5) };
let acked = false;
const status = () => ({
  at: ago(3), site: true, hostname: "zc-appliance", version: "1.0.0-dev",
  services: [
    svcRow("postgres", "data", "Database"), svcRow("nats", "data", "Event bus"), svcRow("valkey", "data", "Cache"),
    svcRow("kamailio", "telephony", "SIP proxy"), svcRow("pbx-control", "telephony", "Phone system control"),
    svcRow("acd", "contact_center", "Queues and routing"), svcRow("channels", "contact_center", "Messaging channels", "down", { detail: "connection refused" }),
    svcRow("ai-gateway", "ai", "AI gateway"), svcRow("voice-agent", "ai", "AI voice agents", "down", { optional: true }),
    svcRow("web-admin", "apps", "Console"),
  ],
  postgres: { up: true, connections: 41, max_connections: 200, size_bytes: 2_400_000_000 },
  nats: { up: true, jetstream: true, storage_used: 120_000_000, storage_reserved: 1_073_741_824, connections: 17 },
  disks: [{ name: "data", total_bytes: 40_000_000_000, free_bytes: 14_000_000_000 }],
  certificates: [{ name: "server.pem", subject: "CN=zc-appliance", not_after: new Date(now + 20 * 86_400_000).toISOString() }],
  trunks: [{ id: "t1", name: "Main carrier", state: "up" }],
  queues: [{ id: "q1", name: "Support", waiting: 3, longest_wait_seconds: 140, agents_logged_in: 0, below_target: ["service_level"] }],
  connectors: [{ id: "c1", name: "Northwind orders", kind: "sandbox", status: "ok" }],
  ai_providers: [{ id: "p1", name: "Default", provider: "mock", status: "ok" }],
  alerts_firing: acked ? [{ ...firingAlert, acked_at: ago(1), acked_by: "u1" }] : [firingAlert],
  licence: { state: "grace" },
  standby: { at: ago(2), node: "b", role: "active", floating_address: "10.0.0.10/24", peer: { name: "a", reachable: true, role: "copying", ready: false }, witness: { name: "w", reachable: true, ready: false }, last_takeover: { at: ago(7200), from: "a", to: "b", reason: "failure", seconds: 16.2 } },
  backups: { configured: true, last_backup: { id: "b2", kind: "backup", started_at: ago(3600), ok: false, error: "backup target /mnt/backup is not there (not mounted?)" }, last_success: ago(90_000), last_restore_test: { id: "r1", kind: "restore_test", started_at: ago(86400 * 9), ok: true, duration_ms: 412_000 }, last_restore_ok: ago(86400 * 9) },
});
const rules = { items: [
  { id: "service_down", severity: "critical", area: "Services", title: "A service is down", when: "A required service fails its check", for: "1 minute", action: "Open System status and restart the service." },
  { id: "queue_no_agents", severity: "critical", area: "Queues", title: "Callers wait with no agent", when: "Callers waiting and no agent signed in", for: "2 minutes", action: "Ask a supervisor to sign agents in." },
  { id: "backup_failed", severity: "critical", area: "Backups", title: "Backup failed", when: "The last scheduled backup failed", for: "0 seconds", action: "See the runbook." },
] };
let channels: Array<Record<string, unknown>> = [
  { id: "ch1", tenant_id: TID, kind: "email", name: "Network operations", target: "noc@example.com", min_severity: "warning", enabled: true, configured: true, delivery: "sent" },
  { id: "ch2", tenant_id: TID, kind: "teams", name: "Ops channel", target_hint: "https://…", min_severity: "critical", enabled: true, configured: false, delivery: "mocked" },
];
const notifications = { items: [
  { id: 10, alert_id: 41, kind: "email", transition: "fired", status: "queued", rendered: "Subject: queued one", created_at: ago(500), channel: "Network operations" },
  { id: 9, alert_id: 40, kind: "email", transition: "fired", status: "sent", rendered: "Subject: sent one", created_at: ago(520), channel: "Network operations" },
  { id: 8, alert_id: 39, kind: "email", transition: "fired", status: "failed", error: "The company's e-mail delivery is off or not set up (SMTP & email)", rendered: "Subject: failed one", created_at: ago(540), channel: "Network operations" },
  { id: 7, alert_id: 41, kind: "teams", transition: "fired", status: "mocked", rendered: "Subject: [critical] Callers wait with no agent\n\nQueue Support has 3 callers waiting", created_at: ago(590), channel: "Ops channel" },
] };
const logLines = [
  { at: ago(30), service: "channels", level: "error", message: "dial tcp 10.0.0.5:5432: connection refused" },
  { at: ago(60), service: "acd", level: "warn", message: "queue support below target" },
];
const recovered = { id: "s1", kind: "restore", started_at: ago(86400 * 20), ok: true, file_name: "zenconnect-zc-appliance-20261201T023000Z.zcbackup", duration_ms: 212_000,
  report: { steps: [{ name: "unpack", seconds: 12 }, { name: "stop", seconds: 9 }, { name: "files", seconds: 30 }, { name: "database", seconds: 101 }, { name: "start", seconds: 60 }] } };
const backups = () => ({ summary: { ...status().backups, last_recovery: recovered }, runs: [
  { id: "t1", kind: "takeover", started_at: ago(7216), ok: true, duration_ms: 16_200, report: { from: "a", to: "b", reason: "failure" } },
  { id: "b2", kind: "backup", started_at: ago(3600), ok: false, error: "backup target /mnt/backup is not there (not mounted?)" },
  { id: "b1", kind: "backup", started_at: ago(90_000), ok: true, file_name: "zenconnect-zc-appliance-20261215T023000Z.zcbackup", size_bytes: 52_000_000, encrypted: true, duration_ms: 31_000 },
  { id: "r1", kind: "restore_test", started_at: ago(86400 * 9), ok: true, duration_ms: 412_000, report: { tables: 312, rows_counted: 48210, target_minutes: 120, steps: [{ name: "unpack", seconds: 40.2 }, { name: "database", seconds: 371.1 }] } },
  recovered,
], status_dir_mounted: true });
const licence = { status: {
  state: "grace", days_left: -3,
  licence: { id: "LIC-0001", customer: "Northwind Demo", expires_at: ago(86400 * 3), not_before: ago(86400 * 365), limits: { agents: 25, ai_agents: 2, channels: 3 }, features: null },
  usage: { agents: 27, ai_agents: 1, channels: 3 }, limits: { agents: 25, ai_agents: 2, channels: 3 }, can_add: { agents: true, ai_agents: true, channels: true },
  warnings: [{ code: "expired", severity: "critical", message: "The licence expired 3 days ago. Warnings only for 27 more days: calls are not affected." }, { code: "over_limit", severity: "warning", resource: "agents", message: "27 agents in use, the licence allows 25." }],
  calls_affected: false,
}, history: [{ id: "h1", licence_id: "LIC-0001", customer: "Northwind Demo", expires_at: ago(86400 * 3), installed_at: ago(86400 * 360) }], appliance_id: "zc-3f9a1c2b7d", trusted_keys: ["k1"] };
let reverted = false;
const changes = () => ({ items: [
  ...(reverted ? [{ id: 902, at: ago(1), table: "acd_queues", area: "Queues", label: "Queue", op: "update", key: { id: "q1" }, old: { max_wait_seconds: 600 }, new: { max_wait_seconds: 300 }, changed: ["max_wait_seconds"], actor_id: "u1", actor_name: "Nadia Admin", revert_of: 901, name: "Support" }] : []),
  { id: 901, at: ago(900), table: "acd_queues", area: "Queues", label: "Queue", op: "update", key: { id: "q1" }, old: { max_wait_seconds: 300 }, new: { max_wait_seconds: 600 }, changed: ["max_wait_seconds"], actor_id: "u2", actor_name: "Sam Admin", name: "Support", ...(reverted ? { reverted_by: 902 } : {}) },
  { id: 900, at: ago(1800), table: "ivr_flows", area: "IVR", label: "IVR flow", op: "insert", key: { id: "f1" }, new: { id: "f1", name: "Main menu", tenant_id: TID }, changed: [], actor_app: "ivr-studio", name: "Main menu" },
], next_before: null });
const steps = 144;
const series = (f: (i: number) => number) => Array.from({ length: steps }, (_, i) => (i < 30 || (i > 60 && i < 66) ? null : Math.round(f(i) * 100) / 100));
const wave = (i: number) => Math.max(0, Math.sin((i - 40) / 14));
const metrics = (range: string) => {
  const max = { call_legs: series((i) => 12 + 90 * wave(i)), audio_ports_pct: series((i) => 6 + 78 * wave(i)), cpu_pct: series((i) => 9 + 40 * wave(i)), memory_pct: series(() => 58), queue_waiting: series((i) => Math.round(6 * wave(i))),
    db_connections_pct: series(() => 21), session_store_pct: series(() => 3), disk_pct: series((i) => 60 + i / 30) };
  return { range, step_seconds: 600, at: Array.from({ length: steps }, (_, i) => new Date(now - (steps - 1 - i) * 600_000).toISOString()), max,
    avg: { ...max, "up.calls": series(() => 100), "up.queues": series((i) => (i === 80 ? 40 : 100)) },
    now: { call_legs: 101, audio_ports_pct: 83.4, cpu_pct: 46.2, memory_pct: 58, queue_waiting: 2, db_connections_pct: 21, session_store_pct: 3, disk_pct: 64.7 }, load: { call_legs: 101, ports_used: 3016, ports_total: 3616, mem_total_bytes: 16e9 } };
};
type Note = { id: string; kind: string; title_en: string; title_ar: string; body_en: string; body_ar: string; starts_at: string; ends_at: string | null };
let pageSettings = { enabled: false, name_en: "", name_ar: "" };
let notes: Note[] = [
  { id: "00000000-0000-4000-8000-0000000000a1", kind: "maintenance", title_en: "New phone lines", title_ar: "خطوط هاتف جديدة", body_en: "Calls may end once.", body_ar: "قد تنقطع المكالمات مرة واحدة.", starts_at: ago(-86400), ends_at: ago(-90000) },
  { id: "00000000-0000-4000-8000-0000000000a2", kind: "incident", title_en: "No outside calls", title_ar: "", body_en: "The carrier had a fault.", body_ar: "", starts_at: ago(86400 * 3), ends_at: ago(86400 * 3 - 1800) },
];
let publicMode: "normal" | "silent" = "normal";
const publicPage = () => ({
  name_en: pageSettings.name_en, name_ar: pageSettings.name_ar, checked_at: ago(4), state: "down",
  components: ["calls", "queues", "console", "messages", "meetings", "assistants", "reports"].map((id, k) => ({
    id, state: id === "messages" ? "down" : id === "queues" ? "degraded" : "up", uptime_pct: 99.996 - k / 7,
    days: Array.from({ length: 90 }, (_, i) => (i < 20 ? null : i === 70 && k < 3 ? 93.1 : i === 80 && k === 0 ? 99.2 : 100)) })),
  notices: notes,
});
const EXPORT = '{"format":"zenconnect-config/v1","schema":"094","tables":{"acd_queues":[{"id":"q1","sla":80.50}]},"sha256":"ab"}';

const seen: string[] = [];
const bodies: Record<string, string> = {};
const read = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const full = req.url ?? "/";
    const path = decodeURIComponent(full.split("?")[0]!);
    const method = req.method ?? "GET";
    const json = (code: number, b: unknown) => res.writeHead(code, { "content-type": code >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const base = `/api/v1/svc/ops/tenants/${TID}/`;
      if (path.startsWith(base)) {
        const p = path.slice(base.length);
        seen.push(`${method} ${p}${full.includes("?") ? "?" + full.split("?")[1] : ""}`);
        if (method !== "GET") bodies[`${method} ${p}`] = await read(req);
        if (p === "system/status") return json(200, status());
        if (p === "system/alerts") return json(200, { items: full.includes("state=resolved") ? [] : status().alerts_firing, next_before: null });
        if (p === "system/alerts/41/ack" && method === "POST") { acked = true; return json(200, { id: 41, acked_at: ago(0) }); }
        if (p === "system/alert-rules") return json(200, rules);
        if (p === "system/channels" && method === "GET") return json(200, { items: channels });
        if (p === "system/channels" && method === "POST") {
          const b = JSON.parse(bodies[`${method} ${p}`] || "{}");
          if (!String(b.target).includes("@")) return json(422, { status: 422, code: "validation", title: "Check the highlighted fields", errors: [{ field: "target", message: "Enter an e-mail address" }] });
          channels = [...channels, { id: "ch3", tenant_id: TID, kind: b.kind, name: b.name, target: b.target, min_severity: b.min_severity, enabled: true, configured: true, delivery: "sent" }];
          return json(201, { id: "ch3" });
        }
        if (p === "system/notifications") return json(200, notifications);
        if (p === "system/logs") return json(200, { items: full.includes("q=refused") ? logLines.slice(0, 1) : logLines, services: ["acd", "channels"], stats: { days: 2, retention_days: 14 } });
        if (p === "system/support-bundle") return res.writeHead(200, { "content-type": "application/gzip", "content-disposition": 'attachment; filename="zenconnect-support-20261216-101500.tar.gz"' }).end(Buffer.from([0x1f, 0x8b, 0, 0]));
        if (p === "system/metrics") return json(200, metrics(new URLSearchParams(full.split("?")[1]).get("range") ?? "24h"));
        if (p === "system/status-page" && method === "GET") return json(200, { settings: pageSettings, notices: notes });
        if (p === "system/status-page" && method === "PUT") {
          const b = JSON.parse(bodies[`${method} ${p}`] || "{}");
          if (b.enabled && !b.name_en) return json(422, { status: 422, code: "validation", title: "Check the highlighted fields", errors: [{ field: "name_en", message: "Enter the name people know you by." }] });
          pageSettings = b;
          return json(200, { ok: true });
        }
        if (p === "system/status-page/notices" && method === "POST") {
          const b = JSON.parse(bodies[`${method} ${p}`] || "{}");
          notes = [{ starts_at: ago(0), ...b, id: "00000000-0000-4000-8000-0000000000a3" }, ...notes];
          return json(201, notes[0]);
        }
        const nid = /^system\/status-page\/notices\/(.+)$/.exec(p)?.[1];
        if (nid && method === "PUT") { notes = notes.map((n) => (n.id === nid ? { ...n, ...JSON.parse(bodies[`${method} ${p}`] || "{}") } : n)); return json(200, {}); }
        if (nid && method === "DELETE") { notes = notes.filter((n) => n.id !== nid); return res.writeHead(204).end(); }
        if (p === "system/backups") return json(200, backups());
        if (p === "system/licence" && method === "GET") return json(200, licence);
        if (p === "system/licence" && method === "POST") return json(201, { installed: { id: "LIC-0002" }, status: licence.status });
        if (p === "config/tables") return json(200, { items: [{ table: "acd_queues", area: "Queues", label: "Queue", exportable: true }, { table: "ivr_flows", area: "IVR", label: "IVR flow", exportable: true }] });
        if (p === "config/changes") return json(200, changes());
        if (p === "config/changes/901/revert" && method === "POST") { reverted = true; return json(200, { reverted: 901, change_id: 902 }); }
        if (p === "config/export") return res.writeHead(200, { "content-type": "application/json" }).end(EXPORT);
        if (p === "config/import") {
          const dry = full.includes("dry_run=1");
          return json(200, { id: "imp1", dry_run: dry, applied: !dry, warnings: ["Secrets are not in exports: enter webhook addresses again on this appliance."],
            totals: { inserted: 1, updated: 2, unchanged: 30, failed: 0 },
            tables: [{ table: "acd_queues", label: "Queues", inserted: 0, updated: 2, unchanged: 3, failed: 0 }, { table: "ivr_flows", label: "IVR flows", inserted: 1, updated: 0, unchanged: 0, failed: 0 }] });
        }
        return json(404, { title: "Not found", status: 404, detail: "No such route" });
      }
      if (path === "/api/v1/status-page") {
        seen.push(`${method} status-page`);
        if (publicMode === "silent") return json(503, { title: "The status is not known", status: 503 });
        return pageSettings.enabled ? json(200, publicPage()) : json(404, { title: "Status page not found", status: 404 });
      }
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "ops", available: true }] });
      if (path.startsWith(`/api/v1/tenants/${TID}/audit`)) return json(200, path.endsWith("/integrity") ? { last_check: null, last_nightly: null, head: null, unsealed: 0 } : { items: [], next_cursor: null });
      return json(404, { title: "Not found", status: 404, detail: "No such route" });
    }
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // shared main/Table scroller finding, fixed on the integration branch (see e2e/ai-agents.e2e.ts)
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}
const flat = async (page: Page, sel = "main") => (await page.locator(sel).first().innerText()).replace(/\s+/g, " ");
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: false });
async function openTab(page: Page, name: string) {
  await tab(page, name).click();
  await page.waitForTimeout(150);
}
async function waitFor(fn: () => boolean, ms = 5000) {
  const t = Date.now();
  while (!fn() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50));
  return fn();
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
const shots = process.env.SHOT;
try {
  // ---- admin ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce", bypassCSP: true, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/audit/system");
    await page.getByRole("list", { name: "Alerts firing" }).waitFor();

    // Status.
    check(await tab(page, "Status").getAttribute("aria-selected") === "true", "Status is the first tab");
    const st = await flat(page);
    check(st.includes("Alerts firing 1 1 critical"), "tile: one alert firing, critical", st.slice(0, 500));
    check(st.includes("Services 8 of 10 up") && st.includes("Down: Messaging channels"), "tile: services up, the down one named (optional one not counted as down)", st.slice(0, 600));
    check(st.includes("Free disk space 35%"), "tile: free disk space");
    check(st.includes("Last good backup") && st.includes("The last run failed"), "tile: last good backup says the last run failed");
    check(st.includes("Queue Support has 3 callers waiting and no agent signed in"), "firing alert listed under Needs attention");
    const chan = page.locator("li[data-service=channels]");
    check(await chan.getAttribute("data-state") === "down" && (await chan.innerText()).includes("down"), "down service shows down");
    check((await page.locator("li[data-service=voice-agent]").innerText()).includes("not running"), "optional service that is off says not running");
    check(st.includes("41 of 200 connections") && st.includes("17 clients"), "data stores: database and event bus");
    check(st.includes("server.pem") && /\b(19|20) days left\b/.test(st), "certificate with days left");
    check(st.includes("Trunk Main carrier") && st.includes("Queue Support") && st.includes("Northwind orders"), "trunks, queues, connections listed");
    const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
    await page.getByRole("button", { name: "Download" }).click();
    const d = await dl;
    check(d?.suggestedFilename() === "zenconnect-support-20261216-101500.tar.gz", "support bundle downloads with its file name", d?.suggestedFilename());
    if (shots) await page.screenshot({ path: join(shots, "system-status-1440.png"), fullPage: true });

    const sb = await flat(page, "ul[aria-label='Standby server']");
    check(sb.includes("Working server (b) working") && sb.includes("Standby server (a) not ready (copying)") && sb.includes("Witness (w) answers") && st.includes("b took over from a after 16 s without service, the other server had failed"), "standby server: both servers, the witness and the last takeover", sb);

    // Capacity.
    await openTab(page, "Capacity");
    await page.locator("[data-figure=call_legs]").waitFor();
    const ports = await flat(page, "[data-figure=audio_ports_pct]");
    check(ports.includes("83%") && ports.includes("3,016 of 3,616") && ports.includes("close to the limit"), "audio ports close to the limit are marked", ports);
    check(!(await flat(page, "[data-figure=cpu_pct]")).includes("close to the limit"), "a figure within its limit is not marked");
    check(await page.locator("[data-figure=call_legs] polyline").count() === 2, "a gap in the figures is a gap in the line");
    check((await flat(page, "ul[aria-label='Time each part worked']")).includes("Queues and menus 99.45%"), "time each part worked", await flat(page, "ul[aria-label='Time each part worked']"));
    await page.getByLabel("Time range").click();
    await page.getByRole("option", { name: "Last 7 days" }).click();
    check(await waitFor(() => seen.includes("GET system/metrics?range=7d")), "range reaches the API");
    if (shots) await page.screenshot({ path: join(shots, "system-capacity-1440.png"), fullPage: true });
    await page.getByText("Show the figures as a table").click();
    check(await page.getByRole("table", { name: "Highest value of each step" }).locator("tbody tr").count() === 109, "table with every measured step");
    check((await axe(page)).length === 0, "axe: capacity tab", await axe(page));

    // Status page: off, a name is needed, then on; notices.
    await openTab(page, "Public page");
    await page.getByLabel("Name in English").waitFor();
    check(await page.getByRole("switch").getAttribute("aria-checked") === "false" && await page.getByRole("link", { name: "Open" }).count() === 0, "the public page is off at first");
    await page.getByRole("switch").click();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Enter the name people know you by.").waitFor({ timeout: 3000 }).catch(() => {});
    check(await page.getByText("Enter the name people know you by.").isVisible() && !pageSettings.enabled, "a name is needed");
    await page.getByLabel("Name in English").fill("Northwind phones");
    await page.getByLabel("Name in Arabic (optional)").fill("هواتف نورثويند");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("link", { name: "Open" }).waitFor({ timeout: 3000 }).catch(() => {});
    check(pageSettings.enabled && await page.getByRole("link", { name: "Open" }).getAttribute("href") === "/status", "turned on, with a link to it");
    await page.getByRole("button", { name: "Write a notice" }).click();
    await page.getByLabel("Title in English").fill("Chat is down");
    await page.getByLabel("Title in Arabic (optional)").fill("المحادثة متوقفة");
    check((await axe(page)).length === 0, "axe: notice dialog", await axe(page));
    await page.getByRole("button", { name: "Publish" }).click();
    await page.getByRole("list", { name: "Notices" }).getByText("Chat is down").waitFor({ timeout: 3000 }).catch(() => {});
    check(JSON.parse(bodies["POST system/status-page/notices"] ?? "{}").ends_at === null, "notice published until further notice", bodies["POST system/status-page/notices"]);
    if (shots) await page.screenshot({ path: join(shots, "system-status-page-1440.png"), fullPage: true });
    check((await axe(page)).length === 0, "axe: status page tab", await axe(page));

    // Alerts.
    await openTab(page, "Alerts");
    await page.getByRole("list", { name: "Alert list" }).waitFor();
    check(await tab(page, "Alerts").getAttribute("aria-selected") === "true" && new URL(page.url()).search === "?tab=alerts", "Alerts tab is in the address", page.url());
    const al = await flat(page);
    check(al.includes("Callers wait with no agent") && al.includes("critical"), "alert shows its rule title and severity");
    await page.getByRole("button", { name: "Acknowledge" }).click();
    check(await waitFor(() => seen.includes("POST system/alerts/41/ack")), "Acknowledge reaches the API");
    await page.waitForTimeout(400);
    check((await flat(page)).includes("acknowledged"), "alert shows it was acknowledged");
    check(al.includes("Alert rules (3)") && al.includes("service_down") && al.includes("Open System status and restart the service."), "rules table with what to do");
    const ch = await flat(page, "ul[aria-label='Alert channels']");
    check(ch.includes("Network operations") && ch.includes("noc@example.com") && ch.includes("Ops channel") && ch.includes("webhook not entered"), "channels listed, Teams without webhook marked", ch);
    check(ch.split("recorded only").length === 2 && (await flat(page)).includes("E-mail alerts are sent through the company's mail account") && !(await flat(page)).includes("Sending is turned off"), "e-mail is sent, only Teams is marked recorded only", ch);
    await page.getByText("Messages written (4)").click();
    const mw = await flat(page, "ul[aria-label='Messages written']");
    check(["Waiting to be sent", "Sent", "Not sent", "Recorded only", "e-mail delivery is off or not set up"].every((x) => mw.includes(x)), "messages show waiting, sent, not sent with the reason, or recorded only", mw);
    await page.getByRole("button", { name: "Add channel" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name").fill("Night shift");
    await dlg.getByLabel("E-mail address").fill("not-an-address");
    await dlg.getByRole("button", { name: "Add channel" }).click();
    await dlg.getByText("Enter an e-mail address").waitFor({ timeout: 3000 }).catch(() => {});
    check(await dlg.getByText("Enter an e-mail address").isVisible() && await dlg.getByLabel("E-mail address").getAttribute("aria-invalid") === "true", "server field error shows on the address");
    if (shots) await page.screenshot({ path: join(shots, "system-channel-error-1440.png") });
    check((await axe(page)).length === 0, "axe: add channel dialog with an error", await axe(page));
    await dlg.getByLabel("E-mail address").fill("night@example.com");
    await dlg.getByRole("button", { name: "Add channel" }).click();
    await page.getByText("Night shift", { exact: true }).waitFor({ timeout: 3000 }).catch(() => {});
    check(await page.getByRole("list", { name: "Alert channels" }).getByText("Night shift", { exact: true }).isVisible(), "new channel listed");
    check(JSON.parse(bodies["POST system/channels"] ?? "{}").min_severity === "warning", "channel sent with its severity");
    const av = await axe(page);
    check(av.length === 0, "axe: alerts tab", av);

    // Logs.
    await openTab(page, "Logs");
    await page.getByRole("list", { name: "Log lines" }).waitFor();
    check((await flat(page)).includes("connection refused") && (await flat(page)).includes("Kept 14 days"), "log lines and retention shown");
    await page.getByLabel("Search the logs").fill("refused");
    await page.getByLabel("Search the logs").press("Enter");
    check(await waitFor(() => seen.some((s) => s.startsWith("GET system/logs?") && s.includes("q=refused") && s.includes("level=warn"))), "search and level reach the API");
    check((await axe(page)).length === 0, "axe: logs tab", await axe(page));

    // Backups.
    await openTab(page, "Backups");
    await page.getByRole("table", { name: "Backup runs" }).waitFor();
    const bk = await flat(page);
    check(bk.includes("Failed: backup target /mnt/backup is not there (not mounted?)"), "failed backup shows why");
    check(bk.includes("Takeover by the standby server") && bk.includes("From a to b, the other server had failed") && bk.includes("16 s"), "takeover with its time", bk);
    check(bk.includes("Restore drill") && bk.includes("312 tables, 48210 rows checked") && bk.includes("Restored and checked in 6 min 52 s (target 120 min)") && bk.includes("unpack 40 s, database 371 s"), "restore drill with its checks and time", bk);
    check(bk.includes("Time to recover the server") && bk.includes("3 min 32 s") && bk.includes("Server restored from a backup") && bk.includes("start services 60 s"), "full restore with its time", bk);
    check(bk.includes("zenconnect-zc-appliance-20261215T023000Z.zcbackup") && bk.includes("encrypted"), "backup file, encrypted");
    check((await axe(page)).length === 0, "axe: backups tab", await axe(page));

    // Licence.
    await openTab(page, "Licence");
    await page.getByTestId("licence-status").waitFor();
    const li = await flat(page);
    check(li.includes("Expired or over a limit: warnings only") && li.includes("Calls, chats and AI conversations are never stopped by the licence."), "grace state says calls are never stopped");
    check(li.includes("The licence expired 3 days ago") && li.includes("27 agents in use, the licence allows 25."), "licence warnings listed");
    check(li.includes("Agents27 of 25") || li.includes("Agents 27 of 25"), "usage against limits", li.slice(0, 800));
    check(li.includes("zc-3f9a1c2b7d"), "appliance id shown for ordering");
    await page.locator("input[aria-label='Licence file']").setInputFiles({ name: "northwind.lic", mimeType: "application/json", buffer: Buffer.from('{"format":"zenconnect-licence/v1","payload":"e30","signature":"AA"}') });
    check(await waitFor(() => !!bodies["POST system/licence"]), "install sends the licence file");
    check(JSON.parse(bodies["POST system/licence"] ?? "{}").format === "zenconnect-licence/v1", "licence file sent as it is");
    check((await axe(page)).length === 0, "axe: licence tab", await axe(page));

    // Change history.
    await openTab(page, "Change history");
    await page.getByRole("list", { name: "Settings changes" }).waitFor();
    const hi = await flat(page);
    check(hi.includes("Changed queue: Support (max wait seconds)") && hi.includes("Sam Admin"), "change says what and who", hi.slice(0, 600));
    check(hi.includes("Added ivr flow: Main menu") && hi.includes("System (ivr-studio)"), "system change says which service");
    await page.getByRole("button", { name: /Changed queue: Support/ }).click();
    const cd = page.getByRole("dialog");
    const cdt = (await cd.innerText()).replace(/\s+/g, " ");
    check(cdt.includes("max_wait_seconds 300 600") && cdt.includes("by Sam Admin"), "dialog shows before and after", cdt);
    check((await axe(page)).length === 0, "axe: change dialog", await axe(page));
    await cd.getByRole("button", { name: "Revert this change" }).click();
    check(await waitFor(() => seen.includes("POST config/changes/901/revert")), "Revert reaches the API");
    await page.getByText("revert", { exact: true }).waitFor({ timeout: 3000 }).catch(() => {});
    check(await page.getByText("reverted", { exact: true }).isVisible() && await page.getByText("revert", { exact: true }).isVisible(), "history shows the revert and the reverted change");
    await page.getByLabel("Search changes").fill("Support");
    await page.getByLabel("Search changes").press("Enter");
    check(await waitFor(() => seen.some((s) => s.startsWith("GET config/changes?") && s.includes("q=Support"))), "history search reaches the API");
    if (shots) await page.screenshot({ path: join(shots, "system-history-1440.png"), fullPage: true });

    // Export and import.
    await openTab(page, "Export and import");
    const ex = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
    await page.getByRole("button", { name: "Download settings" }).click();
    const exd = await ex;
    check(!!exd && /^zenconnect-settings-\d{4}-\d{2}-\d{2}\.json$/.test(exd.suggestedFilename()), "export downloads a dated settings file", exd?.suggestedFilename());
    await page.locator("input[aria-label='Settings file']").setInputFiles({ name: "test-appliance.json", mimeType: "application/json", buffer: Buffer.from(EXPORT) });
    await page.getByRole("button", { name: "Check" }).click();
    await page.getByTestId("import-result").waitFor();
    check(bodies["POST config/import"] === EXPORT, "import sends the exact bytes (80.50 stays 80.50)", bodies["POST config/import"]);
    check(seen.some((s) => s.startsWith("POST config/import?") && s.includes("dry_run=1") && s.includes("strict=1")), "Check is a dry run");
    const ir = await flat(page, "[data-testid=import-result]");
    check(ir.includes("Check passed: nothing has changed yet") && ir.includes("1 to add · 2 to update · 30 unchanged · 0 failed") && ir.includes("Secrets are not in exports"), "check result with totals and warnings", ir);
    await page.getByRole("button", { name: "Apply" }).click();
    check(await waitFor(() => seen.some((s) => s.startsWith("POST config/import?") && s.includes("dry_run=0"))), "Apply imports for real");
    await page.getByText("Imported", { exact: true }).waitFor({ timeout: 3000 }).catch(() => {});
    check(await page.getByText("Imported", { exact: true }).isVisible(), "result says imported");
    check((await axe(page)).length === 0, "axe: export and import tab", await axe(page));

    // End the notice.
    await openTab(page, "Public page");
    await page.getByRole("button", { name: "End now" }).click();
    check(await waitFor(() => !!notes.find((n) => n.title_en === "Chat is down")?.ends_at), "End now ends the notice");
    notes = notes.map((n) => (n.title_en === "Chat is down" ? { ...n, ends_at: null } : n));

    // Deep link and the Audit log link.
    await page.goto(url + "/audit/system?tab=licence");
    await page.getByTestId("licence-status").waitFor();
    check(await tab(page, "Licence").getAttribute("aria-selected") === "true", "?tab=licence opens the licence");
    await page.goto(url + "/audit");
    await page.getByRole("button", { name: "System and settings history" }).click();
    await page.getByRole("list", { name: "Settings changes" }).waitFor({ timeout: 5000 }).catch(() => {});
    check(new URL(page.url()).pathname === "/audit/system" && await tab(page, "Change history").getAttribute("aria-selected") === "true", "Audit log links to the change history", page.url());
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- supervisor ----
  // Until the menu has a System item (AppShell owner), the page opens under the admin-only Audit log item,
  // so a supervisor gets the access notice. The page itself already limits a supervisor to status, alerts,
  // backups and licence (server checks the same roles: services/ops/internal/server).
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/audit/system");
    await page.getByText("Settings access required").waitFor({ timeout: 10_000 }).catch(() => {});
    check(await page.getByText("Settings access required").isVisible() && !(await page.getByRole("tab", { name: "Change history" }).count()), "supervisor gets the access notice, no settings history");
    await ctx.close();
  }

  // ---- axe, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      for (const t of ["", "?tab=history"]) {
        await page.goto(url + "/audit/system" + t);
        await page.getByRole("list", { name: t ? "Settings changes" : "Alerts firing" }).waitFor();
        await page.waitForTimeout(300);
        const v = await axe(page);
        check(v.length === 0, `axe ${theme} ${width}px ${t || "status"}: no violations`, v);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(overflow <= 0, `${theme} ${width}px ${t || "status"}: no sideways scroll`, overflow);
      }
      if (shots && theme === "dark" && width !== 768) { await page.goto(url + "/audit/system"); await page.getByRole("list", { name: "Alerts firing" }).waitFor(); await page.screenshot({ path: join(shots, `system-dark-${width}.png`), fullPage: true }); }
      await ctx.close();
    }
  }

  // ---- the public page, without signing in ----
  session = null;
  for (const [w, lang, dark] of [[1280, "en", false], [390, "ar", true]] as const) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: shots ? 2 : 1, locale: lang === "ar" ? "ar-SA" : "en-GB", colorScheme: dark ? "dark" : "light", bypassCSP: true });
    if (dark) await ctx.addInitScript(() => document.documentElement.classList.add("dark"));
    const page = await ctx.newPage();
    const asked: string[] = [];
    page.on("request", (q) => { if (q.url().includes("/api/")) asked.push(new URL(q.url()).pathname); });
    await page.goto(url + "/status");
    await page.locator("[data-component=calls]").waitFor();
    const tx = await flat(page);
    const html = await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir, document.title].join("|"));
    if (lang === "en") {
      check(html === "en|ltr|Service status · Northwind phones", "public page in English", html);
      check(tx.includes("Something does not work") && tx.includes("Messages and team chat") && tx.includes("99.99% in 90 days"), "what is down, and uptime rounded down", tx.slice(0, 700));
      check(tx.indexOf("Chat is down") < tx.indexOf("New phone lines") && tx.indexOf("New phone lines") < tx.indexOf("No outside calls") && tx.includes("until further notice"), "notices now, planned and earlier");
    } else {
      check(html === "ar|rtl|حالة الخدمة · هواتف نورثويند", "public page in Arabic, right to left", html);
      check(tx.includes("يوجد جزء لا يعمل") && tx.includes("المكالمات الهاتفية") && tx.includes("المحادثة متوقفة"), "Arabic texts and notices", tx.slice(0, 700));
      check(await page.locator("h3[lang=en]", { hasText: "No outside calls" }).count() === 1, "a notice without Arabic text is shown as English");
    }
    check(await page.locator("[data-component=calls] [data-day=bad]").count() === 1 && await page.locator("[data-component=calls] [data-day=some]").count() === 1, "days with a problem are marked");
    check(asked.every((a) => a === "/api/v1/status-page"), "the public page asks for nothing else", asked);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${w}`);
    const av = await axe(page);
    check(av.length === 0, `axe: public page ${lang}`, av);
    if (shots) await page.screenshot({ path: join(shots, `status-${lang}-${w}.png`), fullPage: true });
    await page.getByRole("button", { name: lang === "en" ? "العربية" : "English" }).click();
    check(await page.evaluate(() => document.documentElement.dir) === (lang === "en" ? "rtl" : "ltr") && page.url().includes(`lang=${lang === "en" ? "ar" : "en"}`), "language button");
    publicMode = "silent";
    await page.goto(url + "/status?lang=en");
    await page.getByText("The status is not known", { exact: true }).waitFor({ timeout: 3000 }).catch(() => {});
    check((await flat(page)).includes("The server does not answer."), "a server that does not answer is not shown as fine");
    publicMode = "normal";
    pageSettings.enabled = false;
    await page.goto(url + "/status?lang=en");
    await page.getByText("There is no status page here").waitFor({ timeout: 3000 }).catch(() => {});
    check((await flat(page)).includes("It has not been turned on."), "a page that is off says so");
    pageSettings.enabled = true;
    await ctx.close();
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nALL PASS");
