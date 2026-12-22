/**
 * Integrations overview (build plan P3-11, deck slide "integrations"). Serves dist/web with an in-memory
 * stand-in for the integrations service (GET .../integrations/overview and .../tools/runs, the shapes in
 * services/integrations/openapi.yaml) holding synthetic Northwind systems, and checks:
 *   - four tiles: connected systems with their health, AI actions today, screen pops, approved actions;
 *   - a card per system with status, today's counts and a 12-hour activity line;
 *   - a connection that breaks turns red on the next poll (the page polls every 15 s) and the tile says
 *     a system needs attention; when it recovers it turns green again;
 *   - the live feed says who did what where, with Approved / Write / Failed / Undone badges;
 *   - actions per hour by AI agents, people and the system;
 *   - header buttons: Permissions opens the AI permissions tab, Connect a system the catalogue, Audit log
 *     the audit page; a supervisor sees the overview without the admin buttons;
 *   - axe (WCAG 2.1 A/AA), light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/integrations-overview.e2e.ts      (SHOT=dir saves screenshots)
 */
import { createServer } from "node:http";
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "int@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const C = { orders: "0b7f6a52-0001-4000-8000-000000000001", sf: "0b7f6a52-0002-4000-8000-000000000002", teams: "0b7f6a52-0003-4000-8000-000000000003", hook: "0b7f6a52-0004-4000-8000-000000000004", old: "0b7f6a52-0005-4000-8000-000000000005" };
const wave = (base: number) => Array.from({ length: 12 }, (_, i) => Math.round(base * (0.5 + 0.5 * Math.sin(i / 2)) + i * 2));
const now = Date.now();
const hourIso = (back: number) => new Date(Math.floor(now / 3_600_000) * 3_600_000 - back * 3_600_000).toISOString();
let hookStatus = "ok";
const overview = () => ({
  generated_at: new Date().toISOString(), time_zone: "UTC", health_interval_seconds: 45,
  connections: [
    { id: C.orders, name: "Northwind orders", connector: "sandbox", enabled: true, status: "ok", last_checked_at: new Date(now - 20_000).toISOString(), hourly: wave(80), today: { reads: 1842, writes: 126, screen_pops: 0, failed: 0, approved: 9 } },
    { id: C.sf, name: "Salesforce", connector: "salesforce", enabled: true, status: "ok", last_checked_at: new Date(now - 30_000).toISOString(), hourly: wave(60), today: { reads: 987, writes: 412, screen_pops: 640, failed: 2, approved: 0 } },
    { id: C.teams, name: "Microsoft Teams", connector: "teams", enabled: true, status: "ok", last_checked_at: new Date(now - 40_000).toISOString(), hourly: wave(20), today: { reads: 52, writes: 0, screen_pops: 0, failed: 0, approved: 0 } },
    { id: C.hook, name: "Ticketing webhook", connector: "webhook", enabled: true, status: hookStatus, status_detail: hookStatus === "ok" ? undefined : "connection refused", last_checked_at: new Date().toISOString(), hourly: wave(15), today: { reads: 0, writes: 88, screen_pops: 0, failed: hookStatus === "ok" ? 0 : 3, approved: 0 } },
    { id: C.old, name: "Old CRM", connector: "hubspot", enabled: false, status: "disabled", last_checked_at: null, hourly: new Array(12).fill(0), today: { reads: 0, writes: 0, screen_pops: 0, failed: 0, approved: 0 } },
  ],
  today: { ai_actions: 2914, ai_reads: 2410, ai_writes: 504, person_actions: 122, screen_pops: 1099, approved: 37, failed: hookStatus === "ok" ? 2 : 5 },
  hours: Array.from({ length: 24 }, (_, i) => ({ hour: hourIso(23 - i), ai: i < 8 ? 10 + i : 180 + ((i * 37) % 120), people: i < 8 ? 2 : 30 + ((i * 13) % 40), system: i < 8 ? 3 : 40 + ((i * 7) % 30) })),
});
const runs = () => ({
  items: [
    { id: "r1", tool: "create_booking", status: "succeeded", connection_id: C.orders, connector: "sandbox", source: "service:voice-agent", approved: false, created_at: new Date(now - 60_000).toISOString() },
    { id: "r2", tool: "update_case", status: "succeeded", connection_id: C.orders, connector: "sandbox", source: "service:copilot", approved: true, created_at: new Date(now - 120_000).toISOString() },
    { id: "r3", tool: "create_ticket", status: "failed", connection_id: C.hook, connector: "webhook", source: "service:voice-agent", approved: false, error: "connection refused", created_at: new Date(now - 180_000).toISOString() },
    { id: "r4", tool: "create_booking", status: "undone", connection_id: C.orders, connector: "sandbox", source: "service:channels", approved: false, undone_at: new Date(now - 200_000).toISOString(), created_at: new Date(now - 240_000).toISOString() },
  ],
  next_cursor: null,
});

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const base = `/api/v1/svc/integrations/tenants/${TID}/integrations`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "integrations", available: true }, { name: "ai-gateway", available: true }, { name: "voice-agent", available: true }] });
      if (path === `/api/v1/svc/voice-agent/tenants/${TID}/voice/sessions`) return json(200, { items: [], next_cursor: null });
      if (path === "/api/v1/svc/integrations/integrations/connectors") return json(200, { items: [] });
      if (path === `${base}/overview`) return json(200, overview());
      if (path === `${base}/tools/runs`) return json(200, runs());
      if (path.startsWith("/api/v1/svc/integrations/")) return json(200, { items: [], next_cursor: null });
      if (path.startsWith(`/api/v1/svc/ai-gateway/tenants/${TID}/ai/permissions`)) return json(200, { tools: [], items: [], actors: [], effects: [], can_edit: true, applies_within_seconds: 60 });
      if (path.startsWith(`/api/v1/tenants/${TID}/audit`)) return json(200, { items: [], next_cursor: null });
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
const systems = (page: Page) => page.getByRole("list", { name: "Connected systems" });
const sysCard = (page: Page, name: string) => systems(page).locator("li", { has: page.getByRole("heading", { name, exact: true }) });
async function open(page: Page, url: string) {
  await page.goto(url + "/integrations");
  await systems(page).waitFor();
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
const shots = process.env.SHOT;
try {
  // ---- admin ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await open(page, url);
    check(await page.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected") === "true", "overview is the first tab");
    const tiles = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(tiles.includes("Connected systems 4 all healthy · checked every minute"), "tile: 4 connected systems, all healthy, checked every minute", tiles.slice(0, 400));
    check(tiles.includes("Actions by AI agents today 2,914") && tiles.includes("2,410 look-ups, 504 updates"), "tile: AI actions today with look-ups and updates");
    check(tiles.includes("Screen pops for agents 1,099") && tiles.includes("Actions approved by a person 37"), "tiles: screen pops and approved actions");
    check(await systems(page).locator("li").count() === 5, "a card per system, paused one included");
    const sf = (await sysCard(page, "Salesforce").innerText()).replace(/\s+/g, " ");
    check(sf.includes("Connected") && sf.includes("987 reads · 412 updates · 640 screen pops · 2 failed today") && sf.includes("Activity, last 12 hours"), "system card: status, today's counts and 12-hour activity", sf);
    check(await sysCard(page, "Salesforce").locator("svg polyline").count() === 1, "system card draws its 12-hour line");
    check((await sysCard(page, "Old CRM").getAttribute("data-status")) === "disabled" && (await sysCard(page, "Old CRM").innerText()).includes("Paused"), "paused system shows Paused");

    // Feed.
    const feed = page.getByRole("list", { name: "Recent AI actions" });
    const rows = await feed.locator("li").allInnerTexts();
    const flat = rows.map((r) => r.replace(/\s+/g, " "));
    check(flat[0]?.includes("Voice agent") && flat[0].includes("Booked an appointment in Northwind orders") && flat[0].includes("Write"), "feed: who, what, where, Write", flat[0]);
    check(flat[1]?.includes("Copilot") && flat[1].includes("Approved"), "feed: an approved run is marked Approved", flat[1]);
    check(flat[2]?.includes("Opened a ticket in Ticketing webhook") && flat[2].includes("Failed"), "feed: a failed run is marked Failed", flat[2]);
    check(flat[3]?.includes("Chat assistant") && flat[3].includes("Undone"), "feed: an undone run is marked Undone", flat[3]);
    check(await page.getByText("Live", { exact: true }).isVisible(), "feed carries the Live pill");
    // Chart.
    const chart = page.locator("figure", { has: page.getByText("By AI agents") });
    check(await chart.isVisible() && (await chart.innerText()).includes("By people, one click"), "actions per hour: AI agents and people");
    if (shots) await page.screenshot({ path: join(shots, "integrations-overview-1440.png"), fullPage: true });

    // A system breaks: red on the next poll (15 s), the tile says so; then it recovers.
    hookStatus = "unreachable";
    const t0 = Date.now();
    await page.waitForSelector(`li[data-status=unreachable]`, { timeout: 20_000 }).catch(() => {});
    const red = sysCard(page, "Ticketing webhook");
    const redText = (await red.innerText()).replace(/\s+/g, " ");
    check((await red.getAttribute("data-status")) === "unreachable" && redText.includes("Can't reach it") && redText.includes("connection refused"), `broken system turns red with the reason (${Math.round((Date.now() - t0) / 1000)} s)`, redText);
    check((await red.getAttribute("class"))?.includes("border-danger") === true, "broken card has the red border");
    check(await page.getByText("1 need attention · checked every minute").isVisible(), "tile says one system needs attention");
    if (shots) await page.screenshot({ path: join(shots, "integrations-overview-broken-1440.png"), fullPage: true });
    hookStatus = "ok";
    await page.waitForSelector(`li[data-status=unreachable]`, { state: "detached", timeout: 20_000 }).catch(() => {});
    check((await red.getAttribute("data-status")) === "ok", "system turns green again once it answers");

    // Header buttons.
    await page.getByRole("button", { name: "Permissions" }).click();
    check(await page.getByRole("tab", { name: "AI permissions" }).getAttribute("aria-selected") === "true", "Permissions opens the AI permissions tab");
    await page.getByRole("button", { name: "Connect a system" }).click();
    check(await page.getByRole("tab", { name: "Add integration" }).getAttribute("aria-selected") === "true", "Connect a system opens the catalogue");
    await page.getByRole("button", { name: "Audit log" }).click();
    await page.waitForURL(/\/audit$/, { timeout: 5000 }).catch(() => {});
    check(new URL(page.url()).pathname === "/audit", "Audit log opens the audit page", page.url());
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- supervisor ----
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await open(page, url);
    check(await systems(page).locator("li").count() === 5, "supervisor sees the overview");
    check(!(await page.getByRole("button", { name: "Connect a system" }).count()) && !(await page.getByRole("button", { name: "Audit log" }).count()), "supervisor has no admin buttons");
    await ctx.close();
  }

  // ---- axe, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await open(page, url);
      await page.waitForTimeout(300);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      if (shots && width === 1440 && theme === "dark") await page.screenshot({ path: join(shots, "integrations-overview-dark-1440.png"), fullPage: true });
      await ctx.close();
    }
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
