/**
 * Call intelligence, the calls view and the call record. Serves dist/web with a stand-in for the console's own
 * API (routes/call-intelligence.ts, same shapes as its tests) and checks:
 *   - /intelligence opens on Calls: six tiles from the period's totals, how many conversations the AI scored,
 *     topics as chips, the list with from and to, time and length, topic and summary, tone, score, analysis and outcome;
 *   - tiles, chips, selects and the search box narrow the list through the API and the page address, the
 *     count and the tiles follow (marked "Filtered results"), Clear filters resets, Show more calls pages with the cursor, Trends keeps its own view;
 *   - a row opens the call's record: header facts, AI summary with follow-ups and the AI agent's part, the
 *     transcript of both parts (Arabic right to left with its translation, switch to hide it, search),
 *     quality scores for the person's and the AI agent's part with evidence that moves the player, the
 *     customer with their other calls, what happened step by step;
 *   - the player replays a call with no stored audio from its transcript (clock moves, the line is
 *     highlighted), Download saves the transcript, the arrows step through the list, Back keeps the filters;
 *   - a call outside the reviewer's reach and a person without the role get a plain explanation;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px for the list and the record, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/call-intelligence-calls.e2e.ts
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
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "ci@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

// ----------------------------------------------------------------------------------------------- data
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SALES = uid(900);
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
interface Row { [k: string]: unknown; call_id: string; handled_by: string; topic: string | null; mood: string | null }
const row = (n: number, o: Partial<Row> & { name: string | null; number: string; minAgo: number }): Row => ({
  id: String(1000 - n), call_id: uid(n), started_at: at(o.minAgo), answered_at: at(o.minAgo), ended_at: at(o.minAgo - 3), direction: "inbound",
  outcome: "answered", handled_by: "person", duration_seconds: 210, talk_seconds: 166, wait_seconds: 7,
  customer: { id: o.name ? uid(500 + n) : null, name: o.name, number: o.number }, from: { number: o.number, name: o.name }, to: { number: "+97145550100", name: null },
  agent: { extension: "2009", name: "Layla Haddad" }, ai_agent: null, queue: { id: SALES, name: "Arabic priority line" }, language: "en",
  topic: "Delivery delay", summary: "Order arrived late. Agent confirmed the new delivery date and refunded the delivery fee.", disposition: "resolved",
  sentiment: 0.31, mood: "positive", score: { evaluation_id: uid(700 + n), pct: 90.6, passed: true, needs_review: false, auto_fail: false }, csat: null,
  recorded: true, has_transcript: true, ...o,
});
const HANDOFF = row(1, { name: "Fatima Mansour", number: "+971555555306", minAgo: 12, handled_by: "ai_then_person", language: "ar", csat: 4,
  ai_agent: { id: "noor", name: "Noor", outcome: "handoff" } });
const AI_ONLY = row(2, { name: "Majid Al Falasi", number: "+971565557049", minAgo: 20, direction: "outbound", outcome: "resolved_by_ai", handled_by: "ai", agent: null, queue: null,
  ai_agent: { id: "rayan", name: "Rayan", outcome: "contained" }, topic: "Payment reminder", summary: "Rayan (AI agent) resolved the call without a person.",
  score: { evaluation_id: uid(702), pct: 100, passed: true, needs_review: false, auto_fail: false }, recorded: false, wait_seconds: null, talk_seconds: 58, duration_seconds: 67 });
const BELOW = row(3, { name: "Jose Murphy", number: "+971555557307", minAgo: 31, topic: "Refund status", mood: "negative", sentiment: -0.44,
  agent: { extension: "2011", name: "Pooja Verma" }, score: { evaluation_id: uid(703), pct: 55, passed: false, needs_review: true, auto_fail: false } });
const ABANDONED = row(4, { name: null, number: "+971585552484", minAgo: 44, outcome: "abandoned", handled_by: "none", agent: null, topic: null, summary: null, mood: null,
  sentiment: null, score: null, recorded: false, has_transcript: false, talk_seconds: 0, wait_seconds: 166, language: null, disposition: null, queue: { id: SALES, name: "Customer support" } });
const OLDER = row(5, { name: "Leah Santos", number: "+971565550956", minAgo: 300, topic: "Return request" });
const ALL = [HANDOFF, AI_ONLY, BELOW, ABANDONED, OLDER];

const SUMMARY = {
  total: 9323, answered: 5479, resolved_by_ai: 3047, not_answered: 562, conversations: 8888, with_transcript: 8888, with_summary: 8888, recorded: 5479,
  with_mood: 8888, positive: 4533, negative: 640, scored: 8888, avg_score_pct: 89.8, below_pass: 1342, needs_review: 275, avg_talk_seconds: 201,
  topics: [{ topic: "Delivery delay", calls: 994 }, { topic: "Refund status", calls: 694 }, { topic: "Payment reminder", calls: 493 }],
};
const FILTERS = {
  queues: [{ id: SALES, name: "Arabic priority line" }], agents: [{ extension: "2009", name: "Layla Haddad" }, { extension: "2011", name: "Pooja Verma" }],
  ai_agents: [{ id: "noor", name: "Noor" }, { id: "rayan", name: "Rayan" }],
};

const seg = (seq: number, speaker: string, text: string, startS: number, off: number, translation: string | null = null, lang = "ar") =>
  ({ seq, speaker, text, lang, translation, start_ms: startS * 1000, end_ms: startS * 1000 + 3000, at_ms: off + startS * 1000 });
const RECORD = {
  call: { ...HANDOFF, summary: HANDOFF.summary },
  customer: {
    id: uid(501), name: "Fatima Mansour", number: "+971555555306", language: "ar", since: "2026-05-20T08:11:34.000Z",
    identities: [{ kind: "phone", value: "+971555555306" }, { kind: "email", value: "fatima.mansour@example.com" }], calls: 39, calls_90d: 22,
    first_call_at: "2026-06-23T14:56:56.000Z", csat: { average: 3.5, answers: 4 }, other_calls: [BELOW, AI_ONLY],
  },
  ai_session: { agent_id: "noor", agent_name: "Noor", intent: "Where is my order", outcome: "handoff", handoff_reason: "low_confidence", handoff_queue: "arabic", turns: 2, tools_called: 3, interruptions: 0, languages: ["ar"], seconds: 36 },
  steps: [
    { kind: "start", at: HANDOFF.started_at, seconds: null, tone: "neutral", title: "Call arrived", detail: "Fatima Mansour called +97145550100" },
    { kind: "ai", at: HANDOFF.started_at, seconds: 36, tone: "ai", title: "AI agent Noor answered", detail: "Reason: Where is my order · Handed to a person: the AI agent was not sure of the answer" },
    { kind: "queue", at: new Date(Date.parse(HANDOFF.started_at as string) + 37_000).toISOString(), seconds: 7, tone: "info", title: "Waited in Arabic priority line", detail: "Answered within the 20 second goal" },
    { kind: "talk", at: new Date(Date.parse(HANDOFF.started_at as string) + 44_000).toISOString(), seconds: 166, tone: "success", title: "Layla Haddad answered", detail: "From Arabic priority line" },
    { kind: "end", at: new Date(Date.parse(HANDOFF.started_at as string) + 210_000).toISOString(), seconds: null, tone: "neutral", title: "Call ended", detail: null },
  ],
  parts: [
    { kind: "ai", conversation: "ai:s1", who: "Noor", started_at: HANDOFF.started_at, ended_at: new Date(Date.parse(HANDOFF.started_at as string) + 37_000).toISOString(), offset_ms: 1000, source: "live",
      post_call_status: "done", sentiment: -0.1, summary: { summary: "Noor (AI agent) took the call about where is my order and handed it to a person.", disposition: "transferred", note: "Looked up order NW-436930 in the order system" },
      segments: [seg(1, "ai", "مرحباً، معك Noor، المساعد الذكي من نورثويند.", 1, 1000, "Hello, this is Noor, Northwind's AI assistant."), seg(2, "customer", "وين طلبي؟", 6, 1000, "Where is my order?"),
        seg(3, "ai", "أحولك لزميل يقدر يتحقق من هذا.", 19, 1000, "I'm connecting you to a colleague who can check this.")] },
    { kind: "person", conversation: HANDOFF.call_id, who: "Layla Haddad", started_at: new Date(Date.parse(HANDOFF.started_at as string) + 44_000).toISOString(), ended_at: HANDOFF.ended_at, offset_ms: 44_000,
      source: "live", post_call_status: "done", sentiment: 0.31, summary: { summary: HANDOFF.summary, disposition: "resolved", note: null },
      segments: [seg(1, "agent", "أهلاً بك في خدمة عملاء نورثويند، معك Layla.", 0, 44_000, "Good day, you've reached Northwind customer care, Layla speaking."),
        seg(2, "customer", "طلبي NW-436930 كان مفروض يوصل قبل يومين.", 9, 44_000, "My order NW-436930 was supposed to arrive two days ago."),
        seg(3, "agent", "أعتذر عن هذا. للتأكيد: الطلب متأخر وتبغى تعرف متى يوصل؟", 21, 44_000, "I'm sorry about that. Let me confirm: the order is late and you want to know when it will arrive?"),
        seg(4, "agent", "محجوز للتوصيل بكرة الصبح، ورجعت لك رسوم التوصيل.", 99, 44_000, "It is booked for delivery tomorrow morning, and I have refunded the delivery fee."),
        seg(5, "customer", "شكراً.", 120, 44_000, "Thank you.")] },
  ],
  summary: { summary: HANDOFF.summary, disposition: "resolved", reason: null, fields: {}, method: "model", model: "demo-model", status: "confirmed", confirmed_by: null, confirmed_at: null, edited: null, generated_at: null },
  insights: { customer_talk_ms: 76_000, agent_talk_ms: 67_000, silence_ms: 23_000, overtalk_ms: 6000, longest_silence_ms: 14_000, longest_agent_monologue_ms: 53_000, agent_talk_ratio: 0.47,
    interruptions: 5, reason: "Delivery delay", topics: ["delivery delay"], action_items: [{ owner: "agent", text: "Send the tracking link by SMS and check the delivery tomorrow morning", due: "tomorrow" }],
    tracker_hits: [], method: "model", model: "demo-model", computed_at: HANDOFF.ended_at },
  quality: [
    { id: uid(701), part: "person", scorecard_name: "Northwind service standard", status: "reviewed", evaluator: "human", score_pct: 90.6, pass_pct: 80, passed: true, auto_fail: false, needs_review: false,
      evaluated_at: HANDOFF.ended_at, sections: [{ id: "need", name: "Understanding the need", score_pct: 84.1 }, { id: "resolution", name: "Resolution", score_pct: 55 }],
      answers: [
        { criterion_id: "need_ok", label: "Did the agent understand and confirm the customer's need", section: "Understanding the need", auto_fail: false, value: "yes", score: 0.84, source: "ai",
          reason: "Repeated the request back and got a yes before acting.", evidence: [{ seq: 3, at_ms: 21_000, quote: "أعتذر عن هذا. للتأكيد: الطلب متأخر وتبغى تعرف متى يوصل؟" }] },
        { criterion_id: "resolution_ok", label: "Did the agent resolve the issue or give a clear next step", section: "Resolution", auto_fail: false, value: "no", score: 0.55, source: "ai",
          reason: "The customer left without a clear next step or date.", evidence: [{ seq: 4, at_ms: 99_000, quote: "محجوز للتوصيل بكرة الصبح، ورجعت لك رسوم التوصيل." }] },
      ] },
    { id: uid(711), part: "ai", scorecard_name: "AI agent conversation", status: "auto", evaluator: "ai", score_pct: 75, pass_pct: 80, passed: false, auto_fail: false, needs_review: false,
      evaluated_at: HANDOFF.ended_at, sections: [{ id: "opening", name: "Opening", score_pct: 100 }],
      answers: [{ criterion_id: "ai_disclosed", label: "Told the customer it is an AI", section: "Opening", auto_fail: true, value: "yes", score: 1, source: "rule",
        evidence: [{ seq: 1, at_ms: 1000, quote: "مرحباً، معك Noor، المساعد الذكي من نورثويند." }] }] },
  ],
  line: { trunk: null, codec: "PCMA", mos: 4.19, jitter_ms: 13.4, loss_pct: 0.4, hangup_cause: "NORMAL_CLEARING", call_class: null },
  recording: { available: true, cdr_id: "999", offset_ms: 44_000 },
};
const bare = (r: Row) => ({
  call: r, customer: null, ai_session: null,
  steps: [{ kind: "start", at: r.started_at, seconds: null, tone: "neutral", title: "Call arrived", detail: null }, { kind: "end", at: r.ended_at, seconds: null, tone: "danger", title: "Call ended", detail: "The caller hung up while waiting" }],
  parts: [], summary: null, insights: null, quality: [], line: { trunk: null, codec: "PCMA", mos: null, jitter_ms: null, loss_pct: null, hangup_cause: null, call_class: null },
  recording: { available: false, cdr_id: r.id, offset_ms: 0 },
});

// --------------------------------------------------------------------------------------------- server
const asked: string[] = [];
let forbidden = false;
function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const full = req.url ?? "/";
    const path = decodeURIComponent(full.split("?")[0]!);
    const q = new URLSearchParams(full.split("?")[1] ?? "");
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const ci = `/api/v1/tenants/${TID}/call-intelligence/`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: false }] });
      if (path === `/api/v1/tenants/${TID}/cdrs/999/recording`) {
        asked.push(full);
        return json(404, { title: "Recording not found", status: 404, detail: "The recording file is not on this system. It may still be writing, or it was removed." });
      }
      if (path.startsWith(ci)) {
        asked.push(full);
        if (forbidden) return json(403, { title: "Forbidden", status: 403 });
        const rest = path.slice(ci.length);
        const narrow = (rows: Row[]) => rows.filter((r) => (!q.get("handled") || r.handled_by === q.get("handled")) && (!q.get("topic") || r.topic === q.get("topic"))
          && (!q.get("mood") || r.mood === q.get("mood")) && (!q.get("q") || JSON.stringify(r).toLowerCase().includes(q.get("q")!.toLowerCase())));
        if (rest === "filters") return json(200, FILTERS);
        if (rest === "calls/summary") {
          const n = narrow(ALL).length;
          return json(200, ["handled", "topic", "mood", "q", "quality", "has"].some((k) => q.get(k)) ? { ...SUMMARY, total: n } : SUMMARY);
        }
        if (rest === "calls") {
          const rows = narrow(ALL);
          if (q.get("cursor") === "page2") return json(200, { items: rows.slice(4), next_cursor: null });
          return json(200, { items: rows.slice(0, 4), next_cursor: rows.length > 4 ? "page2" : null });
        }
        const id = rest.replace(/^calls\//, "");
        if (id === HANDOFF.call_id) return json(200, RECORD);
        const found = ALL.find((r) => r.call_id === id);
        return found ? json(200, bare(found)) : json(404, { title: "Call not found", status: 404 });
      }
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
const lastAsk = (part: string) => asked.filter((u) => u.includes(part)).at(-1) ?? "";
// Waits (up to 10 s) until a condition on the requests made so far holds; slow CI runners need more than a fixed pause.
const until = async (ok: () => boolean, ms = 10_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); };
// Waits (up to 10 s) until an element's text contains a string: the previous record stays on screen while the next loads.
const waitText = (page: Page, sel: string, want: string) =>
  page.waitForFunction(([s, w]) => (document.querySelector(s as string)?.textContent ?? "").includes(w as string), [sel, want], { timeout: 10_000 }).catch(() => undefined);
const secs = (clock: string) => { const m = /(\d+):(\d\d)/.exec(clock); return m ? Number(m[1]) * 60 + Number(m[2]) : -1; };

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
    await page.goto(url + "/intelligence");
    await page.getByTestId("ci-row").first().waitFor();

    // The list.
    const head = await text(page, "main");
    check(await page.getByRole("radio", { name: "Calls" }).getAttribute("aria-checked") === "true", "opens on the Calls view");
    check(head.includes("8,888 of 8,888 AI-scored"), "pill: share of conversations scored", head.slice(0, 200));
    check((await text(page, '[data-testid="tile-calls"]')).includes("9,323") && (await text(page, '[data-testid="tile-calls"]')).includes("5,479 answered by people"), "tile: calls", await text(page, '[data-testid="tile-calls"]'));
    check((await text(page, '[data-testid="tile-ai"]')).includes("3,047") && (await text(page, '[data-testid="tile-ai"]')).includes("33% of calls"), "tile: resolved by AI", await text(page, '[data-testid="tile-ai"]'));
    check((await text(page, '[data-testid="tile-score"]')).includes("89.8") && (await text(page, '[data-testid="tile-score"]')).includes("1,342 below pass · all calls"), "tile: quality score", await text(page, '[data-testid="tile-score"]'));
    check((await text(page, '[data-testid="tile-mood"]')).includes("640") && (await text(page, '[data-testid="tile-mood"]')).includes("8,888 calls with tone data"), "tile: negative tone", await text(page, '[data-testid="tile-mood"]'));
    check((await text(page, '[data-testid="tile-review"]')).includes("275"), "tile: to review");
    check((await text(page, '[data-testid="ci-count"]')).includes("9,323 calls · Last 7 days"), "count of the period", await text(page, '[data-testid="ci-count"]'));
    const first = await text(page, '[data-testid="ci-row"]');
    // Who handled the call is on the record (checked below), not in the list, since the list shows From → To.
    check(["Incoming call", "Fatima Mansour (+971555555306) → +97145550100", "inbound · #999", "3:30 · Arabic", "Delivery delay", "Order arrived late", "🙂", "Positive", "91 out of 100, passed", "Ready", "From transcript", "Answered", "Review"].every((s) => first.includes(s)), "row: from and to, length, language, topic, summary, tone, score, analysis, outcome", first);
    const rows = await page.getByTestId("ci-row").allInnerTexts();
    check(rows.length === 4 && rows[1]!.includes("Rayan (AI agent)") && rows[1]!.includes("Resolved by AI") && /^Incoming call, abandoned/.test(rows[3]!.trim()) && rows[3]!.includes("No recording") && rows[3]!.includes("Unrated") && rows[3]!.includes("Ineligible") && rows[3]!.includes("Abandoned"), "rows: AI-only and abandoned calls read as such", rows.map((r) => r.replace(/\s+/g, " ")));
    const sp = new URLSearchParams(lastAsk("call-intelligence/calls?").split("?")[1]);
    const days = (Date.now() - Date.parse(sp.get("from") ?? "")) / 86_400_000;
    check(Math.abs(days - 7) < 0.01 && sp.get("limit") === "50", "asks for the last 7 days, 50 at a time", [days, sp.get("limit")]);

    // Paging.
    await page.getByTestId("ci-more").click();
    await page.getByText("Leah Santos").waitFor();
    check(lastAsk("cursor=").includes("cursor=page2") && (await page.getByTestId("ci-row").count()) === 5, "Show more calls pages with the cursor");

    // Narrowing: tile, chip, select, search; all in the page address.
    await page.getByTestId("tile-ai").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length === 1);
    check(new URL(page.url()).searchParams.get("handled") === "ai" && lastAsk("calls?").includes("handled=ai"), "tile narrows the list to AI agents' calls", page.url());
    check(await page.getByTestId("tile-ai").getAttribute("aria-pressed") === "true", "the pressed tile says so");
    check((await text(page, '[data-testid="ci-count"]')).includes("1 call match"), "count follows the filters", await text(page, '[data-testid="ci-count"]'));
    const narrowedTile = await text(page, '[data-testid="tile-calls"]');
    check(/^Calls 1 /.test(narrowedTile) && (await text(page, "main")).includes("Filtered results · Last 7 days"), "tiles count the narrowed list, and the page says so", narrowedTile);
    await page.getByTestId("tile-ai").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length >= 4);
    check((await text(page, '[data-testid="tile-calls"]')).includes("9,323") && (await text(page, "main")).includes("All calls · Last 7 days"), "tiles return to the period's totals when the filter is off", await text(page, '[data-testid="tile-calls"]'));
    await page.getByTestId("ci-topics").getByRole("button", { name: /Refund status/ }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length === 1);
    check(new URL(page.url()).searchParams.get("topic") === "Refund status" && (await text(page, '[data-testid="ci-row"]')).includes("Jose Murphy"), "a reason chip narrows the list", page.url());
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length >= 4);
    check(!new URL(page.url()).search.includes("topic"), "Clear filters resets", page.url());
    await page.getByRole("combobox", { name: "Tone" }).click();
    await page.getByRole("option", { name: "🙁 Negative" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length === 1);
    check(lastAsk("calls?").includes("mood=negative"), "the mood select reaches the API");
    await page.getByRole("button", { name: "Clear filters" }).click();
    // The mood filter also left one row: wait for the full list before searching, or the next wait passes at once.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length >= 4);
    await page.getByRole("searchbox", { name: "Search calls" }).fill("majid");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "majid" && document.querySelectorAll('[data-testid="ci-row"]').length === 1, undefined, { timeout: 10_000 }).catch(() => undefined);
    check(lastAsk("calls?").includes("q=majid") && new URL(page.url()).searchParams.get("q") === "majid", "search waits for a pause, then asks", page.url());
    await page.getByRole("radio", { name: "30D" }).click();
    const from30 = () => (Date.now() - Date.parse(new URLSearchParams(lastAsk("calls?").split("?")[1]).get("from") ?? "")) / 86_400_000;
    await until(() => Math.abs(from30() - 30) < 0.01);
    const d30 = (Date.now() - Date.parse(new URLSearchParams(lastAsk("calls?").split("?")[1]).get("from") ?? "")) / 86_400_000;
    check(Math.abs(d30 - 30) < 0.01 && lastAsk("calls?").includes("q=majid"), "period 30D asks for 30 days and keeps the search", d30);
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByRole("radio", { name: "7D" }).click();
    // A period picked while the search box is still waiting is kept when the search lands.
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("period") && !new URL(location.href).searchParams.has("q"));
    await page.getByRole("searchbox", { name: "Search calls" }).fill("maj");
    await page.getByRole("radio", { name: "30D" }).click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "maj", undefined, { timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(100);
    const both = new URL(page.url()).searchParams;
    check(both.get("q") === "maj" && both.get("period") === "30", "a period picked while the search waits is kept", page.url());
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByRole("radio", { name: "7D" }).click();
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("period") && !new URL(location.href).searchParams.has("q"));

    // Trends is the other view, in the address.
    await page.getByRole("radio", { name: "Trends" }).click();
    await page.waitForURL(/view=trends/);
    await page.getByText("Why customers call, how their mood moves").waitFor();
    check(await page.getByRole("radio", { name: "Trends" }).getAttribute("aria-checked") === "true" && (await text(page, "main")).includes("Why customers call, how their mood moves"), "Trends view keeps its own screen");
    await page.getByRole("radio", { name: "Calls" }).click();
    await page.getByTestId("ci-row").first().waitFor();

    // Open a call from a narrowed list, so Back has something to keep.
    await page.getByRole("combobox", { name: "Handled by" }).click();
    await page.getByRole("option", { name: "AI agent, then a person" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length === 1);
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="ci-row"]').length >= 4);
    await page.getByTestId("tile-transcripts").click();
    await page.waitForURL(/has=transcript/);
    await page.getByTestId("ci-row").first().click();
    await page.getByTestId("ci-record").waitFor();
    await page.getByTestId("ci-title").waitFor();
    check(page.url().endsWith(`/intelligence/calls/${HANDOFF.call_id}`), "a row opens the call's record at its own address", page.url());

    // The record.
    const h = await text(page, '[data-testid="ci-head"]');
    check(["Fatima Mansour", "Answered", "Positive", "+971 555 555 306", "Incoming call", "Layla Haddad", "after AI agent Noor", "Delivery delay", "Arabic priority line", "3m 30s", "2m 46s talking", "7s", "4 out of 5"].every((s) => h.includes(s)), "record header: who, outcome, mood, handled by, reason, queue, length, wait, survey", h);
    const sum = await text(page, '[data-testid="ci-summary"]');
    check(sum.includes("Call summary") && sum.includes("Conversation tone") && sum.includes("🙂") && sum.includes("Order arrived late. Agent confirmed the new delivery date") && sum.includes("Confirmed by the agent") && sum.includes("Resolved") && sum.includes("Arabic") && sum.includes("+0.31"), "AI summary with result, mood and language", sum);
    check((await text(page, '[data-testid="ci-followups"]')).includes("Send the tracking link by SMS") && (await text(page, '[data-testid="ci-followups"]')).includes("Due tomorrow"), "follow-ups with owner and due date");
    const aiPart = await text(page, '[data-testid="ci-ai-part"]');
    check(/before the handover/i.test(aiPart) && aiPart.includes("handed it to a person") && aiPart.includes("Looked up order NW-436930") && aiPart.includes("3 lookups"), "the AI agent's part before the handover", aiPart);
    check((await text(page, '[data-testid="ci-talk"]')).includes("47%") && (await text(page, '[data-testid="ci-talk"]')).includes("53%"), "who talked");

    const lines = page.getByTestId("ci-line");
    check((await lines.count()) === 8, "transcript: both parts, eight lines", await lines.count());
    const tr = await text(page, '[data-testid="ci-transcript"]');
    check(tr.includes("AI agent Noor answered") && tr.includes("Handed to Layla Haddad") && tr.includes("0:44"), "transcript marks where the AI agent answered and where the person took over", tr.slice(0, 300));
    const ar = lines.nth(1).locator("p").first();
    check(await ar.getAttribute("dir") === "rtl" && await ar.getAttribute("lang") === "ar" && (await lines.nth(1).innerText()).includes("Where is my order?"), "Arabic is right to left with its translation under it");
    check((await lines.nth(0).innerText()).includes("Noor") && (await lines.nth(3).innerText()).includes("Layla Haddad") && (await lines.nth(1).innerText()).includes("Fatima Mansour"), "each line names who spoke");
    check((await lines.nth(5).innerText()).includes("Evidence · Understanding the need") && (await lines.nth(0).innerText()).includes("Evidence · Opening"), "lines the score quotes are marked as evidence");
    await page.getByRole("switch").first().click();
    check(!(await lines.nth(1).innerText()).includes("Where is my order?"), "Translation can be switched off");
    await page.getByRole("switch").first().click();
    await page.getByRole("searchbox", { name: "Search in the transcript" }).fill("delivery");
    check((await page.locator('[data-testid="ci-transcript"] mark').count()) === 2 && (await text(page, '[data-testid="ci-transcript"]')).includes("1 line"), "search in the transcript marks the words (twice in one line here) and counts the lines");
    await page.getByRole("searchbox", { name: "Search in the transcript" }).fill("");

    // Quality: two scores, evidence moves the player.
    const qual = await text(page, '[data-testid="ci-quality"]');
    check(qual.includes("Reviewed by a person") && qual.includes("Northwind service standard · pass mark 80") && (await text(page, '[data-testid="ci-score"]')) === "91" && qual.includes("Passed"), "quality: the person's score", qual);
    check(qual.includes("The customer left without a clear next step or date."), "a section with a No opens by itself and says why", qual);
    await page.getByTestId("ci-evidence").first().click();
    await page.waitForTimeout(200);
    check((await text(page, '[data-testid="ci-clock"]')).startsWith("2:23"), "evidence moves the player to the quoted line (0:44 + 1:39)", await text(page, '[data-testid="ci-clock"]'));
    await page.getByRole("radio", { name: "AI agent's part" }).click();
    const qai = await text(page, '[data-testid="ci-quality"]');
    check(qai.includes("AI agent conversation") && qai.includes("Below the pass mark") && (await text(page, '[data-testid="ci-score"]')) === "75" && qai.includes("Scored by AI"), "quality: the AI agent's own score", qai);

    // Customer and journey.
    const cust = await text(page, '[data-testid="ci-customer"]');
    check(["Fatima Mansour", "Speaks Arabic", "customer since May 2026", "fatima.mansour@example.com", "22", "39", "3.5"].every((s) => cust.includes(s)), "customer: who they are and their figures", cust);
    const others = await text(page, '[data-testid="ci-other-calls"]');
    check(others.includes("Refund status") && others.includes("Pooja Verma") && others.includes("Payment reminder") && others.includes("AI agent Rayan"), "customer: their other calls with reason and who handled them", others);
    const j = await text(page, '[data-testid="ci-journey"]');
    check(["Call arrived", "AI agent Noor answered", "Waited in Arabic priority line", "Layla Haddad answered", "Call ended", "Good", "13 ms", "PCMA"].every((s) => j.includes(s)), "what happened, step by step, and the line quality", j);

    // Player: no audio file, so the transcript is replayed.
    await page.getByRole("slider", { name: "Position in the call" }).press("Home");
    check((await text(page, '[data-testid="ci-clock"]')).startsWith("0:00 / 3:30"), "the timeline is a slider: Home goes to the start", await text(page, '[data-testid="ci-clock"]'));
    await page.getByRole("radio", { name: "2×" }).click();
    await page.getByTestId("ci-play").click();
    await page.waitForTimeout(2600);
    await page.getByTestId("ci-play").click();
    const t = secs(await text(page, '[data-testid="ci-clock"]'));
    check(t >= 4 && t <= 7, "play moves the clock at the chosen speed (about 5 s in 2.6 s at 2×)", t);
    check((await page.locator('[data-testid="ci-line"][data-active]').count()) === 1, "the line being spoken is highlighted");
    check(asked.some((u) => u.includes("/cdrs/999/recording")) && (await text(page, '[data-testid="ci-player-note"]')).includes("The recording file is not on this system"), "the recording is asked for on play, and its absence is explained", await text(page, '[data-testid="ci-player-note"]'));
    check((await text(page, '[data-testid="ci-player-mode"]')).includes("Transcript replay"), "without audio the transcript is replayed");
    await page.getByRole("slider", { name: "Position in the call" }).press("ArrowRight");
    check(secs(await text(page, '[data-testid="ci-clock"]')) === t + 5, "arrow keys move 5 seconds", await text(page, '[data-testid="ci-clock"]'));
    await lines.nth(6).getByRole("button", { name: /Play from/ }).click();
    check((await text(page, '[data-testid="ci-clock"]')).startsWith("2:23"), "a line's time moves the player to it");
    const dl = page.waitForEvent("download");
    await page.getByTestId("ci-download").click();
    const file = await dl;
    const txt = readFileSync((await file.path())!, "utf8");
    check(file.suggestedFilename().endsWith("Fatima-Mansour.txt") && txt.includes("[0:07] Fatima Mansour: وين طلبي؟") && txt.includes("(Where is my order?)") && txt.includes("Noor (AI agent)"), "Download saves the transcript as text", [file.suggestedFilename(), txt.slice(0, 200)]);

    // Stepping through the list, and back with the filters kept.
    check(await page.getByRole("button", { name: "Newer call" }).isDisabled(), "the newest call has no newer neighbour");
    await page.getByRole("button", { name: "Older call" }).click();
    await page.waitForURL(new RegExp(AI_ONLY.call_id));
    await waitText(page, '[data-testid="ci-title"]', "Majid Al Falasi");
    await waitText(page, '[data-testid="ci-conversation"]', "No transcript for this call");
    check((await text(page, '[data-testid="ci-title"]')).includes("Majid Al Falasi"), "the arrows step to the next call of the list");
    check((await text(page, '[data-testid="ci-conversation"]')).includes("No transcript for this call"), "a call without a transcript says so");
    await page.getByRole("link", { name: "All calls" }).click();
    await page.getByTestId("ci-row").first().waitFor();
    check(new URL(page.url()).searchParams.get("has") === "transcript" && await page.getByTestId("tile-transcripts").getAttribute("aria-pressed") === "true", "Back returns to the list with its filters", page.url());

    // A call that is not there, and a person without the role.
    await page.goto(url + `/intelligence/calls/${uid(4242)}`);
    await page.getByText("This call is not here").waitFor();
    check((await text(page, '[data-testid="ci-record"]')).includes("outside the queues you supervise"), "a call out of reach is explained");
    forbidden = true;
    await page.goto(url + "/intelligence");
    await page.getByText("Call intelligence is for supervisors and quality reviewers").waitFor();
    check(true, "a person without the role is told who can read calls");
    forbidden = false;
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      for (const [what, path, ready] of [["list", "/intelligence", "ci-row"], ["record", `/intelligence/calls/${HANDOFF.call_id}`, "ci-line"]] as const) {
        await page.goto(url + path);
        await page.getByTestId(ready).first().waitFor();
        await page.waitForTimeout(300);
        if (process.env.SHOT && theme === "light" && width === 1440) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, `-${what}.png`), fullPage: true });
        const v = await axe(page);
        check(v.length === 0, `axe ${what} ${theme} ${width}px: no violations`, v);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(overflow <= 0, `${what} ${theme} ${width}px: no sideways scroll`, overflow);
      }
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
