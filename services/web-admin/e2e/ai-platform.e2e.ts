/**
 * AI platform (build plan P2-02 builder, P2-18 evaluations, P2-19 usage and budgets). Serves dist/web with
 * in-memory stand-ins for the registry, evaluation, integrations, ACD and AI gateway APIs and checks:
 *   - the five-step "New AI agent" builder: steps in order, Next held until step 1 is complete, the definition it
 *     saves (languages, greetings, knowledge, actions, hand-over queue and topics), starter evaluation cases, the
 *     evaluation shown while it runs, Publish held until it passes, then published; without a queue it cannot publish;
 *   - the agent's Evaluation section: a regression blocks publishing and says why, each case's failed check, adding a case;
 *   - AI settings > Usage and budgets: today and this month, cost by agent and by model, the CSV link, a budget
 *     added and saved, the "budget used up" banner;
 *   - axe (WCAG 2.1 A/AA) on the builder, the agent dialog and the usage tab, light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/ai-platform.e2e.ts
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

const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "ai@northwind.demo", display_name: "Nadia Admin", roles: ["agent", "tenant_admin", "supervisor"], sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
const QUEUES = [{ name: "support", display_name: "Support", number: "8001" }, { name: "billing", display_name: "Billing", number: "8002" }];
const ACTIONS = [
  { name: "crm_lookup_contact", description: "Find the caller's record in the connected CRMs by phone number.", kind: "read", input_schema: { type: "object", properties: { phone: { type: "string" } }, required: ["phone"] } },
  { name: "create_ticket", description: "Open a support ticket for the customer.", kind: "write", input_schema: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] } },
];

// ---- state ----
const now = () => new Date().toISOString();
interface Agent { agent_id: string; name: string; status: string; draft_version: number | null; published_version: number | null; updated_at: string; versions: Array<{ version: number; definition: any; published_at: string | null; note: string | null }> }
interface Run { id: string; version: number; trigger: string; status: string; cases_total: number; cases_passed: number; contained: number; task_success_pct: number | null; containment_pct: number | null; cost_per_conversation_usd: number | null; total_cost_usd: number | null; baseline_version: number | null; baseline_success_pct: number | null; regression: boolean; error: null; created_at: string; started_at: string | null; finished_at: string | null; polls: number; results: unknown[] }
let agents: Agent[] = [];
let cases: Record<string, any[]> = {};
let runs: Record<string, Run[]> = {};
let created: any = null;
let caseBodies: any[] = [];
let budgetPuts: any[] = [];
let budgets: any[] = [];
let n = 0;
const mkRun = (version: number, success: number, regression = false, baseline: number | null = null): Run => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, version, trigger: "change", status: "queued", cases_total: 6, cases_passed: Math.round(success * 6 / 100),
  contained: 4, task_success_pct: null, containment_pct: null, cost_per_conversation_usd: null, total_cost_usd: null, baseline_version: baseline,
  baseline_success_pct: baseline ? 100 : null, regression, error: null, created_at: now(), started_at: null, finished_at: null, polls: 0,
  results: [
    { case_id: "c1", name: "Answers a question (EN)", language: "en", passed: true, contained: true, checks: [{ check: "answered", ok: true, detail: "the AI answered" }], tools: [], outcome: "abandoned", flow_outcome: "hangup", handoff_reason: null, cost_usd: 0.0021, turns: 1, transcript: [{ role: "agent", text: "Hello" }, { role: "caller", text: "Hello, I have a question please" }] },
    { case_id: "c2", name: "Uses lookup_order (AR)", language: "ar", passed: !regression, contained: true, checks: [{ check: "uses lookup_order", ok: !regression, detail: regression ? "did not use lookup_order" : "used lookup_order" }], tools: [], outcome: "abandoned", flow_outcome: "hangup", handoff_reason: null, cost_usd: 0.0018, turns: 1, transcript: [{ role: "caller", text: "من فضلك lookup_order 1001" }] },
  ],
});
const finish = (r: Run, success: number) => Object.assign(r, { status: "done", task_success_pct: success, containment_pct: 66.67, cost_per_conversation_usd: 0.002, total_cost_usd: 0.012, started_at: now(), finished_at: now() });

function reset() {
  const t = new Date(Date.now() - 86_400_000).toISOString();
  const def = { name: "Order help", profile: "appliance", instructions: "Help with orders.", languages: ["en", "ar"], default_language: "en", handoff: { queue: "support" }, tools: [{ name: "lookup_order", description: "Look up an order", parameters: { type: "object" } }] };
  agents = [{ agent_id: "order-help", name: "Order help", status: "published", draft_version: 2, published_version: 1, updated_at: t,
    versions: [{ version: 1, definition: def, published_at: t, note: null }, { version: 2, definition: { ...def, instructions: "Shorter." }, published_at: null, note: null }] }];
  cases = { "order-help": [{ id: "c1", name: "Answers a question (EN)", language: "en", turns: ["Hello, I have a question please"], expect: { contained: true }, caller_verified: false, enabled: true },
    { id: "c2", name: "Uses lookup_order (AR)", language: "ar", turns: ["من فضلك lookup_order 1001"], expect: { tools: ["lookup_order"] }, caller_verified: true, enabled: true }] };
  const base = finish(mkRun(1, 100), 100);
  base.trigger = "baseline";
  runs = { "order-help": [finish(mkRun(2, 66.67, true, 1), 66.67), base] };
  created = null; caseBodies = []; budgetPuts = [];
  budgets = [{ scope: "company", scope_id: "", daily_usd: 25, action: "stop", warn_pct: 80, spent_usd: 4.2, state: "ok", stopped: false }];
}

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const full = req.url ?? "/";
    const path = decodeURIComponent(full.split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    const problem = (status: number, code: string, title: string, detail: string, errors: unknown[] = []) => json(status, { type: `https://zenconnect.dev/errors/${code}`, title, status, code, detail, errors });
    if (path.startsWith("/api/")) {
      const reg = `/api/v1/tenants/${TID}/ai-agents`;
      const gw = `/api/v1/svc/ai-gateway/tenants/${TID}/ai`;
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === "/api/v1/services") return json(200, { items: ["ai-gateway", "integrations", "voice-agent", "acd"].map((name) => ({ name, available: true })) });
      if (path === `/api/v1/svc/acd/tenants/${TID}/queues`) return json(200, { items: QUEUES });
      if (path === `/api/v1/svc/integrations/tenants/${TID}/tools`) return json(200, { items: ACTIONS, next_cursor: null });
      if (path === `${reg}/live`) return json(200, { live: 0, source: "voice-agent", agents: [] });
      if (path === `${gw}/usage`) {
        const stopped = budgets.find((b) => b.stopped);
        return json(200, { month: "2026-12", cost_usd: 182.4, input_tokens: 9_100_000, output_tokens: 1_200_000, requests: 48_210, monthly_budget_usd: 500, durable: true,
          today: { day: "2026-12-16", cost_usd: stopped ? 25 : 4.2, by_agent: { "order-help": 3.1, "": 1.1 }, by_feature: { voice_agent: 3.1, copilot: 1.1 }, resets_at: "2026-12-17T00:00:00Z" }, budgets });
      }
      if (path === `${gw}/usage/report`) {
        const g = new URL(full, "http://x").searchParams.get("group");
        const line = (o: object, cost: number, reqs: number) => ({ ...o, requests: reqs, unpriced_requests: 0, input_tokens: reqs * 180, output_tokens: reqs * 25, cost_usd: cost });
        const items = g === "model" ? [line({ provider: "claude", model: "claude-haiku-5-5" }, 120.5, 40_000), line({ provider: "mock-local", model: "mock" }, 0, 8210)]
          : g === "feature" ? [line({ feature: "voice_agent" }, 150, 30_000), line({ feature: "copilot" }, 32.4, 18_210)]
          : g === "day" ? [line({ day: "2026-12-15" }, 90, 24_000), line({ day: "2026-12-16" }, 92.4, 24_210)]
          : [line({ agent_id: "order-help" }, 150, 30_000), line({ agent_id: "" }, 32.4, 18_210)];
        return json(200, { from: "2026-12-01", to: "2026-12-16", group: g, items, total: line({}, items.reduce((a, b) => a + b.cost_usd, 0), items.reduce((a, b) => a + b.requests, 0)) });
      }
      if (path === `${gw}/budgets` && req.method === "GET") return json(200, { budgets, can_edit: true, durable: true, resets_at: "2026-12-17T00:00:00Z", features: [{ id: "voice_agent", label: "AI voice agents on calls" }, { id: "copilot", label: "Agent assist (live copilot)" }] });
      if (path === `${gw}/budgets` && req.method === "PUT") {
        const b = await body(req);
        budgetPuts.push(b);
        budgets = b.budgets.map((x: any) => ({ ...x, spent_usd: 0, state: "ok", stopped: false }));
        return json(200, { budgets, can_edit: true, durable: true, resets_at: "2026-12-17T00:00:00Z", features: [] });
      }
      if (path === reg && req.method === "GET") {
        return json(200, { items: agents.map((a) => ({ agent_id: a.agent_id, name: a.name, status: a.status, draft_version: a.draft_version, published_version: a.published_version, updated_at: a.updated_at, languages: ["en", "ar"], profile: "appliance", handoff_queue: "support", tools: 1 })) });
      }
      if (path === reg && req.method === "POST") {
        created = await body(req);
        agents.push({ agent_id: created.agent_id, name: created.definition.name, status: "draft", draft_version: 1, published_version: null, updated_at: now(), versions: [{ version: 1, definition: created.definition, published_at: null, note: created.note }] });
        return json(201, { agent_id: created.agent_id, status: "draft", draft_version: 1, published_version: null });
      }
      const m = path.slice(reg.length + 1).split("/");
      const a = agents.find((x) => x.agent_id === m[0]);
      if (path.startsWith(reg + "/") && !a) return problem(404, "not_found", "Not found", "No such AI agent");
      if (a) {
        const aid = a.agent_id;
        const doc = (v: number | null) => { const x = a.versions.find((y) => y.version === v); return x ? { version: x.version, definition: x.definition, note: x.note, published_at: x.published_at } : null; };
        if (m.length === 1) return json(200, { agent_id: aid, name: a.name, status: a.status, draft_version: a.draft_version, published_version: a.published_version, updated_at: a.updated_at, languages: ["en"], profile: "appliance", handoff_queue: "support", tools: 1, draft: doc(a.draft_version), published: doc(a.published_version) });
        if (m[1] === "versions") return json(200, { items: [...a.versions].reverse().map((v) => ({ version: v.version, note: v.note, created_at: now(), updated_at: now(), published_at: v.published_at, is_draft: v.version === a.draft_version, is_published: v.version === a.published_version })) });
        if (m[1] === "eval-cases" && m[2] === "starter") {
          cases[aid] = [{ id: "s1", name: "Answers a question (EN)", language: "en", turns: ["Hello, I have a question please"], expect: { contained: true }, caller_verified: false, enabled: true },
            { id: "s2", name: "Answers a question (AR)", language: "ar", turns: ["مرحباً، عندي سؤال من فضلك"], expect: { contained: true }, caller_verified: false, enabled: true }];
          (runs[aid] ??= []).unshift(mkRun(1, 100));
          return json(201, { items: cases[aid], suite_hash: "1".repeat(32) });
        }
        if (m[1] === "eval-cases" && req.method === "GET") return json(200, { items: cases[aid] ?? [], suite_hash: "1".repeat(32), max: 50 });
        if (m[1] === "eval-cases" && req.method === "POST") {
          const b = await body(req);
          caseBodies.push(b);
          if (!b.name || !b.turns?.length) return problem(422, "validation_failed", "Some fields need attention", "Check the highlighted fields", [{ field: "turns", message: "Required" }]);
          const c = { id: `c${++n}`, ...b };
          (cases[aid] ??= []).push(c);
          return json(201, c);
        }
        if (m[1] === "eval-runs" && m.length === 2 && req.method === "GET") {
          // A queued run finishes after two polls, so the screen shows it running first.
          for (const r of runs[aid] ?? []) if (r.status !== "done" && ++r.polls >= 2) finish(r, r.regression ? 66.67 : 100);
          return json(200, { items: runs[aid] ?? [], suite_hash: "1".repeat(32), cases: (cases[aid] ?? []).filter((c) => c.enabled).length, draft_version: a.draft_version, published_version: a.published_version, available: true, regression_points: 5 });
        }
        if (m[1] === "eval-runs" && m[2]) return json(200, (runs[aid] ?? []).find((r) => r.id === m[2]) ?? {});
        if (m[1] === "publish") {
          const v = a.draft_version!;
          const r = (runs[aid] ?? []).find((x) => x.version === v && x.trigger !== "baseline");
          if (r?.regression) return problem(422, "eval_regression", "Task success went down", `Version ${v} solved 66.67% of the evaluation cases; the live version 1 solves 100%. A drop of more than 5 points cannot be published.`);
          if (!r || r.status !== "done") return problem(409, "eval_required", "Run the evaluation first", "An evaluation has started; publish when it finishes.");
          if (!a.versions.find((x) => x.version === v)!.definition.handoff?.queue) return problem(422, "handover_queue_required", "Choose a handover queue", "Needed", [{ field: "handoff.queue", message: "Required to publish" }]);
          a.status = "published"; a.published_version = v; a.draft_version = null;
          return json(200, { agent_id: aid, status: "published", published_version: v, synced: true, evaluation: { run_id: r.id, task_success_pct: 100 } });
        }
      }
      return problem(404, "not_found", "Not found", "No such route");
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
const pick = async (page: Page, trigger: string, option: string) => {
  await page.locator(trigger).click();
  await page.getByRole("option", { name: option }).click();
};
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Pre-existing shared shell finding (main scroller), fixed in the owner's shared-component branch.
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}
const next = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Next" });

reset();
const { url, close } = await serve();
const browser = await chromium.launch();
try {
  // ---- builder ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/ai-agents");
    await page.getByRole("button", { name: "New AI agent" }).click();
    const dlg = page.getByRole("dialog");
    check((await dlg.getByRole("list", { name: "Steps" }).getByRole("listitem").count()) === 5, "five steps are listed");
    check((await dlg.innerText()).includes("Step 1 of 5: Role and languages"), "starts at role and languages");
    check(await next(page).isDisabled(), "Next waits for a name and a role");
    await page.locator("#na-name").fill("Noor");
    await page.locator("#na-role").fill("Answer questions about orders. Hand over billing disputes.");
    check(!(await next(page).isDisabled()), "Next is on once step 1 is complete");
    await page.locator("#na-greet-ar").fill("مرحباً، معك نور");
    await next(page).click();
    check((await dlg.innerText()).includes("Step 2 of 5: Knowledge"), "step 2 is knowledge");
    await page.locator("#na-facts").fill("Deliveries Sunday to Thursday.\nReturns within 14 days.");
    await next(page).click();
    await dlg.getByText("create ticket").waitFor();
    check((await dlg.innerText()).includes("Changes data"), "actions say which ones change data");
    await page.locator("#na-tool-create_ticket").click();
    await next(page).click();
    check((await dlg.innerText()).includes("Without one it stays a draft"), "step 4 says a queue is needed to take calls");
    await pick(page, "#na-queue", "Support (8001)");
    await page.locator("#na-topics").fill("refund dispute\nنزاع استرداد");
    let v = await axe(page);
    check(v.length === 0, "axe: builder step 4 (light 1440)", v);
    await next(page).click();
    check((await dlg.innerText()).includes("Step 5 of 5: Test") && (await dlg.innerText()).includes("support"), "step 5 reviews the agent");
    await dlg.getByRole("button", { name: "Create and evaluate" }).click();
    await dlg.getByText("Draft created").waitFor();
    const d = created?.definition;
    check(created?.agent_id === "noor" && /^Built with the agent builder in \d+m \d\ds$/.test(created?.note ?? ""), "creates noor with the build time in the note", created?.note);
    check(JSON.stringify(d?.languages) === JSON.stringify(["en", "ar"]) && d?.default_language === "ar" && d?.greeting?.ar === "مرحباً، معك نور" && d?.greeting?.en?.includes("Noor"),
      "Arabic and English, starts in Arabic, both greetings", { l: d?.languages, g: d?.greeting });
    check(d?.instructions.includes("Hand over billing disputes") && d?.instructions.includes("Returns within 14 days"), "role and facts go into the instructions", d?.instructions);
    check(JSON.stringify(d?.tools?.map((t: any) => [t.name, t.executor.type])) === JSON.stringify([["search_knowledge", "knowledge"], ["create_ticket", "integration"]]), "knowledge search and the chosen action", d?.tools);
    check(d?.handoff?.queue === "support" && JSON.stringify(d?.handoff?.topics) === JSON.stringify(["refund dispute", "نزاع استرداد"]) && d?.handoff?.on_caller_request === true, "hand-over queue, topics and caller request", d?.handoff);
    check((cases["noor"] ?? []).length === 2, "starter evaluation cases were added");
    const pubBtn = dlg.getByRole("button", { name: "Publish", exact: true });
    check(await pubBtn.isDisabled(), "Publish waits for the evaluation");
    await dlg.getByText("2 of 6").or(dlg.getByText("6 of 6")).first().waitFor({ timeout: 8000 });
    await page.waitForFunction(() => ![...document.querySelectorAll("[role=dialog] button")].find((b) => b.textContent?.trim() === "Publish")?.hasAttribute("disabled"), null, { timeout: 8000 }).catch(() => {});
    v = await axe(page);
    check(v.length === 0, "axe: builder test step with a finished evaluation", v);
    await pubBtn.click();
    await dlg.getByText("It takes calls now").waitFor({ timeout: 5000 }).catch(() => {});
    check(agents.find((a) => a.agent_id === "noor")?.status === "published", "published from the builder after the evaluation");
    await page.keyboard.press("Escape");

    // Without a queue: cannot publish, and the builder says why.
    await page.getByRole("button", { name: "New AI agent" }).click();
    await page.locator("#na-name").fill("Sami");
    await page.locator("#na-role").fill("Billing.");
    for (let i = 0; i < 4; i++) await next(page).click();
    await dlg.getByRole("button", { name: "Create and evaluate" }).click();
    await dlg.getByText("Draft created").waitFor();
    check(await dlg.getByRole("button", { name: "Publish", exact: true }).isDisabled() && (await dlg.innerText()).includes("Choose a hand-over queue in step 4 first"), "no queue: Publish is off and says why");
    await page.keyboard.press("Escape");

    // ---- evaluation section of an agent ----
    await page.getByRole("button", { name: "Open Order help" }).click();
    await dlg.getByText("Blocked: task success went down").waitFor();
    check((await dlg.innerText()).includes("Worse than the live version") && (await dlg.innerText()).includes("live version 1: 100%"), "regression shown against the live version");
    await dlg.getByRole("button", { name: "Publish draft" }).click();
    await dlg.getByRole("alert").first().waitFor();
    check((await dlg.getByRole("alert").first().innerText()).includes("Task success went down"), "publish refused with the server's reason", await dlg.getByRole("alert").first().innerText());
    await dlg.getByRole("button", { name: "Show each case" }).click();
    await dlg.getByText("uses lookup_order: did not use lookup_order").waitFor();
    check(true, "failed check shown for the case");
    await dlg.getByRole("button", { name: "Add a case" }).click();
    await page.locator("#ec-name").fill("Refund goes to a person (AR)");
    await pick(page, "#ec-lang", "Arabic");
    await page.locator("#ec-turns").fill("أريد استرداد المبلغ");
    await pick(page, "#ec-contained", "No, hand over to a person");
    await page.locator("#ec-notsays").fill("refund approved");
    v = await axe(page);
    check(v.length === 0, "axe: agent dialog with the evaluation and the case form", v);
    await dlg.getByRole("button", { name: "Save case" }).click();
    await page.waitForTimeout(300);
    check(JSON.stringify(caseBodies.at(-1)) === JSON.stringify({ name: "Refund goes to a person (AR)", language: "ar", turns: ["أريد استرداد المبلغ"], caller_verified: false, enabled: true, expect: { contained: false, not_says: ["refund approved"] } }), "the new case is saved as written", caseBodies.at(-1));
    await page.keyboard.press("Escape");
    check(errors.length === 0, "no page errors (builder, evaluation)", errors);
    await ctx.close();
  }

  // ---- usage and budgets ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/ai?tab=usage");
    await page.getByText("Spent today").waitFor();
    const text = await page.locator("main").innerText();
    check(text.includes("$4.20") && text.includes("$182.40") && text.includes("48,210"), "today, this month and requests", text.slice(0, 400));
    check(text.includes("Order help") && text.includes("$150.00") && text.includes("No AI agent"), "cost by AI agent", text);
    await page.getByRole("radiogroup", { name: "Cost by" }).getByRole("radio", { name: "Model", exact: true }).click();
    await page.getByText("claude / claude-haiku-5-5").waitFor();
    check(true, "cost by model");
    const href = await page.getByRole("link", { name: "CSV for invoice checks" }).getAttribute("href");
    check(!!href?.startsWith(`/api/v1/svc/ai-gateway/tenants/${TID}/ai/usage/report?group=detail&`) && !!href?.endsWith("format=csv"), "CSV link for invoice checks", href);
    await page.getByRole("button", { name: "Add a budget" }).click();
    await pick(page, "#bd-1-scope", "One AI agent");
    await pick(page, "#bd-1-id", "Order help");
    await page.getByRole("list", { name: "Daily budgets" }).getByRole("listitem").nth(1).locator("input[type=number]").first().fill("5");
    await page.getByRole("button", { name: "Save budgets" }).click();
    await page.waitForTimeout(300);
    check(JSON.stringify(budgetPuts.at(-1)?.budgets) === JSON.stringify([{ scope: "company", scope_id: "", daily_usd: 25, action: "stop", warn_pct: 80 }, { scope: "agent", scope_id: "order-help", daily_usd: 5, action: "stop", warn_pct: 80 }]), "budgets saved", budgetPuts.at(-1));
    const v = await axe(page);
    check(v.length === 0, "axe: usage and budgets (light 1440)", v);
    budgets = [{ scope: "company", scope_id: "", daily_usd: 25, action: "stop", warn_pct: 80, spent_usd: 25, state: "reached", stopped: true }];
    await page.reload();
    await page.getByText("daily AI budget is used up").waitFor();
    check((await page.locator("main").innerText()).includes("Calls and chats go to people"), "budget used up banner");
    check(errors.length === 0, "no page errors (usage)", errors);
    await ctx.close();
  }

  // ---- axe: builder, agent dialog and usage tab, light and dark, three widths ----
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      reset();
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/ai-agents");
      await page.getByRole("button", { name: "New AI agent" }).click();
      await page.locator("#na-name").waitFor();
      await page.waitForTimeout(200);
      let v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px builder step 1`, v);
      let overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px builder: no sideways scroll`, overflow);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open Order help" }).click();
      await page.getByRole("dialog").getByText("Blocked: task success went down").waitFor();
      await page.waitForTimeout(200);
      v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px agent dialog with evaluation`, v);
      await ctx.close();
      const ctx2 = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx2.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const p2 = await ctx2.newPage();
      await p2.goto(url + "/ai?tab=usage");
      await p2.getByText("Spent today").waitFor();
      await p2.waitForTimeout(300);
      v = await axe(p2);
      check(v.length === 0, `axe ${theme} ${width}px usage and budgets`, v);
      overflow = await p2.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px usage: no sideways scroll`, overflow);
      await ctx2.close();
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
