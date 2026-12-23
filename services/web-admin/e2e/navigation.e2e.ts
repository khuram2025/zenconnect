/**
 * Console menu checks (build plan P0-03). Serves dist/web with a stubbed API, signs in as an admin and
 * as an agent of a one-company appliance, and checks:
 *   - the admin's workspace has the expected groups and pages, with Integrations in Contact center, and the
 *     admin settings menu has its own, with AI agents (and its "N live" count) in Services;
 *   - an agent sees only the pages their role allows, and opening a supervisor page by its URL shows
 *     the access notice instead of the page;
 *   - the breadcrumb, and the Ctrl+K search entries of each view;
 *   - axe (WCAG 2.1 A/AA) on the AI agents page with the menu, light and dark, 320/768/1440 px.
 *
 *   npm run build && npx tsx e2e/navigation.e2e.ts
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

/** Workspace view of an administrator who is also an agent (AppShell.tsx sideNav, the console's own names and groups). */
const WORKSPACE: Record<string, string[]> = {
  Workspace: ["Home", "Calls", "Chat", "Meetings", "People", "Voicemail"],
  "Contact center": ["Agent workspace", "Inbox", "Quality", "Team call history", "Recordings", "Integrations"],
  Supervise: ["Live floor", "Live team", "Campaigns", "Analytics", "Call intelligence", "Reports"],
  Personal: ["Devices & QR", "Settings"],
};
/** Admin settings of the same person. AI agents is set up here; Integrations is not: it is in the workspace. */
const SETTINGS: Record<string, string[]> = {
  Administration: ["Overview", "Admin assistant", "Extensions", "SMTP & email", "Roles & permissions", "Users", "Departments and groups", "Desk phones"],
  Routing: ["Voice & chat", "Call rules and costs", "Dial codes and voicemail", "Queues", "Digital receptionist", "Business hours", "IVRs"],
  Services: ["AI agents", "Messaging channels", "AI models and keys", "Recording and AI", "Audit log"],
};
const AGENT: Record<string, string[]> = {
  Workspace: ["Home", "Calls", "Chat", "Meetings", "People", "Voicemail"],
  "Contact center": ["Agent workspace", "Inbox", "Quality"],
  Personal: ["Devices & QR", "Settings"],
};
// Workforce management: the plan for supervisors, an agent's own week.
WORKSPACE["Contact center"]!.splice(WORKSPACE["Contact center"]!.indexOf("Quality") + 1, 0, "My schedule");
WORKSPACE.Supervise!.push("Workforce");
AGENT["Contact center"]!.push("My schedule");

const me = (roles: string[], name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "nav@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const AI_LIVE = { live: 14, source: "demo", agents: [{ id: "noor", name: "Noor", languages: ["ar", "en"], live: 9 }, { id: "sami", name: "Sami", languages: ["en"], live: 5 }] };

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === `/api/v1/tenants/${TID}/ai-agents/live`) return json(200, AI_LIVE);
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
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
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The sidebar as {group: [labels]}, read from the desktop rail. */
async function menu(page: Page): Promise<Record<string, string[]>> {
  const nav = page.locator("aside.zc-sidebar nav");
  await nav.locator("a").first().waitFor();
  return nav.evaluate((el) => {
    const out: Record<string, string[]> = {};
    for (const g of Array.from(el.children)) {
      const head = g.children[0]?.textContent?.trim() ?? "";
      out[head] = Array.from(g.querySelectorAll("a span:first-of-type")).map((s) => s.textContent?.trim() ?? "");
    }
    return out;
  });
}

/** Opens the Ctrl+K search, checks that it finds each page, and closes it. */
async function finds(page: Page, labels: string[], where: string) {
  await page.keyboard.press("Control+k");
  const input = page.getByRole("dialog").locator("input").first();
  await input.waitFor();
  for (const label of labels) {
    await input.fill(label);
    check(await page.getByRole("option", { name: new RegExp(`^${label}`) }).first().isVisible(), `${where} search finds ${label}`, (await page.getByRole("dialog").innerText()).slice(0, 300));
  }
  await page.keyboard.press("Escape");
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  // ---- admin, workspace view, then admin settings ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/integrations");
    const got = await menu(page);
    // Group headings are upper-cased by CSS only; the DOM text is the group name.
    check(same(got, WORKSPACE), "admin menu shows the expected workspace and contact center pages", got);
    check((await page.locator("[data-workspace]").getAttribute("data-workspace")) === "user", "Integrations opens in the workspace view");
    check((await page.locator('aside.zc-sidebar a[aria-current="page"]').innerText()).includes("Integrations"), "menu marks Integrations as the current page");
    const place = (await page.locator("header.zc-bar").innerText()).replace(/\s+/g, " ");
    check(place.includes("Contact center") && place.includes("Integrations"), "breadcrumb: Contact center > Integrations", place.slice(0, 80));
    await finds(page, ["Integrations", "Call intelligence"], "workspace");

    // Admin settings has its own menu; Integrations stays in the workspace.
    await page.getByTestId("view-switch").click();
    await page.waitForFunction(() => document.querySelector("[data-workspace]")?.getAttribute("data-workspace") === "admin");
    const adminMenu = await menu(page);
    check(same(adminMenu, SETTINGS), "admin settings menu keeps settings only", adminMenu);
    await page.locator("aside.zc-sidebar").getByRole("link", { name: /^AI agents/ }).click();
    await page.waitForURL(/\/ai-agents$/);
    await page.getByRole("heading", { name: "AI agents" }).waitFor({ timeout: 5000 }).catch(() => {});
    check((await page.locator("[data-workspace]").getAttribute("data-workspace")) === "admin", "AI agents opens in admin settings");
    const badge = page.getByTestId("ai-live-count");
    await badge.waitFor({ timeout: 5000 }).catch(() => {});
    check((await badge.textContent().catch(() => null)) === "14 live", "AI agents shows the live count", await badge.textContent().catch(() => null));
    const crumb = (await page.locator("header.zc-bar").innerText()).replace(/\s+/g, " ");
    check(crumb.includes("Admin settings") && crumb.includes("AI agents"), "breadcrumb: Admin settings > AI agents", crumb.slice(0, 80));
    check(await page.getByRole("heading", { name: "AI agents" }).isVisible(), "AI agents page renders");
    check(await page.getByText("Noor").first().isVisible(), "AI agents page lists the agents");
    check((await page.locator('aside.zc-sidebar a[aria-current="page"]').innerText()).includes("AI agents"), "menu marks AI agents as the current page");
    await finds(page, ["AI agents", "AI models and keys"], "admin settings");
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- agent ----
  session = me(["agent"], "Omar Agent");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const asked: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/ai-agents/live")) asked.push(r.url()); });
    await page.goto(url + "/phone");
    const got = await menu(page);
    check(same(got, AGENT), "agent menu shows only permitted pages", got);
    check(!(await page.getByTestId("view-switch").count()), "agent has no Admin settings switch");
    for (const path of ["/ai-agents", "/integrations", "/wallboard", "/analytics"]) {
      await page.goto(url + path);
      const notice = page.getByRole("status").filter({ hasText: "access required" });
      await notice.waitFor({ timeout: 3000 }).catch(() => {});
      check(await notice.isVisible().catch(() => false), `agent opening ${path} gets the access notice`, [page.url(), (await page.locator("main").innerText().catch(() => "")).slice(0, 160)]);
    }
    check(asked.length === 0, "agent never asks for the AI live count", asked);
    await ctx.close();
  }

  // ---- axe: AI agents page with the menu, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/ai-agents");
      await page.getByRole("heading", { name: "AI agents" }).waitFor();
      if (width >= 1024) await page.getByTestId("ai-live-count").waitFor();
      await page.waitForTimeout(300);
      await page.addScriptTag({ content: AXE });
      const v = await page.evaluate(async () => {
        const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
        return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
      });
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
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
