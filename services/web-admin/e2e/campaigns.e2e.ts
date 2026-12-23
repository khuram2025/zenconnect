/**
 * Campaigns page to the sales deck's mock (build plan P4-13). Serves dist/web with an in-memory stand-in
 * for the dialer (services/dialer: GET campaigns/overview, POST campaigns, lists, start with the
 * acknowledge_warnings rule, GET packs/{country}) and checks:
 *   - five tiles (calls placed, connect rate with the best-time lift, conversions, handled by AI, abandon
 *     rate against the compliance limit);
 *   - the campaign table (mode, status, progress, connect rate, source) with Active / Scheduled / Finished;
 *   - the selected campaign's funnel and calls per hour with the "Now" marker and pacing facts;
 *   - an admin creates and launches an AI agent campaign in three steps (audience, who calls, schedule),
 *     the start warning is shown and acknowledged, and the new campaign appears;
 *   - header buttons: Calling hours dialog from the pack, Do-not-call list tab, New campaign jumps to the launch;
 *   - a supervisor sees the overview without the launch;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/campaigns.e2e.ts        (SHOT=path.png also saves a 1440 px screenshot)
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "camp@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

// ---- in-memory dialer ----
const hour = new Date().getHours();
const hourly = (base: number) => Array.from({ length: 10 }, (_, i) => {
  const h = (hour - 6 + i + 24) % 24;
  const future = i > 6;
  return { hour: h, dials: future ? 0 : base + i * 7, connected: future ? 0 : Math.round((base + i * 7) * 0.4) };
});
const figures = (records: number, called: number, base: number, conv: number, ai: { connected: number; contained: number }) => ({
  records, called, retries_left: Math.round((records - called) * 0.6), dials: called + 40, live: Math.round(called * 0.38), dnc_blocked: 12,
  today: { numbers_called: called, dials: called + 40, live: Math.round(called * 0.38), right_party: Math.round(called * 0.3), converted: conv, ai_connected: ai.connected, ai_contained: ai.contained, abandoned: 2 },
  hourly: hourly(base), lists: 1, last_list_name: "december", last_source: "import",
});
type Camp = Record<string, unknown> & { id: string; name: string; status: string; mode: string };
let campaigns: Camp[] = [];
const posts: { campaigns: Array<Record<string, unknown>>; lists: Array<Record<string, unknown>>; starts: Array<Record<string, unknown>>; dncCounts: number } = { campaigns: [], lists: [], starts: [], dncCounts: 0 };
// ---- in-memory integrations (P4-10): customer lists from connected systems; one number is on the do-not-call list ----
const DNC = new Set(["+99900000102", "+99900000202"]);
const SYSTEMS = [
  { connection_id: "conn-1", connector: "sandbox", name: "Billing sandbox", status: "ok", audiences: [
    { id: "overdue_invoices", name: "Invoices overdue 30 days", size: 4 }, { id: "open_cases", name: "Customers with an open case", size: 0 }] },
  { connection_id: "conn-2", connector: "salesforce", name: "Salesforce", status: "unreachable", error: "timeout", audiences: [] },
];
const MEMBERS = {
  system: "Billing sandbox", name: "Invoices overdue 30 days", total: 5, no_phone: 1, truncated: false,
  items: [
    { phone: "+99900000201", name: "Layla Haddad", external_ref: "INV-24000", fields: { Invoice: "INV-24000", "Amount due": "USD 45.00", "Days overdue": "31" } },
    { phone: "+99900000202", name: "Omar Farouk", external_ref: "INV-24001", fields: { Invoice: "INV-24001", "Amount due": "USD 98.00", "Days overdue": "68" } },
    { phone: "+99900000203", name: "Grace Chen", external_ref: "INV-24002", fields: { Invoice: "INV-24002", "Amount due": "USD 151.00", "Days overdue": "45" } },
    { phone: "+99900000204", name: "Daniel Okafor", external_ref: "INV-24003", fields: { Invoice: "INV-24003", "Amount due": "USD 204.00", "Days overdue": "82" } },
  ],
};
function reset() {
  const start = new Date(Date.now() + 3 * 3_600_000).toISOString();
  campaigns = [
    { id: "c-1", name: "overdue_invoices_dec", mode: "ai_agent", status: "running", ai_agent_id: "collections", ai: { max_concurrent: 5 }, default_country: "SA", best_time: { enabled: true }, results_to_crm: true, max_attempts: 3,
      figures: figures(4200, 2830, 40, 412, { connected: 980, contained: 770 }), connect_rate_pct: 41.2, source_label: "Oracle billing", scheduled: false,
      calling_window: { start: "09:00", end: "21:00", zone: "Asia/Riyadh" }, lines: 1, live: { abandon: { rate_pct: 0.9, limit_pct: 3 } } },
    { id: "c-2", name: "renewals_q1", mode: "predictive", status: "running", queue_number: "8001", default_country: "SA", best_time: { enabled: false }, results_to_crm: false, max_attempts: 5,
      figures: figures(1800, 640, 20, 96, { connected: 0, contained: 0 }), connect_rate_pct: 33.5, source_label: "CSV file", scheduled: false,
      calling_window: { start: "09:00", end: "21:00", zone: "Asia/Riyadh" }, lines: 1.6, live: { abandon: { rate_pct: 1.4, limit_pct: 3 } } },
    { id: "c-3", name: "welcome_calls", mode: "ai_agent", status: "running", ai_agent_id: "collections", default_country: "SA", start_at: start, best_time: { enabled: true }, results_to_crm: true, max_attempts: 2,
      figures: figures(300, 0, 0, 0, { connected: 0, contained: 0 }), connect_rate_pct: null, source_label: "Salesforce", scheduled: true, calling_window: null, lines: 0, live: null },
    { id: "c-4", name: "survey_november", mode: "progressive", status: "completed", queue_number: "8002", default_country: "SA",
      figures: figures(500, 500, 5, 60, { connected: 0, contained: 0 }), connect_rate_pct: 28, source_label: "CSV file", scheduled: false, calling_window: null, lines: 0, live: null },
  ];
  posts.campaigns.length = 0; posts.lists.length = 0; posts.starts.length = 0; posts.dncCounts = 0;
}
const overview = () => ({
  time_zone: "Asia/Riyadh",
  tiles: { calls_placed_today: 3470, running_campaigns: campaigns.filter((c) => c.status === "running" && !c.scheduled).length, connect_rate_pct: 39.8, best_time_lift_pts: 6,
    conversions_today: 508, conversion_pct: 14.6, ai_handled_pct: 78.6, ai_connected_today: 980, abandon_rate_pct: 1.1, abandon_limit_pct: 3, live_answers_today: 1320, dnc_checked_pct: 100 },
  campaigns,
});
const PACK = { id: "builtin:SA", country: "SA", name: "Saudi Arabia", status: "draft", sources: [], holidays: [], max_abandon_rate_pct: 3, abandon_window: "24h",
  calling_hours: { sun: [{ start: "09:00", end: "21:00" }], mon: [{ start: "09:00", end: "21:00" }], tue: [{ start: "09:00", end: "21:00" }], wed: [{ start: "09:00", end: "21:00" }], thu: [{ start: "09:00", end: "21:00" }], fri: [], sat: [{ start: "13:00", end: "21:00" }] } };
const AGENTS = [
  { agent_id: "collections", name: "Collections assistant", status: "published", draft_version: null, published_version: 2, updated_at: new Date().toISOString(), languages: ["ar", "en"], profile: "appliance", handoff_queue: "billing", tools: 3 },
  { agent_id: "drafty", name: "Draft only", status: "draft", draft_version: 1, published_version: null, updated_at: new Date().toISOString(), languages: ["en"], profile: "appliance", handoff_queue: null, tools: 0 },
];
const QUEUES = [{ id: "q-1", name: "support", display_name: "Support", number: "8001", channels: ["voice"] }, { id: "q-2", name: "billing", display_name: "Billing", number: "8002", channels: ["voice"] }];

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const d = `/api/v1/svc/dialer/tenants/${TID}`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "dialer", available: true }, { name: "acd", available: true }, { name: "integrations", available: true }] });
      const ig = `/api/v1/svc/integrations/tenants/${TID}/integrations`;
      if (path === `${ig}/audiences`) return json(200, { items: SYSTEMS });
      if (path === `${ig}/audiences/conn-1/overdue_invoices/members`) return json(200, { connection_id: "conn-1", connector: "sandbox", audience_id: "overdue_invoices", ...MEMBERS });
      if (path === `${d}/dnc/count` && req.method === "POST") {
        const b = await body(req) as { phones: string[] };
        posts.dncCounts++;
        return json(200, { checked: b.phones.length, invalid: 0, do_not_call: b.phones.filter((p) => DNC.has(p)).length, lists: ["internal"] });
      }
      if (path === `/api/v1/tenants/${TID}/ai-agents`) return json(200, { items: AGENTS });
      if (path === `/api/v1/svc/acd/tenants/${TID}/queues`) return json(200, { items: QUEUES });
      if (path === `${d}/campaigns/overview`) return json(200, overview());
      if (path === `${d}/packs/SA`) return json(200, { source: "builtin", pack: PACK });
      if (path === `${d}/dnc`) return json(200, { items: [], next_cursor: null });
      if (path === `${d}/campaigns` && req.method === "POST") {
        const b = await body(req);
        posts.campaigns.push(b);
        const c: Camp = { ...b, id: `c-new-${posts.campaigns.length}`, name: String(b.name), mode: String(b.mode), status: "draft", figures: figures(0, 0, 0, 0, { connected: 0, contained: 0 }), connect_rate_pct: null,
          source_label: String(b.source ?? "CSV file"), scheduled: false, calling_window: { start: "09:00", end: "21:00", zone: "Asia/Riyadh" }, lines: 0, live: null };
        campaigns.push(c);
        return json(201, c);
      }
      const lists = new RegExp(`^${d}/campaigns/([^/]+)/lists$`).exec(path);
      if (lists && req.method === "POST") {
        const b = await body(req) as { records: unknown[] };
        posts.lists.push({ id: lists[1], ...b });
        const c = campaigns.find((x) => x.id === lists[1])!;
        c.figures = figures(b.records.length, 0, 0, 0, { connected: 0, contained: 0 });
        const dnc = (b.records as Array<{ phone: string }>).filter((r) => DNC.has(r.phone)).length;
        return json(201, { added: b.records.length - dnc, duplicates: 0, do_not_call: dnc, rejected: [] });
      }
      const start = new RegExp(`^${d}/campaigns/([^/]+)/start$`).exec(path);
      if (start && req.method === "POST") {
        const b = await body(req);
        posts.starts.push({ id: start[1], ...b });
        const c = campaigns.find((x) => x.id === start[1])!;
        if (!b.acknowledge_warnings) return json(409, { type: "https://zenconnect.dev/errors/warnings", title: "Start needs acknowledge_warnings", status: 409, code: "warnings", warnings: [{ code: "pack_draft", message: "Saudi Arabia's rules are a draft, not reviewed by counsel." }] });
        c.status = "running";
        return json(200, { campaign: c, warnings: [] });
      }
      return json(404, { type: "https://zenconnect.dev/errors/not_found", title: "Not found", status: 404, code: "not_found" });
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
const text = async (page: Page, sel: string) => (await page.locator(sel).first().innerText().catch(() => "")).replace(/\s+/g, " ");
const rowText = async (page: Page, name: string) => (await page.locator("tr", { hasText: name }).first().innerText().catch(() => "")).replace(/\s+/g, " ");
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
reset();
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  // ---- admin: overview, selection, launch in three steps ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/campaigns");
    await page.getByTestId("campaign-tiles").waitFor();
    const tiles = await text(page, "[data-testid=campaign-tiles]");
    for (const t of ["Calls placed today", "3,470", "Connect rate", "6 pts", "Conversions today", "508", "Handled end to end by AI", "Abandon rate", "inside the 3% compliance limit"])
      check(tiles.includes(t), `tile text: ${t}`, tiles);

    const inv = await rowText(page, "Overdue invoices dec");
    check(inv.includes("AI agent") && inv.includes("Running") && inv.includes("2,830 / 4,200") && inv.includes("41%") && inv.includes("Oracle billing"), "AI campaign row: mode, status, progress, connect, source", inv);
    const ren = await rowText(page, "Renewals q1");
    check(ren.includes("Predictive") && ren.includes("34%") && ren.includes("CSV file"), "people campaign row", ren);
    check(!(await page.locator("tr", { hasText: "Welcome calls" }).count()), "scheduled campaign not under Active");

    const funnel = await text(page, "[data-testid=campaign-funnel]");
    check(funnel.includes("Overdue invoices dec") && funnel.includes("Numbers called") && funnel.includes("Converted") && funnel.includes("Collections assistant"), "funnel for the running AI campaign, with the agent's name", funnel);
    const hourlyCard = await text(page, "[data-testid=campaign-hourly]");
    check(hourlyCard.includes("Now") && hourlyCard.includes("Calling window") && hourlyCard.includes("09:00") && hourlyCard.includes("Dialling speed"), "calls per hour with Now marker and pacing facts", hourlyCard);
    check(await page.locator("[data-testid=campaign-hourly] [data-marker]").count() === 1, "one Now marker on the chart");

    await page.locator("tr", { hasText: "Renewals q1" }).locator("td").nth(2).click();
    await page.waitForFunction(() => document.querySelector("[data-testid=campaign-funnel]")?.textContent?.includes("Renewals q1"), null, { timeout: 3000 }).catch(() => {});
    check((await text(page, "[data-testid=campaign-funnel]")).includes("Renewals q1"), "clicking a row selects its funnel");

    await page.getByRole("radio", { name: "Scheduled" }).click();
    const wel = await rowText(page, "Welcome calls");
    check(wel.includes("Scheduled") && wel.includes("Salesforce"), "Scheduled view shows the scheduled campaign", wel);
    await page.getByRole("radio", { name: "Finished" }).click();
    check((await rowText(page, "Survey november")).includes("Completed"), "Finished view shows the completed campaign");
    await page.getByRole("radio", { name: "Active" }).click();

    // Calling hours from the country pack.
    await page.getByRole("button", { name: "Calling hours" }).click();
    const hrs = await text(page, "[data-testid=hours-SA]");
    check(hrs.includes("Saudi Arabia") && hrs.includes("Mon 09:00–21:00") && hrs.includes("Fri No calls") && hrs.includes("Draft rules"), "Calling hours dialog shows the pack's hours", hrs);
    await page.keyboard.press("Escape");

    // New campaign jumps to the launch, which starts with the first focusable field.
    await page.getByRole("button", { name: "New campaign" }).click();
    await page.waitForTimeout(400);
    check(await page.evaluate(() => !!document.activeElement?.closest("[data-testid=launch-wizard]")), "New campaign focuses the launch");

    // Three steps.
    const wiz = page.getByTestId("launch-wizard");
    check(await wiz.getByRole("button", { name: "Launch" }).isDisabled(), "Launch waits until the three steps are filled");
    // 1 · Audience
    await wiz.getByRole("button", { name: /1 · Audience/ }).click();
    await page.locator("input[type=file][aria-label='Customers CSV file']").setInputFiles({ name: "late payers.csv", mimeType: "text/csv",
      buffer: Buffer.from("phone,name,consent_ai_voice\n+99900000101,Customer A,yes\n+99900000102,Customer B,yes\n+99900000103,Customer C,yes\n") });
    // Reading the file fills in the source, so wait for it before typing another one.
    await wiz.getByText("3 customers").first().waitFor();
    await page.locator("#wz-src").fill("Oracle billing");
    // Launch preview (P4-10): count after do-not-call numbers, and a sample.
    const pv = page.getByTestId("audience-preview");
    await pv.getByText("2 customers to call").waitFor();
    const pvText = await pv.innerText();
    check(pvText.includes("1 on do-not-call lists (left out)") && (await pv.locator("tbody tr").count()) === 3 && pvText.includes("Customer B"),
      "CSV preview: do-not-call count and the first customers", pvText.replace(/\s+/g, " "));
    check((await page.locator("#wz-name").inputValue()) === "late_payers", "name made from the file name", await page.locator("#wz-name").inputValue());
    // 2 · Who calls: AI agent (only published ones offered)
    await wiz.getByRole("button", { name: /2 · Who calls/ }).click();
    await page.locator("#wz-agent").click();
    const opts = await page.getByRole("option").allInnerTexts();
    check(opts.includes("Collections assistant") && !opts.includes("Draft only"), "only published AI agents are offered", opts);
    await page.getByRole("option", { name: "Collections assistant" }).click();
    await page.locator("#wz-brief").fill("Remind the customer that the invoice is overdue and offer a payment link.");
    // 3 · Schedule
    await wiz.getByRole("button", { name: /3 · Schedule/ }).click();
    await page.locator("#wz-cid").fill("+99900009000");
    const boxes = await wiz.innerText();
    check(boxes.includes("1 on do-not-call lists, left out"), "audience box says how many do-not-call numbers are left out", boxes.replace(/\s+/g, " "));
    check(boxes.includes("3 customers") && boxes.includes("Collections assistant · AI agent") && boxes.includes("Best time per customer") && boxes.includes("results saved to CRM"), "the three boxes summarise the choices", boxes.replace(/\s+/g, " "));
    await wiz.getByRole("button", { name: "Launch" }).click();
    await wiz.getByRole("alert").waitFor();
    check((await wiz.getByRole("alert").innerText()).includes("rules are a draft"), "start warning is shown before calling");
    await wiz.getByRole("button", { name: "Launch anyway" }).click();
    await page.locator("tr", { hasText: "Late payers" }).waitFor({ timeout: 5000 }).catch(() => {});
    const c = posts.campaigns[0] ?? {};
    check(posts.campaigns.length === 1 && c.mode === "ai_agent" && c.ai_agent_id === "collections" && c.results_to_crm === true && (c.best_time as { enabled?: boolean })?.enabled === true
      && c.caller_id_number === "+99900009000" && c.source === "Oracle billing" && (c.ai as { brief?: string })?.brief?.startsWith("Remind") && !c.queue_id, "created one AI agent campaign with best time and CRM", c);
    check(posts.lists.length === 1 && (posts.lists[0]!.records as unknown[]).length === 3, "imported the three customers once", posts.lists.map((l) => (l.records as unknown[]).length));
    check(posts.starts.length === 2 && posts.starts[1]!.acknowledge_warnings === true, "started after acknowledging the warning", posts.starts);
    check((await rowText(page, "Late payers")).includes("Running"), "launched campaign shows as running", await rowText(page, "Late payers"));
    check(!(await wiz.getByRole("alert").count()), "warning cleared after launch");

    // A list from a connected system (P4-10): pick it, see the preview, launch.
    await wiz.getByRole("button", { name: /1 · Audience/ }).click();
    await page.locator("#wz-list").click();
    const lists = await page.getByRole("option").allInnerTexts();
    check(lists.includes("Billing sandbox · Invoices overdue 30 days (4)") && lists.length === 2, "lists of connected systems are offered", lists);
    check((await wiz.innerText()).includes("Not answering: Salesforce"), "a system that does not answer is named");
    await page.getByRole("option", { name: /Invoices overdue 30 days/ }).click();
    await pv.getByText("3 customers to call").waitFor();
    const sysText = await pv.innerText();
    check(sysText.includes("Billing sandbox: Invoices overdue 30 days") && sysText.includes("1 on do-not-call lists (left out)") && sysText.includes("1 without a phone number in Billing sandbox")
      && (await pv.locator("tbody tr").count()) === 4 && sysText.includes("Layla Haddad") && /amount due/i.test(sysText), "system list preview: count, do-not-call, no phone, sample with fields", sysText.replace(/\s+/g, " "));
    check((await page.locator("#wz-name").inputValue()) === "invoices_overdue_30_days" && (await page.locator("#wz-src").inputValue()) === "Billing sandbox", "name and source from the list");
    await wiz.getByRole("button", { name: /3 · Schedule/ }).click();
    await wiz.getByRole("button", { name: "Launch" }).click();
    await wiz.getByRole("button", { name: "Launch anyway" }).click();
    await page.getByText(/do-not-call number left out/).first().waitFor({ timeout: 5000 }).catch(() => {});
    const l2 = posts.lists[1] as { source?: string; name?: string; records?: Array<{ phone: string; external_ref?: string; fields?: Record<string, string> }> } | undefined;
    check(l2?.source === "integration" && l2.name === "Billing sandbox: Invoices overdue 30 days" && l2.records?.length === 4 && l2.records[0]!.external_ref === "INV-24000"
      && l2.records[0]!.fields?.Name === "Layla Haddad" && l2.records[0]!.fields?.Invoice === "INV-24000", "imported the system list with its fields", l2);
    check(await page.getByText("1 do-not-call number left out").count() > 0, "launch says how many do-not-call numbers were left out");

    // Do-not-call list tab from the header.
    await page.getByRole("button", { name: "Do-not-call list", exact: true }).click();
    await page.waitForURL(/view=dnc/);
    check(page.url().includes("view=dnc"), "Do-not-call list opens the do-not-call tab");
    check(errors.length === 0, "no page errors (admin)", errors);
    if (process.env.SHOT) {
      reset();
      await page.goto(url + "/campaigns");
      await page.getByTestId("campaign-tiles").waitFor();
      await page.getByTestId("launch-wizard").getByRole("button", { name: /2 · Who calls/ }).click();
      await page.setViewportSize({ width: 1440, height: 1500 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.SHOT });
    }
    await ctx.close();
  }

  // ---- supervisor: overview, no launch ----
  reset();
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/campaigns");
    await page.getByTestId("campaign-tiles").waitFor();
    check(!(await page.getByTestId("launch-wizard").count()) && !(await page.getByRole("button", { name: "New campaign" }).count()), "supervisor sees no launch");
    check(await page.getByRole("button", { name: "Calling hours" }).count() === 1, "supervisor can still see calling hours");
    await ctx.close();
  }

  // ---- axe: light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  reset();
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/campaigns");
      await page.getByTestId("campaign-tiles").waitFor();
      await page.getByTestId("launch-wizard").getByRole("button", { name: /1 · Audience/ }).click();
      await page.locator("#wz-list").click();
      await page.getByRole("option", { name: /Invoices overdue 30 days/ }).click();
      await page.getByTestId("audience-preview").getByText("3 customers to call").waitFor();
      const v1 = await axe(page);
      check(v1.length === 0, `axe ${theme} ${width}px audience step with a list preview: no violations`, v1);
      const over1 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(over1 <= 0, `${theme} ${width}px audience step: no sideways scroll`, over1);
      await page.getByTestId("launch-wizard").getByRole("button", { name: /2 · Who calls/ }).click();
      await page.waitForTimeout(300);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px page with launch step open: no violations`, v);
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
