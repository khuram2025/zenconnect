/**
 * Analytics > Conversations, Customer satisfaction (build plan P1-03), against a stub server: the reporting
 * batch for the "surveys" source answers with scores by channel, agent, AI agent and queue. Checks:
 *   - the section shows the average, satisfied share, sent and response rate, and each breakdown;
 *   - the batch asks for every breakdown by its dimension, answered scores only;
 *   - with no answers it says how surveys are switched on;
 *   - axe (WCAG 2.1 A/AA), light and dark, 320/768/1440 px, no sideways scroll.
 * Run: npm run build && npx tsx e2e/analytics-satisfaction.e2e.ts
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

const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "sup@northwind.demo", display_name: "Sara Supervisor", roles: ["agent", "supervisor", "tenant_admin"], sip_subscriber_id: null, extension: "2101" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};

let empty = false;
const surveyQueries: Array<{ key: string; query: { dimensions?: string[]; filters?: unknown[] } }> = [];
const result = (rows: unknown[], totals: Record<string, unknown> = {}) => ({ columns: [], rows, totals });
const by = (dim: string, rows: Array<[string | null, number, number]>) =>
  result(empty ? [] : rows.map(([v, avg, n]) => ({ [dim]: v, survey_csat_avg: avg, surveys_answered: n })));
function surveys() {
  const totals = empty
    ? { survey_csat_avg: null, survey_satisfied_pct: null, surveys_sent: 0, survey_response_rate_pct: null, surveys_answered: 0, surveys_declined: 0 }
    : { survey_csat_avg: 4.2, survey_satisfied_pct: 81.5, surveys_sent: 412, survey_response_rate_pct: 38.6, surveys_answered: 173, surveys_declined: 9 };
  return [
    { key: "kpi", result: result([], totals) },
    { key: "scores", result: result(empty ? [] : [["5", 96], ["4", 45], ["3", 14], ["2", 8], ["1", 10]].map(([s, n]) => ({ survey_score: s, surveys_answered: n }))) },
    { key: "channel", result: by("channel", [["voice", 4.4, 88], ["whatsapp", 4.1, 51], ["chat", 3.9, 34]]) },
    { key: "agent", result: by("agent", [["Alice Ahmed", 4.6, 41], ["Bilal Khan", 3.8, 27], [null, 4.3, 70]]) },
    { key: "ai_agent", result: by("ai_agent", [["Noor", 4.3, 70], ["Sami (billing)", 3.7, 12]]) },
    { key: "queue", result: by("queue", [["Support", 4.0, 61], ["Billing", 4.5, 32]]) },
  ];
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === "/api/v1/services") return json(200, { items: [{ name: "reporting", available: true }] });
      if (path === `/api/v1/svc/reporting/tenants/${TID}/reporting/query/batch`) {
        let b = "";
        req.on("data", (c) => { b += c; });
        req.on("end", () => {
          const qs = (JSON.parse(b || "{}").queries ?? []) as typeof surveyQueries;
          if (qs.some((q) => q.key === "scores")) {
            surveyQueries.splice(0, surveyQueries.length, ...qs);
            return json(200, { results: surveys() });
          }
          return json(200, { results: qs.map((q) => ({ key: q.key, result: result([], { conversations: 0 }) })) });
        });
        return;
      }
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
    }
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    close: () => srv.close(),
  })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
const PAGE = "/analytics?section=conversations";

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(url + PAGE);
    const sec = page.getByTestId("satisfaction");
    await sec.waitFor({ timeout: 10000 });
    await sec.getByText("Alice Ahmed").waitFor({ timeout: 8000 });
    const text = (await sec.innerText()).replace(/\s+/g, " ");
    check(text.includes("Customer satisfaction"), "section heading");
    check(/Average satisfaction \(1–5\) 4\.2/.test(text), "average score tile", text.slice(0, 300));
    check(text.includes("Satisfied (4 or 5) 82%") && text.includes("Surveys sent 412") && text.includes("Response rate 39%"), "satisfied, sent and response rate", text.slice(0, 400));
    check(text.includes("173 answers") && text.includes("9 declined or opted out"), "answers and declines in the hints");
    for (const s of ["Phone", "WhatsApp", "Web chat", "Bilal Khan", "No agent (AI or bot only)", "Noor", "Sami (billing)", "Support", "Billing"]) {
      check(text.includes(s), `shows ${s}`);
    }
    check(text.includes("4.6") && text.includes("41 answers"), "agent average and answers");
    check(text.includes("never surveyed again"), "opt-out note");
    const dims = Object.fromEntries(surveyQueries.map((q) => [q.key, q.query.dimensions?.[0] ?? null]));
    check(dims.channel === "channel" && dims.agent === "agent" && dims.ai_agent === "ai_agent" && dims.queue === "queue" && dims.scores === "survey_score",
      "the batch asks by channel, agent, AI agent, queue and score", dims);
    const agentQ = surveyQueries.find((q) => q.key === "agent");
    check(JSON.stringify(agentQ?.query.filters ?? []).includes("survey_score"), "breakdowns count answered surveys only", agentQ);
    check(errors.length === 0, "no page errors", errors);

    if (process.env.SHOT) {
      const big = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce", bypassCSP: true });
      const p = await big.newPage();
      await p.goto(url + PAGE);
      await p.getByTestId("satisfaction").getByText("Alice Ahmed").waitFor({ timeout: 8000 });
      await p.waitForTimeout(400);
      await p.getByTestId("satisfaction").screenshot({ path: process.env.SHOT });
      await big.close();
    }

    empty = true;
    await page.reload();
    await page.getByTestId("satisfaction-empty").waitFor({ timeout: 8000 });
    const msg = await page.getByTestId("satisfaction-empty").innerText();
    check(msg.includes("AI agents page") && msg.includes("Channels"), "empty period says how surveys are switched on", msg);
    empty = false;
    await ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + PAGE);
      await page.getByTestId("satisfaction").getByText("Alice Ahmed").waitFor({ timeout: 10000 });
      await page.waitForTimeout(400);
      await page.addScriptTag({ content: AXE });
      const v = await page.evaluate(async () => {
        const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
          rules: { "scrollable-region-focusable": { enabled: false } },
        });
        return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
      });
      check(v.length === 0, `axe ${theme} ${width}px analytics conversations: no violations`, v);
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
