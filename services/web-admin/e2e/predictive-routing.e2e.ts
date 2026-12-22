/**
 * Predictive routing on the queue dialog (ADR 0005 section 14). Serves dist/web with a stubbed session and ACD and
 * checks: off by default with nothing asked of the ACD, hidden for ring-all queues (and saved as off), the settings
 * that are sent, each state of the report in words, and axe (WCAG 2.1 A/AA) in light and dark.
 *
 *   npm run build && npx tsx e2e/predictive-routing.e2e.ts        (OUT=dir keeps screenshots)
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const DIST = resolve(import.meta.dirname, "../dist/web");
if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const QID = "0193a1f2-0000-7000-8000-0000000000a1";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@example.test", display_name: "Test Admin", roles: ["tenant_admin"], sip_subscriber_id: null, extension: null },
  tenants: [{ id: TID, slug: "example", name: "Example", sip_domain: "example.test", demo: false }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
const agents = ["Agent One", "Agent Two"].map((display_name, i) => ({
  id: `0193a1f2-0000-7000-8000-0000000000b${i}`, extension: `100${i + 1}`, sip_subscriber_id: i + 1, user_id: null, display_name, enabled: true, skills: [], capacity: { voice: 1 }, live: null,
}));
const queue: Record<string, unknown> = {
  id: QID, name: "support", display_name: "Support", number: "8000", channels: ["voice"], strategy: "longest_idle", sla_seconds: 20, ring_timeout_seconds: 20, wrap_up_seconds: 10,
  max_wait_seconds: 0, max_waiting: 0, auto_answer: false, no_answer_away: true, enabled: true, skills: [], members: agents.map((a) => a.id),
  predictive_mode: "off", predictive_goal: "resolution", predictive_control_pct: 20,
};
const arm = (scored: number, score_pct: number | null) => ({ calls: scored, scored, score_pct, avg_talk_seconds: 200 });
const model = { goal: "resolution", trained_at: "2026-12-22T05:00:00Z", ready: true, reason: "ok", samples: 12400, agents: 14 };
const base = { goal: "resolution", control_pct: 20, days: 90, decisions: 2100, difference_pct: null, low_pct: null, high_pct: null, verdict: "collecting" };
let report: unknown = null;
let reads = 0;
const saved: Array<Record<string, unknown>> = [];

const srv = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (path.startsWith("/api/")) {
    const acd = `/api/v1/svc/acd/tenants/${TID}`;
    if (path === "/api/v1/auth/session") return json(200, session);
    if (path === "/api/v1/services") return json(200, { items: [{ name: "acd", available: true }] });
    if (path === `${acd}/queues`) return json(200, { items: [queue], next_cursor: null });
    if (path === `${acd}/agents`) return json(200, { items: agents, next_cursor: null });
    if (path === `${acd}/skills`) return json(200, { items: [], next_cursor: null });
    if (path === `${acd}/queues/${QID}/predictive`) { reads++; return json(200, report); }
    if (path === `${acd}/queues/${QID}` && req.method === "PATCH") {
      let b = "";
      req.on("data", (c) => { b += c; });
      req.on("end", () => { saved.push(JSON.parse(b)); Object.assign(queue, JSON.parse(b)); json(200, queue); });
      return;
    }
    return json(404, { status: 404, code: "not_found", title: "Not in this test" });
  }
  const file = join(DIST, path);
  const f = extname(path) && existsSync(file) && statSync(file).isFile() ? file : join(DIST, "index.html");
  res.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" }).end(readFileSync(f));
});
await new Promise<void>((r) => { srv.listen(0, "127.0.0.1", r); });
const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: process.env.OUT ? 2 : 1 });
const card = page.getByRole("region", { name: "Predictive routing" });
const open = async () => {
  await page.goto(`${url}/queues`);
  await page.getByRole("button", { name: "Actions for support" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("dialog").waitFor();
};
const pick = async (field: string, option: string) => {
  await page.getByLabel(field, { exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};
const save = async () => { await page.getByRole("button", { name: "Save", exact: true }).click(); await page.getByRole("dialog").waitFor({ state: "detached" }); };
const shot = async (name: string) => { if (process.env.OUT) { await card.scrollIntoViewIfNeeded(); await card.screenshot({ path: join(process.env.OUT, `${name}.png`) }); } };

try {
  await open();
  check("off by default, nothing asked of the ACD", (await card.innerText()).includes("Off") && (await card.getByRole("status").count()) === 0 && reads === 0);
  await pick("Use it", "On");
  check("switched on, not saved yet", await card.getByLabel("Callers kept on normal routing").inputValue() === "20");
  report = { ...base, mode: "off", model: null, predictive: arm(0, null), control: arm(0, null) };
  await save();
  check("saves the settings", saved[0]?.predictive_mode === "on" && saved[0]?.predictive_goal === "resolution" && saved[0]?.predictive_control_pct === 20, saved[0]);

  const says = async (name: string, r: unknown, ...words: string[]) => {
    report = r;
    await open();
    const s = card.getByRole("status");
    await s.getByText(words[0]!).waitFor({ timeout: 5000 }).catch(() => {});
    const text = await s.innerText();
    check(name, words.every((w) => text.includes(w)), text);
    await shot(name.replaceAll(" ", "-"));
  };
  const on = { ...base, mode: "on", predictive: arm(0, null), control: arm(0, null) };
  await says("not trained", { ...on, model: null }, "Learning from past calls");
  await says("too few calls", { ...on, model: { ...model, ready: false, reason: "not_enough_calls", samples: 120 } }, "Only 120 past calls", "Normal routing");
  await says("no gain", { ...on, model: { ...model, ready: false, reason: "no_gain" } }, "no measurable difference");
  await says("measuring", { ...on, model, predictive: arm(80, 81), control: arm(21, 70) }, "Still measuring: 80 calls", "12,400 calls by 14 agents");
  await says("worse", { ...on, model, predictive: arm(800, 61), control: arm(210, 70), difference_pct: -9, low_pct: -16.1, high_pct: -1.9, verdict: "worse" }, "consider switching it off", "-9 points");
  await says("better", { ...on, model, predictive: arm(800, 81.2), control: arm(210, 70.4), difference_pct: 10.8, low_pct: 4.1, high_pct: 17.5, verdict: "better" }, "Predictive routing is better", "+10.8 points", "81.2%", "70.4%");
  await page.evaluate(AXE);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => { document.documentElement.classList.toggle("dark", t === "dark"); }, theme);
    await page.waitForTimeout(300);
    const v = await page.evaluate(async () => {
      const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown }> }> }> } }).axe
        .run("section[aria-label='Predictive routing']", { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
      return r.violations.map((x) => `${x.id}: ${x.nodes.map((n) => String(n.target)).join(", ")}`);
    });
    check(`axe ${theme}`, v.length === 0, v);
  }

  await page.getByRole("combobox").filter({ hasText: "Longest idle agent" }).click();
  await page.getByRole("option", { name: "Ring all agents at once" }).click();
  check("hidden for ring-all queues", (await card.count()) === 0);
  await save();
  check("and saved as off", saved.at(-1)?.predictive_mode === "off", saved.at(-1));
} finally {
  await browser.close();
  srv.close();
}
if (failed) { console.error(`${failed} checks failed`); process.exit(1); }
