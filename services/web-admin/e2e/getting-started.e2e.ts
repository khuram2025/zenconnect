/**
 * Getting started (build plan P6-10): the first-run checklist at /overview/getting-started and the card on the
 * Overview. Serves dist/web with a stubbed API (server/src/routes/getting-started.ts shapes, plus the ops
 * service's system/status for the appliance items) and checks:
 *   - the Overview shows "Getting started: n of m done" with the next thing to do, and leads to the page;
 *   - the page shows the four steps in order, done and open lines, Optional marks, the appliance's certificate,
 *     backups and licence lines, and each line links to its page;
 *   - without the ops service the company's lines still show; once everything required is done the page says
 *     "Ready to go live" and the Overview card is gone;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px; no sideways scroll.
 *
 *   npm run build && npx tsx e2e/getting-started.e2e.ts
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
const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin", "supervisor", "agent"], sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
type Item = { key: string; title: string; done: boolean; optional: boolean; detail: string; to: string };
const it = (key: string, title: string, done: boolean, detail: string, to: string, optional = false): Item => ({ key, title, done, optional, detail, to });
let complete = false;
let opsUp = true;
function company() {
  const d = complete;
  const steps = [
    { key: "install", title: "Install", items: [it("company", "Company and first administrator", true, "1 administrator", "users"), it("two_step", "Two-step sign-in for administrators", false, "Recommended: require a second step for administrators", "audit/security", true)] },
    { key: "connect", title: "Connect lines and systems", items: [it("trunk", "Phone line (SIP trunk)", true, "1 line, 1 connected", "lines"), it("number", "Phone number routed to the company", d, d ? "1 number" : "Point a number at a queue, menu or person", "lines"),
      it("people", "People with extensions", true, "4 people", "users"), it("queue", "A queue with agents", d, d ? "1 queue, 1 with agents" : "Create a queue and add agents", "queues"), it("menu", "Phone menu", false, "Optional: greet callers with a menu", "ivr", true)] },
    { key: "teach", title: "Teach AI agents", items: [it("knowledge", "Knowledge base", d, d ? "3 published documents" : "Publish the articles AI agents and the copilot answer from", "ai-agents/knowledge"), it("ai_agent", "An AI agent", d, d ? "1 published AI agent" : "Create an AI agent", "ai-agents")] },
    { key: "live", title: "Go live", items: [it("test_call", "A test call", d, d ? "4 calls in the last 30 days" : "Call your number and check it rings through", "calls"), it("alerts", "Someone gets alerts", false, "Optional: send alerts by e-mail, Teams, SNMP or syslog", "system", true)] },
  ].map((s) => ({ ...s, done: s.items.every((i) => i.optional || i.done) }));
  const req = steps.flatMap((s) => s.items).filter((i) => !i.optional);
  return { steps, required: req.length, required_done: req.filter((i) => i.done).length, complete: req.every((i) => i.done) };
}
const siteStatus = () => ({ at: new Date().toISOString(), site: true, trunks: [], queues: [], connectors: [], ai_providers: [], alerts_firing: [],
  certificates: [{ name: "web", subject: "CN=northwind.demo", not_after: new Date(Date.now() + 90 * 86_400_000).toISOString() }],
  backups: complete ? { configured: true, last_backup: { ok: true }, last_success: new Date().toISOString() } : { configured: false },
  licence: complete ? { state: "valid" } : { state: "unlicensed" } });

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === `/api/v1/tenants/${TID}/getting-started`) return json(200, company());
      if (path === `/api/v1/svc/ops/tenants/${TID}/system/status`) return opsUp ? json(200, siteStatus()) : json(503, { title: "Service unavailable", status: 503 });
      if (path === `/api/v1/tenants/${TID}/overview`) {
        return json(200, { tenant: { id: TID, name: "Northwind Demo", slug: "northwind", sip_domain: "northwind.demo", created_at: new Date().toISOString() },
          counts: { extensions: 4, users: 4, agents: 3 }, today: { calls: 0, answered: 0, avg_talk_seconds: 0, talk_seconds: 0 },
          hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0 })), recent_calls: [] });
      }
      return json(200, { items: [] });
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
const norm = (s: string) => s.replace(/\s+/g, " ");
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    // scrollable-region-focusable: pre-existing finding in the shared shell and Table scrollers, fixed on
    // the owner's branch in files this work must not touch (see checkpoint); every other rule runs.
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/overview");
    const card = page.getByTestId("setup-card");
    await card.getByText("Getting started:").waitFor();
    const ct = norm(await card.innerText());
    check(ct.includes("Getting started: 4 of 11 done") && ct.includes("Next: Scheduled backups"),
      "Overview card: progress including the appliance's lines, and the next thing to do", ct);
    await card.getByRole("link", { name: /Continue setup/ }).click();
    await page.getByRole("heading", { name: "Getting started" }).waitFor();
    check(page.url().endsWith("/overview/getting-started"), "Continue setup opens the page", page.url());
    await page.getByTestId("setup-item-licence").waitFor();
    const titles = await page.locator("[data-testid^=setup-step-] h2, [data-testid^=setup-step-] h3").allInnerTexts();
    const steps = await page.locator("[data-testid^=setup-step-]").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
    check(JSON.stringify(steps) === JSON.stringify(["setup-step-install", "setup-step-connect", "setup-step-teach", "setup-step-live"]), "four steps in the deck's order", { steps, titles });
    const prog = norm(await page.getByTestId("setup-progress").innerText());
    check(prog.includes("4 of 11 done"), "progress counts required lines only, the appliance's included", prog);
    const install = norm(await page.getByTestId("setup-step-install").innerText());
    check(install.includes("Web and SIP certificate") && install.includes("1 valid for 14 days or more") && install.includes("Set up scheduled backups")
      && install.includes("Runs as an evaluation") && install.includes("Optional") && install.includes("2 to do"), "Install: certificate done, backups and licence to do, two-step optional", install);
    check(await page.getByTestId("setup-item-trunk").getAttribute("data-done") === "true" && await page.getByTestId("setup-item-queue").getAttribute("data-done") === "false",
      "done and open lines are marked");
    const link = page.getByTestId("setup-item-queue").getByRole("link");
    check((await link.getAttribute("href"))?.endsWith("/queues") === true && norm(await link.innerText()).startsWith("Set up"), "an open line links to its page (Set up)");
    check((await page.getByTestId("setup-item-trunk").getByRole("link").getAttribute("href"))?.endsWith("/lines") === true, "a done line links to its page (Review)");
    check(await page.getByRole("progressbar", { name: "Setup progress" }).getAttribute("aria-valuenow") === "4", "progress bar has its value");

    // Without the ops service: the company's lines still show; no appliance lines.
    opsUp = false;
    await page.reload();
    await page.getByTestId("setup-item-trunk").waitFor();
    check(await page.getByTestId("setup-item-licence").count() === 0 && norm(await page.getByTestId("setup-progress").innerText()).includes("3 of 8 done"),
      "without the ops service: company lines only");

    // Everything done
    opsUp = true;
    complete = true;
    await page.reload();
    await page.getByText("Ready to go live").waitFor();
    check(await page.getByTestId("setup-step-live").getByText("Done", { exact: true }).count() === 1, "a finished step says Done");
    await page.goto(url + "/overview");
    await page.getByRole("heading", { name: "System overview" }).waitFor();
    await page.waitForTimeout(400);
    check(await page.getByTestId("setup-card").count() === 0, "the Overview card is gone once setup is complete");
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  complete = false;
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/overview/getting-started");
      await page.getByTestId("setup-item-licence").waitFor();
      await page.waitForTimeout(250);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      if (process.env.SHOT && theme === "light" && width === 1440) await page.screenshot({ path: process.env.SHOT, fullPage: true });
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
