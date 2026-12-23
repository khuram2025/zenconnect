/**
 * Call intelligence page (build plan P2-15). Serves dist/web with stand-ins for conv-intel's topics, mood,
 * agent scores and coverage (same shapes as services/conv-intel/openapi.yaml) and checks:
 *   - the menu has Call intelligence under Contact center, after Analytics, for supervisors (not agents);
 *   - five tiles from the data (conversations, average score with its change, positive mood, compliance,
 *     coaching moments) and the "scored by AI" pill from coverage;
 *   - the topic table with signals, the mood chart, and the scorecard per agent with names from the
 *     directory, Compliance and Empathy columns and a coaching column;
 *   - the language filter and period reach the API (language=ar, a 7-day window) and Export downloads a CSV;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/call-intelligence.e2e.ts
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "ci@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const topic = (label: string, count: number, previous: number, change: number | null, signal: string, kind = "normal") =>
  ({ key: label.toLowerCase(), label, kind, count, share_pct: Math.round((count / 9000) * 1000) / 10, previous, change_pct: change, signal, merged_from: [], surge_at: null });
const TOPICS = {
  from: "", to: "", previous_from: "", previous_complete: true, conversations: 9000, hidden: [],
  items: [topic("Delivery delay", 1284, 930, 38, "rising"), topic("Refund status", 962, 907, 6, "steady"), topic("Account access", 771, 364, 112, "new_spike"),
    topic("Invoice copy", 640, 703, -9, "falling"), topic("Trade-in", 512, 423, 21, "opportunity", "opportunity")],
};
const day = (i: number) => new Date(Date.now() - (59 - i) * 86_400_000).toISOString().slice(0, 10);
const MOOD = { days: Array.from({ length: 60 }, (_, i) => ({ day: day(i), conversations: 800, with_mood: 800, positive_pct: i < 30 ? 44 : 47 + (i % 3), negative_pct: 10 - (i % 2) })) };
const agent = (ext: string, n: number, avg: number, pass: number, comp: number, emp: number, needs = 2) => ({
  agent_extension: ext, evaluations: n, avg_score_pct: avg, pass_rate: pass, auto_fails: 0, needs_review: needs, disputed: 0, avg_customer_sentiment: 0.3,
  avg_agent_talk_ratio: 0.45, sections: { "Greeting and verification": avg, Compliance: comp, "Empathy and tone": emp }, prev_avg_score_pct: avg - 2,
});
const AGENTS = { items: [agent("2001", 412, 96, 0.99, 98, 95), agent("2002", 388, 86, 0.8, 97, 84), agent("2003", 342, 76, 0.4, 81, 80, 9)] };
const PREV = { items: [agent("2001", 400, 93, 0.97, 98, 94), agent("2002", 380, 84, 0.8, 96, 82), agent("2003", 330, 75, 0.4, 80, 79)] };
const COVERAGE = { target_seconds: 600, overall: { language: "", ended: 9100, scorable: 9000, scored: 9000, scored_pct: 100, within_target_pct: 99.6 },
  languages: [{ language: "ar", ended: 3000, scorable: 3000, scored: 2990, scored_pct: 99.7, within_target_pct: 99.1 }],
  ai_handled: { ended: 1240, scored: 1240, scored_pct: 100, within_target: 1238, within_target_pct: 99.8 } };
const aiAgent = (id: string, n: number, avg: number, contained: number, handed: number, autoFails: number, safe: number) => ({
  ai_agent_id: id, evaluations: n, conversations: n, avg_score_pct: avg, pass_rate: 0.9, auto_fails: autoFails, needs_review: 3, contained,
  handed_over: handed, abandoned: n - contained - handed, avg_customer_sentiment: 0.2, sections: { Opening: 98, "Safe actions": safe }, prev_avg_score_pct: avg - 1,
});
const AI_AGENTS = { items: [aiAgent("order-status", 980, 91.4, 760, 200, 0, 97), aiAgent("chat_bot", 260, 78.2, 150, 90, 4, 72)] };
const REGISTRY = { items: [{ agent_id: "order-status", name: "Order status assistant", status: "published" }] };
const PEOPLE = { items: [{ extension: "2001", name: "Aisha Rahman" }, { extension: "2002", name: "Omar Khalid" }, { extension: "2003", name: "Yusuf Ali" }] };

const asked: string[] = [];
function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const full = req.url ?? "/";
    const path = decodeURIComponent(full.split("?")[0]!);
    const q = new URLSearchParams(full.split("?")[1] ?? "");
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const ci = `/api/v1/svc/conv-intel/tenants/${TID}/`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: true }] });
      if (path === `/api/v1/tenants/${TID}/directory`) return json(200, PEOPLE);
      if (path.startsWith(ci)) {
        asked.push(full);
        const rest = path.slice(ci.length);
        const ar = q.get("language") === "ar";
        if (rest === "insights/topics") return json(200, ar ? { ...TOPICS, conversations: 3000, items: TOPICS.items.slice(0, 2) } : TOPICS);
        if (rest === "insights/mood") return json(200, MOOD);
        if (rest === "quality/coverage") return json(200, COVERAGE);
        if (rest === "quality/ai-agents") return json(200, AI_AGENTS);
        if (rest === "quality/agents") {
          const from = Date.parse(q.get("from") ?? ""), to = Date.parse(q.get("to") ?? "");
          // the previous period ends where the current one starts (more than a minute ago)
          return json(200, to < Date.now() - 60_000 ? PREV : ar ? { items: AGENTS.items.slice(0, 1) } : AGENTS) && void from;
        }
      }
      if (path === `/api/v1/tenants/${TID}/ai-agents`) return json(200, REGISTRY);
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

let session: unknown = me(["agent", "supervisor"], "Sara Supervisor");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true, acceptDownloads: true });
    await ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/intelligence?view=trends");
    await page.getByRole("heading", { name: /Call intelligence/ }).waitFor();
    const nav = await page.locator("aside.zc-sidebar").innerText();
    check(/Analytics\s*Call intelligence/.test(nav), "menu: Call intelligence right after Analytics", nav.slice(0, 400));
    check((await page.locator('aside.zc-sidebar a[aria-current="page"]').innerText()).includes("Call intelligence"), "menu marks Call intelligence as the current page");
    await page.getByText("Aisha Rahman").waitFor();
    const head = await text(page, "main");
    check(head.includes("100% of conversations scored by AI"), "pill: coverage from quality/coverage", head.slice(0, 300));
    check(head.includes("9,000") && /Conversations analysed/.test(head), "tile: conversations analysed", head.slice(0, 600));
    // (412*96 + 388*86 + 342*76) / 1142 = 86.6; previous (400*93+380*84+330*75)/1110 = 84.6
    check(head.includes("86.6"), "tile: average score weighted by evaluations (matches the Quality page's endpoint)", head.slice(0, 600));
    check(head.includes("▲ 2.0 pts vs previous"), "tile: change in points against the previous period", head.slice(0, 700));
    check(head.includes("47.9%") || head.includes("48%") || head.includes("47.8%") || /4[78](\.\d)?%/.test(head), "tile: positive mood for the period", head.slice(0, 700));
    check(head.includes("13 flagged for review"), "tile: compliance with flagged count", head.slice(0, 900));
    check(/Coaching moments\s*287/.test(head), "tile: coaching moments = below pass (4 + 78 + 205)", head.slice(0, 900));
    const topics = await text(page, '[aria-label="Why customers call"]');
    check(topics.includes("Delivery delay") && topics.includes("Rising") && topics.includes("New spike") && topics.includes("Falling") && topics.includes("Opportunity") && topics.includes("+38%"),
      "topic table with change and signals", topics);
    const sc = await text(page, '[aria-label="AI quality scorecard per agent"]');
    check(sc.includes("Aisha Rahman") && sc.includes("None needed") && sc.includes("78 calls to review") && sc.includes("Coaching plan · 205 to review"), "scorecard: names from the directory and coaching column", sc);
    check(/compliance/i.test(sc) && /empathy/i.test(sc), "scorecard: Compliance and Empathy columns", sc.slice(0, 200));
    const ai = await text(page, '[aria-label="AI quality scorecard per AI agent"]');
    check(ai.includes("Order status assistant") && ai.includes("Chat bot") && ai.includes("77.6%") && ai.includes("4 auto-fails") && ai.includes("No auto-fails"),
      "AI agents: registry names, resolved alone share and auto-fails", ai);
    check((await text(page, "main")).includes("1,240 of 1,240 in this period"), "AI agents: coverage of AI-handled conversations");
    check(await page.getByText("Customer mood over 30 days").isVisible(), "mood chart");
    // Language and period reach the API.
    asked.length = 0;
    await page.getByRole("combobox").filter({ hasText: "All languages" }).click();
    await page.getByRole("option", { name: "Arabic" }).click();
    await page.getByRole("radio", { name: "7D" }).click();
    await page.waitForTimeout(400);
    const arTopics = asked.filter((u) => u.includes("insights/topics") && u.includes("language=ar"));
    check(arTopics.length > 0, "language filter sends language=ar", asked);
    const w = arTopics.at(-1) ? new URLSearchParams(arTopics.at(-1)!.split("?")[1]) : null;
    const span = w ? (Date.parse(w.get("to")!) - Date.parse(w.get("from")!)) / 86_400_000 : 0;
    check(Math.round(span) === 7, "period 7D asks for 7 days", span);
    check((await text(page, "main")).includes("99.7% of conversations scored by AI"), "pill follows the language (Arabic coverage)");
    const dl = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export" }).click();
    const file = await dl;
    const csv = readFileSync((await file.path())!, "utf8");
    check(file.suggestedFilename().startsWith("call-intelligence-7d-ar-") && csv.includes("Delivery delay") && csv.includes("Aisha Rahman") && csv.startsWith("Call intelligence,"),
      "Export downloads the figures as CSV", [file.suggestedFilename(), csv.slice(0, 200)]);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  // Agents do not get the menu item.
  session = me(["agent"], "Adam Agent");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/");
    await page.locator("aside.zc-sidebar").waitFor();
    await page.waitForTimeout(300);
    check(!(await page.locator("aside.zc-sidebar").innerText()).includes("Call intelligence"), "agents have no Call intelligence item");
    await ctx.close();
  }
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/intelligence?view=trends");
      await page.getByText("Aisha Rahman").first().waitFor();
      await page.waitForTimeout(300);
      if (process.env.SHOT && theme === "light" && width === 1440) await page.screenshot({ path: process.env.SHOT, fullPage: true });
      const v = await axe(page);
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
