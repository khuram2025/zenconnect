/**
 * "Ask your contact center" (build plan P2-16), against a stub server with the web-admin POST /tenants/:tid/ask
 * shapes (services/web-admin/server/src/routes/ask.ts). Checks:
 *   - the box sits on Call intelligence; an example chip asks its question (with the viewer's time zone);
 *   - a "why" answer: narrative, "Based on N conversations", "Sources shown", number tiles, sources that open
 *     (topic table; the conversations themselves from conv-intel; the query behind them);
 *   - the next step "Start follow-up campaign" opens Campaigns with the launch prefilled (name, source, brief)
 *     and the topic's customers loaded as the audience, the same count as the answer (P4-15);
 *   - a "what" answer from Analytics > Ask AI: numbers, "no AI used" for rule answers, the report rows and query;
 *   - a refused question shows the reason and no numbers; agents get no Ask AI button;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px with an answer open, and the dialog; no page errors.
 *
 *   npm run build && npx tsx e2e/ask.e2e.ts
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "ask@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const FROM = new Date(Date.now() - 30 * 86_400_000).toISOString(), TO = new Date().toISOString();
const topic = (key: string, label: string, count: number, change: number, signal: string) =>
  ({ key, label, kind: "normal", count, share_pct: 14.3, previous: Math.round(count / (1 + change / 100)), change_pct: change, signal, merged_from: [], surge_at: null });
const WHY = {
  kind: "why", status: "answered", mode: "topic", question: "", period: { label: "last 30 days", from: FROM, to: TO },
  narrative: "Delivery delay was the reason for 1,284 conversations in the last 30 days, up 38% on the period before. 41% of these customers ended the call unhappy.",
  topic: topic("delivery_delay", "Delivery delay", 1284, 38, "rising"),
  top: [topic("delivery_delay", "Delivery delay", 1284, 38, "rising"), topic("refund_status", "Refund status", 962, 6, "steady")],
  detail: { conversations: 1284, customers: 1103 },
  numbers: [
    { label: "Delivery delay conversations", value: 1284, unit: "count", source: "topics" },
    { label: "Share of all conversations", value: 14.3, unit: "percent", source: "topics" },
    { label: "Customers unhappy at the end", value: 41, unit: "percent", source: "conversations" },
    { label: "Customers", value: 1103, unit: "count", source: "conversations" },
  ],
  sources: [
    { id: "topics", kind: "topic_trend", label: "Why customers call, last 30 days", detail: "Topics found by AI in every conversation.", query: { endpoint: "GET insights/topics", from: FROM, to: TO } },
    { id: "conversations", kind: "topic_conversations", label: "1,284 conversations about Delivery delay, last 30 days", detail: "Conversations whose contact reason is Delivery delay.",
      query: { endpoint: "GET insights/topics/{key}/conversations", key: "delivery_delay", from: FROM, to: TO } },
  ],
  next_step: { kind: "campaign", title: "Follow up with the 1103 customers who called about Delivery delay", reason: "Delivery delay is rising; a proactive message can answer the next callers before they call.",
    audience: { topic: "delivery_delay", label: "Delivery delay", from: FROM, to: TO, customers: 1103 } },
  latency_ms: 42,
};
const SPEC = { metrics: ["service_level_pct"], dimensions: ["queue"], period: { preset: "last_week" } };
const WHAT = {
  kind: "what", status: "answered", question: "", planner: "rules", narrative: "Service level last week was 82% across 2 queues.",
  numbers: [{ label: "Service level", value: 82, unit: "percent", source: "report" }],
  sources: [{ id: "report", kind: "report", label: "Service level by queue, last week", detail: "Chosen by the built-in question rules (no AI used) from the report catalog.", query: SPEC }],
  next_step: null,
  what: { explanation: "Service level by queue, last week", result: { columns: [{ key: "queue", label: "Queue", kind: "dimension" }, { key: "service_level_pct", label: "Service level", kind: "metric", unit: "percent" }],
    rows: [{ queue: "Support", service_level_pct: 85.2 }, { queue: "Billing", service_level_pct: 77.9 }] } },
  latency_ms: 18,
};
const REFUSED = { kind: "refused", status: "rejected", question: "", message: "I don't give out personal details such as phone numbers, email or home addresses. Totals, reasons and example calls are fine.", numbers: [], sources: [], next_step: null };
const CONVS = { key: "delivery_delay", from: FROM, to: TO, detail: { conversations: 1284, examples: [
  { call_id: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b12", started_at: new Date(Date.now() - 3_600_000).toISOString(), channel: "voice", language: "en", agent_extension: "2001", sentiment: -0.6,
    summary: "Order 4471 is three days late; the courier lost the parcel.", quote: "My order was meant to come on Monday", quote_ms: 4200 },
  { call_id: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b13", started_at: new Date(Date.now() - 7_200_000).toISOString(), channel: "voice", language: "ar", agent_extension: null, sentiment: 0.1,
    summary: "Asked for a new delivery date; given Thursday.", quote: null, quote_ms: null },
] } };
const OVERVIEW = { time_zone: "Asia/Riyadh", tiles: { calls_placed_today: 0, running_campaigns: 0, connect_rate_pct: null, best_time_lift_pts: null, conversions_today: 0, conversion_pct: null,
  ai_handled_pct: null, ai_connected_today: 0, abandon_rate_pct: null, abandon_limit_pct: 3, live_answers_today: 0, dnc_checked_pct: 100 }, campaigns: [] };

const asked: Array<Record<string, unknown>> = [];
// The topic's customers with a phone number: as many as the answer counted (P4-15).
const AUDIENCE = { key: "delivery_delay", label: "Delivery delay", from: FROM, to: TO, customers: 1103, truncated: false,
  items: Array.from({ length: 1103 }, (_, i) => ({ customer_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, name: `Customer ${i + 1}`,
    language: "en", phone: `+9665${String(10_000_000 + i)}`, conversations: 1 + (i % 3), last_contact_at: TO })) };
const audienceAsked: string[] = [];
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const full = req.url ?? "/";
    const path = decodeURIComponent(full.split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const ci = `/api/v1/svc/conv-intel/tenants/${TID}/`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: ["conv-intel", "reporting", "dialer", "acd"].map((name) => ({ name, available: true })) });
      if (path === `/api/v1/tenants/${TID}/directory`) return json(200, { items: [] });
      if (path === `/api/v1/tenants/${TID}/ask` && req.method === "POST") {
        const b = await body(req);
        asked.push(b);
        const q = String(b.question ?? "");
        if (/phone number/i.test(q)) return json(200, { ...REFUSED, question: q });
        if (/^why|complain/i.test(q)) return json(200, { ...WHY, question: q });
        return json(200, { ...WHAT, question: q });
      }
      if (path === `${ci}insights/topics/delivery_delay/conversations`) return json(200, CONVS);
      if (path === `${ci}insights/topics/delivery_delay/audience`) {
        audienceAsked.push(full);
        return json(200, AUDIENCE);
      }
      if (path.startsWith(ci)) {
        const rest = path.slice(ci.length);
        if (rest === "insights/topics") return json(200, { from: FROM, to: TO, previous_from: FROM, previous_complete: true, conversations: 9000, hidden: [], items: WHY.top });
        if (rest === "insights/mood") return json(200, { days: [] });
        if (rest === "quality/coverage") return json(200, { target_seconds: 600, overall: { language: "", ended: 0, scorable: 0, scored: 0, scored_pct: 0, within_target_pct: 0 }, languages: [] });
        if (rest === "quality/agents") return json(200, { items: [] });
      }
      if (path === `/api/v1/svc/dialer/tenants/${TID}/campaigns/overview`) return json(200, OVERVIEW);
      if (path === `/api/v1/tenants/${TID}/ai-agents`) return json(200, { items: [] });
      if (path === `/api/v1/svc/acd/tenants/${TID}/queues`) return json(200, { items: [] });
      if (path.startsWith("/api/v1/tenants/") && path.endsWith("/ai-agents/live")) return json(200, { live: 0, source: "demo", agents: [] });
      return json(404, { title: "Not found", status: 404 });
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
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Shared Table scroller finding, fixed on the integration branch (see navigation.e2e.ts).
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}
const ctxOpts = { deviceScaleFactor: 1, reducedMotion: "reduce" as const, bypassCSP: true };

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ ...ctxOpts, viewport: { width: 1440, height: 1000 }, timezoneId: "Asia/Riyadh" });
    await ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/intelligence?view=trends");
    const box = page.getByTestId("ask-contact-center");
    await box.waitFor();
    check(await box.getByRole("heading", { name: "Ask your contact center" }).isVisible(), "Call intelligence has the Ask your contact center box");
    // An example chip asks its question with the viewer's time zone.
    await box.getByRole("button", { name: "Why are customers calling about delivery delays?" }).click();
    await page.getByTestId("ask-answer").waitFor();
    check(asked.at(-1)?.question === "Why are customers calling about delivery delays?" && asked.at(-1)?.time_zone === "Asia/Riyadh", "example chip posts the question and time zone", asked.at(-1));
    check(await page.locator("#ask-cc").inputValue() === "Why are customers calling about delivery delays?", "the chip fills the question box");
    const ans = await text(page, '[data-testid="ask-answer"]');
    check(ans.includes("From the conversations") && ans.includes("Based on 1,284 conversations") && ans.includes("Sources shown"), "why answer: source pills", ans.slice(0, 200));
    check(ans.includes("up 38% on the period before"), "why answer: narrative", ans.slice(0, 300));
    check(ans.includes("Customers unhappy at the end") && ans.includes("41%") && ans.includes("1,103"), "why answer: number tiles", ans);
    // Sources open: the topic table, the conversations themselves (from conv-intel), and the query.
    await page.getByRole("button", { name: /Why customers call, last 30 days/ }).click();
    const src1 = await text(page, '[aria-label="Sources"]');
    check(src1.includes("Refund status") && src1.includes("+38%"), "source 1 opens the topic table", src1);
    await page.getByRole("button", { name: /1,284 conversations about Delivery delay/ }).click();
    await page.getByText("the courier lost the parcel").waitFor();
    const src2 = await text(page, '[aria-label="Conversations"]');
    check(src2.includes("My order was meant to come on Monday") && src2.includes("unhappy") && src2.includes("AR"), "source 2 lists the conversations with summary and the customer's words", src2);
    await page.locator('[aria-label="Sources"] summary').last().click();
    const q = await text(page, '[aria-label="Sources"] pre >> nth=-1');
    check(q.includes("delivery_delay") && q.includes("insights/topics/{key}/conversations"), "the query behind the numbers can be opened", q);
    check(errors.length === 0, "no page errors (Call intelligence)", errors);
    // Axe on this state at 1440 light, before leaving the page.
    const v = await axe(page);
    check(v.length === 0, "axe light 1440px with an answer and sources open", v);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: false });
    // Next step: a prefilled campaign.
    await page.getByRole("button", { name: "Start follow-up campaign" }).click();
    await page.waitForURL(/\/campaigns/);
    await page.locator("#wz-name").waitFor();
    check(await page.locator("#wz-name").inputValue() === "delivery_delay", "campaign launch prefilled: name", await page.locator("#wz-name").inputValue());
    check((await page.locator("#wz-src").inputValue()).startsWith("Call intelligence: Delivery delay"), "campaign launch prefilled: source", await page.locator("#wz-src").inputValue());
    check(!page.url().includes("name=") && !page.url().includes("topic="), "prefill parameters are cleared from the address", page.url());
    await page.getByTestId("topic-audience").filter({ hasText: "1,103 customers" }).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const aud = await text(page, '[data-testid="topic-audience"]');
    check(aud.includes("1,103 customers who contacted you about Delivery delay") && !aud.includes("counted"), "campaign audience: the topic's customers, the same count as the answer", aud);
    const box1 = await text(page, '[data-testid="launch-wizard"] button[aria-controls="wizard-step"] >> nth=0');
    check(box1.includes("1,103 customers"), "wizard step 1 shows the audience size", box1);
    const aq = new URLSearchParams(audienceAsked[0]?.split("?")[1] ?? "");
    check(audienceAsked.length >= 1 && aq.get("from") === FROM && aq.get("to") === TO && aq.get("limit") === "50000", "audience loaded for the answer's period", audienceAsked);
    await page.getByRole("button", { name: /Who calls/ }).click().catch(() => undefined);
    const brief = await page.locator("#wz-brief").inputValue().catch(() => "");
    check(brief.includes("Delivery delay is rising"), "campaign launch prefilled: what the campaign is about", brief);
    check(errors.length === 0, "no page errors (campaign)", errors);
    await ctx.close();
  }
  {
    // Analytics > Ask AI: a "what" answer from the reports, then a refusal.
    const ctx = await browser.newContext({ ...ctxOpts, viewport: { width: 1440, height: 1000 } });
    await ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/analytics");
    // The page's own button: the top bar has another "Ask AI", which opens the assistant.
    await page.getByRole("main").getByRole("button", { name: "Ask AI" }).click();
    const dlg = page.getByRole("dialog", { name: "Ask your contact center" });
    await dlg.waitFor();
    check(await page.locator("#ask-cc").evaluate((e) => e === document.activeElement), "Ask AI opens the dialog with the question box focused");
    await page.locator("#ask-cc").fill("Service level by queue last week");
    await page.keyboard.press("Enter");
    await dlg.getByTestId("ask-answer").waitFor();
    const a = await text(page, '[role="dialog"] [data-testid="ask-answer"]');
    check(a.includes("From the reports") && a.includes("no AI used") && a.includes("82%"), "what answer: from the reports, rules, number", a);
    await dlg.getByRole("button", { name: /Service level by queue, last week/ }).click();
    const rows = await text(page, '[aria-label="Report rows"]');
    check(rows.includes("Support") && rows.includes("85%") && rows.includes("Billing") && rows.includes("78%"), "the report source opens its rows", rows);
    await dlg.locator("summary").click();
    check((await text(page, '[role="dialog"] pre')).includes("service_level_pct"), "the report query can be opened");
    const v = await axe(page);
    check(v.length === 0, "axe light 1440px with the dialog and a report source open", v);
    await page.locator("#ask-cc").fill("Give me the phone number of the last caller");
    await page.keyboard.press("Enter");
    await dlg.locator('[data-status="refused"]').waitFor();
    const r = await text(page, '[role="dialog"] [data-testid="ask-answer"]');
    check(r.includes("personal details") && !r.includes("Sources"), "refused question: reason, no numbers or sources", r);
    check(errors.length === 0, "no page errors (Analytics)", errors);
    await ctx.close();
  }
  {
    session = me(["agent"], "Adam Agent");
    const ctx = await browser.newContext({ ...ctxOpts, viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(url + "/analytics");
    await page.locator("aside.zc-sidebar").waitFor();
    await page.waitForTimeout(500);
    check(await page.getByRole("button", { name: "Ask AI" }).count() === 0 && await page.getByTestId("ask-contact-center").count() === 0, "agents get no Ask AI button or box");
    await ctx.close();
    session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  }
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ ...ctxOpts, viewport: { width, height: 900 }, colorScheme: theme });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/intelligence?view=trends");
      await page.locator("#ask-cc").fill("What are customers complaining about this month?");
      await page.keyboard.press("Enter");
      await page.getByTestId("ask-answer").waitFor();
      await page.getByRole("button", { name: /1,284 conversations about Delivery delay/ }).click();
      await page.getByText("the courier lost the parcel").waitFor();
      await page.waitForTimeout(200);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px (Call intelligence, answer open): no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      await page.goto(url + "/analytics");
      await page.getByRole("main").getByRole("button", { name: "Ask AI" }).click();
      await page.locator("#ask-cc").fill("Service level by queue last week");
      await page.keyboard.press("Enter");
      await page.getByTestId("ask-answer").waitFor();
      await page.getByRole("button", { name: /Service level by queue, last week/ }).click();
      const v2 = await axe(page);
      check(v2.length === 0, `axe ${theme} ${width}px (Ask AI dialog, report open): no violations`, v2);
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
