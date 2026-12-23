/**
 * Help on every page and the guides (build plan P6-14), against a stub server. Checks:
 *   - every company page has the Help button; ? opens the page's help (not while typing in a field);
 *   - the Queues help gives the queue task step by step; "All guides" opens the Help page;
 *   - the Help page has the administrator (ten tasks or more), supervisor, agent and shift planning guides;
 *   - axe (WCAG 2.1 A/AA) with the help open, and on the Help page light and dark at 320/768/1440 px with no
 *     sideways scroll; no page errors.
 *
 *   npm run build && npx tsx e2e/help.e2e.ts
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const session = () => ({
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin"], sip_subscriber_id: null, extension: null },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [] });
      if (path.endsWith("/users") || path.endsWith("/extensions")) return json(200, { items: [], next_cursor: null, total: 0 });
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
type Axe = { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
const axe = async (page: import("playwright").Page) => {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    // The shared "On a call" status chip (components/live.tsx) is a known shared-file contrast finding.
    const r = await (window as unknown as Axe).axe.run({ exclude: [[".text-st-busy"]] }, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.html.slice(0, 120)).join(" | ")}`);
  });
};
const { url, close } = await serve();
const browser = await chromium.launch();
const newPage = async (width = 1440, theme: "light" | "dark" = "light") => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } }, theme);
  return { ctx, page: await ctx.newPage() };
};
try {
  {
    const { ctx, page } = await newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (const p of ["overview", "users", "lines", "ivr", "ai-agents", "wallboard", "analytics", "inbox"]) {
      await page.goto(`${url}/${p}`);
      await page.getByTestId("help-button").waitFor({ timeout: 8000 });
    }
    check(true, "the Help button is on every page visited");

    await page.goto(`${url}/queues`);
    await page.getByTestId("help-button").waitFor({ timeout: 8000 });
    await page.waitForTimeout(300);
    await page.keyboard.press("?");
    const dlg = page.getByRole("dialog");
    await dlg.waitFor({ timeout: 4000 });
    check((await dlg.getByRole("heading").first().innerText()).includes("Queues: help"), "? opens the page's help", await dlg.getByRole("heading").first().innerText());
    check(await dlg.getByRole("heading", { name: "Create a queue and add agents" }).count() === 1 && await dlg.locator("ol > li").count() >= 5, "queue task step by step");
    check((await dlg.innerText()).includes("In the menu: Routing > Queues"), "says where the page is in the menu");
    const v = await axe(page);
    check(v.length === 0, "axe with the help open", v);
    await dlg.getByRole("link", { name: "All guides" }).click();
    await page.getByTestId("guide-admin").waitFor({ timeout: 6000 });
    check(page.url().endsWith("/help") && await page.getByRole("dialog").count() === 0, "All guides opens the Help page and closes the help");
    const admin = page.getByTestId("guide-admin");
    check(await admin.locator(":scope > ol > li").count() >= 10, "the administrator guide has at least ten tasks", await admin.locator(":scope > ol > li").count());
    check(await page.getByTestId("guide-supervisor").count() === 1 && await page.getByTestId("guide-agent").count() === 1, "supervisor and agent guides");
    check(await page.getByTestId("guide-shifts").count() === 1, "shift planning guide");

    await page.goto(`${url}/users`);
    const search = page.getByRole("textbox").first();
    await search.waitFor({ timeout: 8000 });
    await search.click();
    await page.keyboard.type("a?b");
    check(await page.getByRole("dialog").count() === 0, "typing ? in a field does not open help");
    await page.getByTestId("help-button").click();
    await page.getByRole("dialog").waitFor({ timeout: 4000 });
    check((await page.getByRole("dialog").innerText()).includes("Add a person who can sign in"), "the Help button opens the Users help");
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const { ctx, page } = await newPage(width, theme);
      await page.goto(`${url}/help`);
      await page.getByTestId("guide-agent").waitFor({ timeout: 8000 });
      await page.waitForTimeout(300);
      const v = await axe(page);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      check(v.length === 0 && !wide, `axe Help page ${theme} ${width}px (no sideways scroll)`, { v, wide });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) {
  console.log(`\n${failures.length} FAILED`);
  process.exit(1);
}
console.log("\nALL PASS");
