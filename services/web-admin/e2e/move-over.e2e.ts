/**
 * Move from another phone system (improvement plan phase 6). Serves dist/web with a stubbed API whose previews
 * come from the real readers and preview code (server/src/switchover) on made-up 3CX files. Checks:
 *   - a file that can't be read shows its reason; good files open the preview;
 *   - what is not moved is listed, a taken number blocks "Create", another number or unticking clears it;
 *   - Create sends the revision that was on screen, first passwords show once and are gone after a reload;
 *   - the checklist keeps its ticks and links to the pages;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, no sideways scroll, no page errors.
 *
 *   npm run build && npx tsx e2e/move-over.e2e.ts
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { checklist } from "../server/src/switchover/checklist.js";
import { FORMATS, FileError, type Source } from "../server/src/switchover/model.js";
import { build, type Choices, type State } from "../server/src/switchover/preview.js";
import { readFiles } from "../server/src/switchover/read.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const FIX = join(ROOT, "server/test/fixtures/switchover");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const ID = "4e4f5254-4857-4e44-8000-0000000000aa";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };
const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin"], sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
const state = (): State => ({
  taken: new Map([["102", { kind: "person", name: "Nora Here" }]]), emails: new Map(), extensions: new Map([["102", { name: "Nora Here", email: "nora@northwind.demo" }]]),
  queues: [], groups: [], menus: [], flow_names: [], emergency: ["999", "112"], dialing: { country: "966", national: "0", international: "00" },
});
let source: Source | null = null;
let files: Array<{ name: string; format: string; label: string }> = [];
let choices: Choices = { language: "en", items: {} };
let status = "ready";
let results: any[] = [];
const ticks = new Set<string>();
const posted: Array<{ path: string; body: any }> = [];
const view = () => ({
  id: ID, vendor: "3cx", status, files, language: choices.language, created_at: "2026-12-22T09:00:00Z", applied_at: status === "ready" ? null : "2026-12-22T09:05:00Z",
  preview: source ? build(source, choices, state()).preview : null, results, checklist: status === "ready" ? [] : checklist("3cx", results, ["+15550100199"]).map((s) => ({ ...s, done: ticks.has(s.id) })),
});

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const json = (code: number, b: unknown) => res.writeHead(code, { "content-type": code >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      let body: any = {};
      if (req.method !== "GET") { let raw = ""; for await (const c of req) raw += c; body = raw ? JSON.parse(raw) : {}; posted.push({ path, body }); }
      const p = path.replace("/api/v1", "");
      const base = `/tenants/${TID}/switchover`;
      if (p === "/site") return json(200, { deployment: "appliance", company: { name: "Northwind Demo", slug: "northwind" }, setup_needed: false });
      if (p === "/auth/session" || p === "/auth/me") return json(200, session);
      if (p === `${base}/formats`) return json(200, { items: FORMATS });
      if (p === base && req.method === "POST") {
        try { const r = readFiles(body.files); source = r.source; files = r.files; choices = { language: body.language, items: {} }; } catch (e) {
          if (!(e instanceof FileError)) throw e;
          return json(422, { title: "Some fields need attention", status: 422, code: "validation_failed", detail: e.message });
        }
        return json(201, view());
      }
      if (p === base) return json(200, { items: files.length ? [{ ...view(), results: results.length }] : [], next_cursor: null });
      if (p === `${base}/${ID}/checklist`) { if (body.done) ticks.add(body.step); else ticks.delete(body.step); return json(200, view()); }
      if (p === `${base}/${ID}/apply`) {
        const { preview } = build(source!, choices, state());
        if (body.revision !== preview.revision) return json(409, { title: "Conflict", status: 409, code: "preview_changed", detail: "Something changed since you looked at the preview." });
        results = preview.items.filter((i) => i.action === "create").map((i) => ({ id: i.id, kind: i.kind, name: i.name, number: i.number, ok: true }));
        status = "done"; source = null;
        return json(200, { ...view(), passwords: [{ name: "Amal Haddad", email: "amal@example.com", extension: "101", initial_password: "shown-once-only" }] });
      }
      if (p === `${base}/${ID}`) {
        if (req.method === "PATCH") {
          if (body.language) choices.language = body.language;
          for (const [k, v] of Object.entries(body.items ?? {})) choices.items[k] = { ...choices.items[k], ...(v as object) };
        }
        return json(200, view());
      }
      return json(200, { items: [], steps: [] });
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
    // scrollable-region-focusable: pre-existing finding in the shared shell and Table scrollers (see privacy.e2e.ts).
    const r = await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
    return r.violations.map((x: any) => `${x.id} (${x.nodes.length}): ${x.nodes.map((n: any) => `${n.html.slice(0, 140)} ${n.any?.[0]?.message ?? ""}`).join(" | ")}`);
  });
}

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  const errors: string[] = [];
  const looks = async (what: string, address: string, ready: (p: Page) => Promise<unknown>) => {
    await Promise.all((["light", "dark"] as const).flatMap((theme) => [320, 768, 1440].map(async (width) => {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + address);
      await ready(page);
      await page.waitForTimeout(250);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px ${what}: no violations`, v);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(over <= 0, `${theme} ${width}px ${what}: no sideways scroll`, over);
      if (process.env.SHOT && (width === 1440 || width === 320)) await page.screenshot({ path: `${process.env.SHOT}-${what.replace(/\W+/g, "-")}-${theme}-${width}.png`, fullPage: true });
      await ctx.close();
    })));
  };

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce", bypassCSP: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + "/overview/getting-started");
  await page.getByRole("link", { name: "Coming from 3CX or Genesys?" }).click();
  await page.getByRole("heading", { name: "Move from another phone system" }).waitFor();
  await page.getByText("Not yet tried with a real export.").first().waitFor();
  check(true, "opens from Getting started, and says how far each format was checked");
  await looks("choose files", "/overview/move-over", (p) => p.getByText("Files that can be read").waitFor());

  const input = page.getByLabel("Export files");
  await input.setInputFiles({ name: "backup.xml", mimeType: "text/xml", buffer: Buffer.from("<Tenant/>") });
  await page.getByRole("alert").getByText(/backup.xml: XML files, such as a 3CX backup, can't be read/).waitFor();
  check(true, "a file that can't be read shows its reason");
  await input.setInputFiles([join(FIX, "3cx-users.csv"), join(FIX, "3cx-system.json")]);
  await page.getByRole("heading", { name: "What is not moved" }).waitFor();
  check((await page.locator("main").innerText()).includes("Passwords and voicemail PINs in the file were not read"), "says that passwords were not read");

  const create = page.getByRole("button", { name: /^Create \d+ items?$/ });
  check(await create.isDisabled(), "a taken number keeps Create off");
  const bruno = page.locator('tr[data-item="person:102"]');
  check((await bruno.innerText()).includes("102 is already an extension here (Nora Here)"), "says who has the number", await bruno.innerText());
  await looks("preview", `/overview/move-over?import=${ID}`, (p) => p.getByRole("heading", { name: "What is not moved" }).waitFor());
  await page.getByLabel("Number for Bruno Costa").fill("202");
  await page.getByLabel("Number for Bruno Costa").press("Enter");
  await bruno.getByText("New").waitFor();
  check(!(await create.isDisabled()), "another number clears it");
  await page.getByLabel("Create Old Fax").click();
  await page.locator('tr[data-item="person:12"]').getByText("Left out").waitFor();
  check(true, "unticking leaves an item out");
  await page.getByRole("tab", { name: /Phone menus/ }).click();
  const menu = page.locator('tr[data-item="menu:810"]');
  check((await menu.innerText()).includes("6: voicemail of Bruno Costa (202)"), "the menu follows the new number", await menu.innerText());
  await page.getByLabel("Menus speak").click();
  await page.getByRole("option", { name: "Arabic" }).click();
  await menu.getByText(/اضغط 1/).waitFor();
  check(true, "phone menus can speak Arabic");

  await create.click();
  const before = build(source!, choices, state()).preview.revision;
  await page.getByRole("dialog").getByRole("button", { name: "Create", exact: true }).click();
  await page.getByTestId("first-passwords").waitFor();
  check(posted.find((x) => x.path.endsWith("/apply"))?.body.revision === before, "Create sends the revision that was on screen");
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save as CSV" }).click()]);
  check(readFileSync((await file.path())!, "utf8").includes("amal@example.com,101,shown-once-only"), "first passwords can be saved");
  await page.getByLabel("Set business hours and holidays").click();
  await page.getByText("1 of 12 done").waitFor();
  await page.reload();
  await page.getByText("1 of 12 done").waitFor();
  check(await page.getByTestId("first-passwords").count() === 0, "first passwords are gone after a reload, ticks stay");
  check(await page.getByRole("link", { name: "Open page for: Check each queue" }).getAttribute("href") === "/queues", "checklist lines open their page");
  await looks("checklist", `/overview/move-over?import=${ID}`, (p) => p.getByTestId("move-checklist").waitFor());
  check(errors.length === 0, "no page errors", errors);
} finally {
  await browser.close();
  close();
}
if (failures.length) { console.log(`\n${failures.length} check(s) failed`); process.exit(1); }
console.log("\nALL PASS");
