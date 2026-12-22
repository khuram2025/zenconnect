/**
 * Reminders on the Messaging channels page (build plan P4-06, ADR 0009 section 12). Serves dist/web with a stubbed
 * channels service (services/channels/openapi.yaml: same routes and shapes) and checks:
 *   - the section shows only when an SMS, WhatsApp or e-mail account exists; settings load into the form;
 *   - Save PUTs the time zone, quiet hours, chosen account and WhatsApp template; a 422 shows on the field;
 *   - the recent list shows held-until-morning, skipped (opt-out, do-not-call) and AI-set booking reminders in
 *     plain words, and Cancel posts to the reminder's cancel route;
 *   - a supervisor (not admin) sees the settings read-only;
 *   - axe (WCAG 2.1 A/AA) on the Reminders section, light and dark at 320/768/1440 px; no sideways scroll on the page.
 *     (The account cards above it have older findings, unlabeled on/off switches from the shared Switch and muted text
 *     on switched-off cards, outside this change.)
 *
 *   npm run build && npx tsx e2e/reminders.e2e.ts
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
const ACCOUNTS = [
  { id: "a-chat", kind: "chat", name: "Website chat", public_key: "pk", enabled: true, config: {}, secret_fields: [], status: "ok", last_checked_at: null, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" },
  { id: "a-sms", kind: "sms", name: "Northwind SMS", public_key: "pk2", enabled: true, config: {}, secret_fields: [], status: "ok", last_checked_at: null, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" },
  { id: "a-wa", kind: "whatsapp", name: "Northwind WhatsApp", public_key: "pk3", enabled: true, config: {}, secret_fields: [], status: "ok", last_checked_at: null, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" },
  { id: "a-wa2", kind: "whatsapp", name: "Support WhatsApp", public_key: "pk4", enabled: false, config: {}, secret_fields: [], status: "ok", last_checked_at: null, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" },
];
let settings: Record<string, unknown> = { enabled: true, time_zone: "UTC", quiet_start: "21:00", quiet_end: "08:00" };
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const REMINDERS = [
  { id: "r1", channel: "sms", to: "+15550100101", customer_name: "Pat Example", text: "Your visit is tomorrow at 10:00.", send_at: iso(now + 3600e3), due_at: iso(now + 10 * 3600e3),
    ref_object: "booking", ref_id: "BK-1001", status: "scheduled", source: "ai", created_at: iso(now - 60e3) },
  { id: "r2", channel: "whatsapp", to: "+15550100102", text: "Your order ships today.", send_at: iso(now - 7200e3), due_at: iso(now - 7200e3), status: "sent", source: "api", created_at: iso(now - 9000e3), sent_at: iso(now - 7190e3) },
  { id: "r3", channel: "sms", to: "+15550100103", text: "Reminder text.", send_at: iso(now - 3600e3), due_at: iso(now - 3600e3), status: "skipped", reason: "opted_out: the customer asked for no messages", source: "person", created_at: iso(now - 7200e3) },
  { id: "r4", channel: "sms", to: "+15550100104", text: "Reminder text.", send_at: iso(now - 3600e3), due_at: iso(now - 3600e3), status: "skipped", reason: "do_not_call: the number is on the do-not-call list", source: "ai", created_at: iso(now - 7200e3) },
  { id: "r5", channel: "email", to: "pat@example.test", subject: "Your visit", text: "See you soon.", send_at: iso(now - 600e3), due_at: iso(now - 600e3), status: "cancelled", source: "ai", ref_object: "booking", ref_id: "BK-1002", created_at: iso(now - 7200e3) },
];
const puts: Array<Record<string, unknown>> = [];
const cancels: string[] = [];
let roles = ["tenant_admin", "supervisor", "agent"];

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    const body = async () => { let raw = ""; for await (const c of req) raw += c; return raw ? JSON.parse(raw) as Record<string, unknown> : {}; };
    const ch = `/api/v1/svc/channels/tenants/${TID}`;
    if (path.startsWith("/api/")) {
      if (path === "/api/v1/auth/session") return json(200, { ...session, user: { ...session.user, roles } });
      if (path === "/api/v1/services") return json(200, { items: [{ name: "channels", available: true }] });
      if (path === `${ch}/channel_accounts`) return json(200, { items: ACCOUNTS });
      if (path === `${ch}/reminder_settings` && req.method === "PUT") {
        const b = await body();
        puts.push(b);
        if (b.whatsapp_template === "bad-name") return json(422, { type: "about:blank", title: "Validation failed", status: 422, code: "validation_failed", errors: [{ field: "whatsapp_template", message: "template name (a-z, 0-9, _) and language such as en or en_US" }] });
        settings = { ...b };
        return json(200, settings);
      }
      if (path === `${ch}/reminder_settings`) return json(200, settings);
      if (path === `${ch}/reminders`) return json(200, { items: REMINDERS.map((r) => cancels.includes(r.id) ? { ...r, status: "cancelled" } : r) });
      const m = path.match(new RegExp(`^${ch}/reminders/([^/]+)/cancel$`));
      if (m && req.method === "POST") { cancels.push(m[1]); return json(200, { ...REMINDERS.find((r) => r.id === m[1]), status: "cancelled" }); }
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
async function axe(page: Page, scope = "#reminders"): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async (sel) => {
    // scrollable-region-focusable: pre-existing finding in the shared shell and Table scrollers, fixed on
    // the owner's branch in files this work must not touch (see checkpoint); every other rule runs.
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document.querySelector(sel) ?? document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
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
    await page.goto(url + "/channels");
    await page.getByRole("heading", { name: "Reminders", exact: true }).waitFor();
    check(await page.getByLabel("Quiet from").inputValue() === "21:00" && await page.getByLabel("Quiet until").inputValue() === "08:00", "settings load into the form");
    check(await page.getByLabel("SMS sent from").count() === 1 && await page.getByLabel("E-mail sent from").count() === 0, "account pickers only for the kinds the company has");

    // Errors from the service land on the field.
    await page.getByLabel("WhatsApp template").fill("bad-name");
    await page.getByLabel("Template language").fill("en");
    await page.getByRole("button", { name: "Save reminder settings" }).click();
    await page.getByText("template name (a-z, 0-9, _)").waitFor();
    check(true, "a 422 from the service shows on the template field");

    await page.getByLabel("Quiet from").fill("22:00");
    await page.getByLabel("Quiet until").fill("07:30");
    await page.getByLabel("WhatsApp template").fill("appointment_reminder");
    await page.getByLabel("WhatsApp sent from").click();
    await page.getByRole("option", { name: "Northwind WhatsApp" }).click();
    await page.getByLabel("Time zone").click();
    await page.getByRole("option", { name: "Asia/Riyadh" }).click();
    await page.getByRole("button", { name: "Save reminder settings" }).click();
    await page.getByText("Reminder settings saved").waitFor();
    const p = puts[puts.length - 1] ?? {};
    check(p.quiet_start === "22:00" && p.quiet_end === "07:30" && p.time_zone === "Asia/Riyadh" && p.whatsapp_account_id === "a-wa"
      && p.whatsapp_template === "appointment_reminder" && p.whatsapp_language === "en" && p.enabled === true && !p.sms_account_id, "Save PUTs the settings", p);

    const table = page.getByTestId("reminders-table");
    const t = norm(await table.innerText());
    check(t.includes("After quiet hours") && t.includes("booking BK-1001") && t.includes("AI agent") && t.includes("Pat Example"), "held reminder shows its later time, booking and AI source", t);
    check(t.includes("The customer asked for no messages") && t.includes("The number is on the do-not-call list") && !t.includes("opted_out") && !t.includes("do_not_call"),
      "skipped reminders say why in plain words", t);
    check(await table.getByRole("button", { name: /Cancel reminder/ }).count() === 1, "only scheduled reminders can be cancelled");
    await table.getByRole("button", { name: "Cancel reminder to +15550100101" }).click();
    await page.getByText("Reminder cancelled").waitFor();
    check(cancels.join() === "r1", "Cancel posts to the reminder's cancel route", cancels);
    await page.waitForTimeout(200);
    check(await table.getByRole("button", { name: /Cancel reminder/ }).count() === 0, "the list refreshes after a cancel");
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  {
    roles = ["supervisor", "agent"];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/channels");
    await page.getByRole("heading", { name: "Reminders", exact: true }).waitFor();
    check(await page.getByLabel("Quiet from").isDisabled() && await page.getByRole("button", { name: "Save reminder settings" }).count() === 0, "a supervisor sees the settings read-only");
    await ctx.close();
    roles = ["tenant_admin", "supervisor", "agent"];
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((th) => { try { localStorage.setItem("zc.theme", th); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/channels");
      await page.getByTestId("reminders-table").waitFor();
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
