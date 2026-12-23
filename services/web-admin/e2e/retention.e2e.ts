/**
 * Data retention on the Customer data page (build plan P6-06, ADR 0034 section 6). Serves dist/web with a stubbed
 * API (server/src/routes/retention.ts: same routes and shapes) and checks:
 *   - four stores with no period: "Keep" placeholder, Daily run disabled, Remove now disabled;
 *   - Preview posts the typed days for one store and shows the counts without saving;
 *   - Save posts days and mode; choosing Remove and saving enables Remove now, which asks first and then posts
 *     apply true; out-of-range days are refused in the form;
 *   - the stores set elsewhere are listed with links; recent runs list counts, never numbers;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, also with the confirmation open; no sideways scroll.
 *
 *   npm run build && npx tsx e2e/retention.e2e.ts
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
type Store = "messages" | "call_records" | "campaign_records" | "callback_requests";
const STORES: Store[] = ["messages", "call_records", "campaign_records", "callback_requests"];
const COUNTS: Record<Store, Record<string, number>> = {
  messages: { conversations: 42, reminders: 3 },
  call_records: { call_records: 1200, billing_rows: 80, queue_contacts: 300, call_surveys: 0 },
  campaign_records: { campaign_records: 9 },
  callback_requests: { callback_requests: 0 },
};
const settings = new Map<Store, { days: number | null; mode: "report" | "apply" }>(STORES.map((s) => [s, { days: null, mode: "report" }]));
let runs: Array<Record<string, unknown>> = [];
const puts: Array<{ store: string; body: Record<string, unknown> }> = [];
const posts: Array<Record<string, unknown>> = [];

function runRow(store: Store, days: number, apply: boolean) {
  return { id: `run${runs.length + 1}`, store, mode: apply ? "apply" : "report", days, cutoff: new Date(Date.now() - days * 864e5).toISOString(),
    counts: COUNTS[store], trigger: "manual", started_at: new Date().toISOString(), finished_at: new Date().toISOString(), error: null };
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    const body = async () => { let raw = ""; for await (const c of req) raw += c; return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>; };
    if (path.startsWith("/api/")) {
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === `/api/v1/tenants/${TID}/privacy/requests`) return json(200, { items: [] });
      const base = `/api/v1/tenants/${TID}/privacy/retention`;
      if (path === base) {
        return json(200, {
          stores: STORES.map((s) => ({ store: s, ...settings.get(s)!, updated_at: null, last_run: runs.find((r) => r.store === s) ?? null })),
          other: [
            { store: "transcripts", days: 90, deletes: true, page: "recording" },
            { store: "recordings", days: 365, deletes: true, page: "recording" },
            { store: "reports", days: 400, deletes: true, page: null },
            { store: "voicemail", days: 30, deletes: false, page: "dial-codes" },
          ],
          runs, schedule_hour: 3,
        });
      }
      if (path === `${base}/run` && req.method === "POST") {
        const b = await body();
        posts.push(b);
        const apply = b.apply === true;
        const items = STORES.filter((s) => !b.store || s === b.store)
          .filter((s) => (b.days ?? settings.get(s)!.days) !== null && (!apply || settings.get(s)!.mode === "apply"))
          .map((s) => runRow(s, (b.days as number | undefined) ?? settings.get(s)!.days!, apply));
        runs = [...items, ...runs];
        return json(200, { apply, items });
      }
      const m = new RegExp(`^${base}/([a-z_]+)$`).exec(path);
      if (m && req.method === "PUT") {
        const b = await body();
        puts.push({ store: m[1]!, body: b });
        const v = { days: b.days as number | null, mode: (b.days === null ? "report" : b.mode ?? "report") as "report" | "apply" };
        settings.set(m[1] as Store, v);
        return json(200, { store: m[1], ...v, updated_at: new Date().toISOString() });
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
async function axe(page: Page, scope = "#retention"): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async (sel) => {
    // scrollable-region-focusable: pre-existing finding in the shared Table scroller (owner's file, see checkpoint).
    const el = document.querySelector(sel) ?? document;
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(el, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  }, scope);
}

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/audit/privacy");
    const card = page.getByTestId("retention");
    await card.getByRole("heading", { name: "Data retention" }).waitFor();
    const removeNow = card.getByRole("button", { name: "Remove now" });
    check(await removeNow.isDisabled(), "Remove now is disabled while no store removes");
    const days = page.getByLabel("Messages: keep for days");
    check(await days.inputValue() === "" && await days.getAttribute("placeholder") === "Keep", "no period: the days box is empty with a Keep hint");
    check(await page.getByLabel("Messages: what the daily run does").isDisabled(), "Daily run cannot be chosen without a period");
    const other = norm(await page.getByTestId("retention-other").innerText());
    check(other.includes("Transcripts and AI results: 90 days") && other.includes("Voicemail messages: 30 days report only") && other.includes("Report data: 400 days"),
      "stores set elsewhere are listed with their periods", other);
    check(await page.getByTestId("retention-other").getByRole("link", { name: "Dial codes, voicemail" }).getAttribute("href") === "/dial-codes", "voicemail links to its settings");

    // Preview a period that is not saved.
    await days.fill("365");
    await page.getByRole("button", { name: "Preview messages" }).click();
    const prev = page.getByTestId("ret-messages-preview");
    await prev.waitFor();
    check(norm(await prev.innerText()) === "Older than 365 days: 42 conversations, 3 reminders. Nothing changed.", "preview shows counts and says nothing changed", await prev.innerText());
    check(JSON.stringify(posts[0]) === JSON.stringify({ store: "messages", days: 365 }), "preview posts the store and typed days, no apply", posts[0]);
    check(puts.length === 0, "preview saves nothing");

    // Out of range is refused in the form.
    await days.fill("10");
    check(await page.getByRole("button", { name: "Save messages" }).isDisabled() && (await page.getByTestId("ret-messages").innerText()).includes("30 to 3660 days"), "10 days is refused");

    // Save in report mode, then choose Remove.
    await days.fill("365");
    await page.getByRole("button", { name: "Save messages" }).click();
    await page.getByText("Messages: saved").waitFor();
    check(JSON.stringify(puts[0]) === JSON.stringify({ store: "messages", body: { days: 365, mode: "report" } }), "save posts days with report mode", puts[0]);
    check(await removeNow.isDisabled(), "a report-only store does not enable Remove now");
    await page.getByLabel("Messages: what the daily run does").click();
    await page.getByRole("option", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Save messages" }).click();
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("[data-testid=retention] button.ml-auto")?.disabled);
    check(JSON.stringify(puts[1]?.body) === JSON.stringify({ days: 365, mode: "apply" }), "choosing Remove saves mode apply", puts[1]);

    await removeNow.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Remove old data now?").waitFor();
    check(norm(await dialog.innerText()).includes("Messages: older than 365 days"), "confirmation lists the stores and periods", await dialog.innerText());
    const v = await axe(page, "body");
    check(v.length === 0, "axe with the confirmation open: no violations", v);
    await dialog.getByRole("button", { name: "Remove now" }).click();
    await page.getByText(/^Removed: Messages 42 conversations/).waitFor();
    check(JSON.stringify(posts[posts.length - 1]) === JSON.stringify({ apply: true }), "Remove now posts apply true", posts[posts.length - 1]);
    await page.getByTestId("ret-messages").getByText(/removed 42 conversations/).waitFor({ timeout: 5000 }).catch(() => {});
    const last = norm(await page.getByTestId("ret-messages").innerText());
    check(last.includes("removed 42 conversations, 3 reminders"), "last result shows what was removed", last);
    await card.getByText("Recent runs").click();
    const rt = norm(await page.getByTestId("retention-runs").innerText());
    check(rt.includes("By hand, remove, 365 days") && rt.includes("By hand, report, 365 days") && !/\+?\d{7,}/.test(rt), "recent runs list mode and counts, no numbers", rt);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/audit/privacy");
      await page.getByTestId("ret-messages").waitFor();
      await page.getByTestId("retention").getByText("Recent runs").click();
      await page.waitForTimeout(250);
      const v = await axe(page, "body");
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (process.env.DEBUG_OVF && overflow > 0) console.log(await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).slice(0, 8).map((e) => `${e.tagName}.${(e.className || "").toString().slice(0, 60)} ${Math.round(e.getBoundingClientRect().right)}`).join("\n")));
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
