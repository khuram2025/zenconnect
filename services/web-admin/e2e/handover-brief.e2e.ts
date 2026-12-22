/**
 * AI handover brief on the agent desktop (build plan P2-06). Serves dist/web with a stubbed session,
 * a stubbed live stream and call detail, and checks:
 *   - a call an AI agent handed over rings with the brief: who handed over and why, the one-line brief,
 *     "Verified ... No need to ask again", mood, intent, the summary and what the AI did with each outcome;
 *   - waiting time on the ringing call counts from the handover (the ACD's enqueue), not the call start;
 *   - once answered the brief stays above the transcript and the Customer card says "Waited after the AI";
 *   - a brief that arrives after the call is already ringing (the stream's slim event, which carries only
 *     the call id) is fetched from the call detail and shown without a reload; the stream never carries it;
 *   - axe (WCAG 2.1 A/AA) with the brief showing, light and dark, 320/768/1440 px.
 *
 *   npm run build && npx tsx e2e/handover-brief.e2e.ts
 */
import { createServer, type ServerResponse } from "node:http";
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
const Q = "0193a1f2-0000-7000-8000-0000000000a3";
const C1 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b01";
const C2 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b02";
const EXT = "2001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const session = {
  user: { id: "00000000-0000-4000-8000-000000000002", tenant_id: TID, email: "hana@northwind.demo", display_name: "Hana Yousef", roles: ["agent"], sip_subscriber_id: null, extension: EXT },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};

const T0 = Date.now() - 95_000; // the call started 95 s ago
const HANDOVER = T0 + 80_000; // the AI handed over 15 s ago, and the ACD enqueued it then
let scenario: "ringing" | "late" | "plain" = "ringing";
let briefReady = true;

const call = (id: string, extra: Record<string, unknown> = {}) => ({
  call_uuid: id, caller_id_number: "+971501234567", caller_name: "Fatima Al Mansoori", queue: "Billing", queue_id: Q, contact_id: "k-" + id.slice(-2),
  language: "en", direction: "inbound", state: "ringing", agent_extension: EXT, started_at: T0, queued_at: HANDOVER + 300, answered_at: null, ended_at: null,
  sentiment: null, topic: "billing_duplicate_charge", ...extra,
});
const brief = {
  at: HANDOVER, agent: { id: "front-desk", name: "Front desk AI" },
  brief: "English-speaking caller, verified, about a duplicate charge.",
  summary: "Charged twice for the November invoice (two payments of $89.00). Second time this has happened. Wants the refund today.",
  sentiment: "negative", intent: "billing_duplicate_charge", reason: "policy", language: "en",
  identity: { verified: true, otp_verified: true, method: "one-time code" },
  actions: [
    { tool: "verify_identity", label: "Verified the caller", outcome: "done" },
    { tool: "lookup_invoice", label: "Looked up the November invoice", outcome: "done" },
    { tool: "issue_refund", label: "Refund $89.00", outcome: "not approved" },
  ],
  queue: "billing",
};
const snapshot = () => ({
  simulated: false, server_time: Date.now(), alerts: [],
  calls: scenario === "ringing" ? [call(C1, { ai_handoff_at: HANDOVER })]
    : [call(C2, { ai_handoff_at: null, ...(scenario === "plain" ? { topic: "customer_service", queue: "Billing_Help" } : { topic: null }) })],
  agents: [{ extension: EXT, name: "Hana Yousef", state: "ringing", since: Date.now() - 2000, call_uuid: scenario === "ringing" ? C1 : C2, handled: 3, talk_seconds: 600, simulated_human: false }],
  queues: [{ id: Q, name: scenario === "plain" ? "Billing_Help" : "Billing", waiting: scenario === "plain" ? 1 : 0, longest_wait_since: null, offered: 10, answered: 9, abandoned: 1, answered_in_sla: 8, sla_seconds: 20, handle_seconds: 2000, external: true }],
});
const streams = new Set<ServerResponse>();
const streamed: string[] = [];
const push = (type: string, data: unknown, source = "service/acd") => {
  const env = { specversion: "1.0", id: crypto.randomUUID(), source, type, time: new Date().toISOString(), datacontenttype: "application/json", data };
  const line = JSON.stringify(env);
  streamed.push(line);
  for (const s of streams) s.write(`data: ${line}\n\n`);
};
let detailReads = 0;

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === "/api/v1/services") return json(200, { items: [] });
      if (path === `/api/v1/tenants/${TID}/live/calls/${C1}` || path === `/api/v1/tenants/${TID}/live/calls/${C2}`) {
        detailReads++;
        const id = path.endsWith(C1) ? C1 : C2;
        return json(200, { call: call(id), transcript: [], suggestions: [], brief: id === C1 || briefReady ? brief : null });
      }
      if (path === `/api/v1/tenants/${TID}/live/stream`) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
        streams.add(res);
        req.on("close", () => streams.delete(res));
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
    close: () => { for (const s of streams) s.end(); srv.close(); },
  })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
const flat = (s: string) => s.replace(/\s+/g, " ");
const secs = (s: string) => {
  const m = s.match(/(\d+):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
type Axe = { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };

const { url, close } = await serve();
const browser = await chromium.launch();
// A desk-phone agent: the browser phone is off (this stub has no SIP server to register with).
const deskPhone = (ctx: import("playwright").BrowserContext) => ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });
try {
  {
    scenario = "ringing";
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    await deskPhone(ctx);
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/agent");
    const card = page.getByTestId("ai-brief");
    await card.waitFor({ timeout: 8000 }).catch(() => {});
    const t = flat(await card.innerText().catch(() => ""));
    check(t.includes("From Front desk AI") && t.includes("Needs a person by company rules") && /handed over \d+s ago/.test(t), "ringing call shows who handed over, why and when", t.slice(0, 160));
    check(t.includes("English-speaking caller, verified, about a duplicate charge."), "the one-line brief", t);
    check(t.includes("Verified by one-time code. No need to ask again") && t.includes("Mood: Upset") && t.includes("Billing duplicate charge"), "identity, mood and intent badges", t);
    check(t.includes("Charged twice for the November invoice") && t.includes("Wants the refund today."), "the summary of what the caller asked", t);
    check(/what the ai did/i.test(t) && t.includes("Verified the caller Done") && t.includes("Refund $89.00 Not approved"), "what the AI did, with each outcome", t);
    const main = flat(await page.locator("main").innerText());
    check(main.includes("Incoming call from the Billing queue") && !main.includes("AI intent:"), "brief replaces the bare intent line while ringing", main.slice(0, 300));
    // The ringing timer counts from the enqueue at the handover (~15 s), not from the call start (~95 s).
    const header = flat(await page.locator("main").getByText("Caller waiting", { exact: true }).locator("xpath=..").innerText());
    const waited = secs(header);
    check(waited >= 10 && waited <= 40, "waiting time counts from the handover", header);

    // Answered: the brief stays above the transcript; the Customer card names the wait after the AI.
    push("zc.queue.contact.answered", { contact_id: "k-01", queue_id: Q, call_id: C1, agent_id: "a1", extension: EXT, wait_seconds: 16, within_sla: true });
    push("zc.agent.state_changed", { agent_id: "a1", extension: EXT, display_name: "Hana Yousef", state: "on_call", contact_id: "k-01", queue_id: Q });
    await page.getByText("Live transcript").waitFor({ timeout: 6000 }).catch(() => {});
    check(await card.isVisible() && flat(await card.innerText()).includes("No need to ask again"), "brief stays on screen after answering", await card.count());
    const cust = flat(await page.getByText("Waited after the AI").locator("xpath=../..").innerText().catch(() => ""));
    check(/Waited after the AI\s*1\ds/.test(cust), "Customer card: waited after the AI (handover to answer)", cust);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  {
    // The brief arrives after the call already rings: the slim stream event triggers a detail read.
    scenario = "late";
    briefReady = false;
    detailReads = 0;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    await deskPhone(ctx);
    const page = await ctx.newPage();
    await page.goto(url + "/agent");
    await page.getByText("Incoming call from the Billing queue").waitFor({ timeout: 8000 });
    await page.waitForTimeout(500);
    check(!(await page.getByTestId("ai-brief").count()), "no brief card before the handover event");
    briefReady = true;
    push("zc.voice.handoff_requested", { call_id: C2, session_id: "s2", handed_over_at: new Date().toISOString() }, "service/voice-agent");
    await page.getByTestId("ai-brief").waitFor({ timeout: 6000 }).catch(() => {});
    check(await page.getByTestId("ai-brief").isVisible(), "brief appears live when the handover event arrives", detailReads);
    check(detailReads >= 1, "it was read from the call detail", detailReads);
    check(!streamed.some((l) => l.includes("Charged twice") || l.includes("one-time code")), "the live stream never carried the brief itself");
    if (process.env.SHOT) {
      const c2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce", bypassCSP: true });
      await deskPhone(c2);
      const p2 = await c2.newPage();
      scenario = "ringing";
      await p2.goto(url + "/agent");
      await p2.getByTestId("ai-brief").waitFor({ timeout: 8000 });
      await p2.waitForTimeout(400);
      await p2.screenshot({ path: process.env.SHOT });
      await p2.context().close();
    }
    await ctx.close();
  }

  {
    // The browser phone is on but does not get the call (here it cannot connect): the page says so, in plain names.
    scenario = "plain";
    briefReady = false;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/agent");
    await page.getByText("Incoming call from the Billing Help queue").waitFor({ timeout: 8000 }).catch(() => {});
    const missed = page.getByTestId("browser-phone-missed");
    check(!(await missed.count()), "no warning while the browser phone may still ring");
    await missed.waitFor({ timeout: 8000 }).catch(() => {});
    check(await missed.isVisible() && await page.getByRole("button", { name: "Reconnect browser phone" }).isVisible(), "a call that does not ring in the browser is explained, with a way to reconnect");
    const t = flat(await page.locator("main").innerText());
    check(t.includes("Reason for calling: Customer service") && !t.includes("AI intent") && !t.includes("Billing_Help"), "menu choice and queue in plain words", t.slice(0, 500));
    check(t.includes("Nobody is waiting.") && t.includes("Billing Help 0 waiting"), "the call that rings here is not counted as waiting", t.slice(0, 500));
    check(!t.includes("Listening for something"), "AI assist does not claim to listen before the answer");
    check(!t.includes("No distinct caller number") && t.includes("Previous calls on your extension"), "call history is looked up for a normal caller number");
    if (process.env.SHOT_PLAIN) await page.screenshot({ path: process.env.SHOT_PLAIN });
    await ctx.close();
    briefReady = true;
  }

  scenario = "ringing";
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((th) => { try { localStorage.setItem("zc.theme", th); } catch { /* */ } }, theme);
      await deskPhone(ctx);
      const page = await ctx.newPage();
      await page.goto(url + "/agent");
      await page.getByTestId("ai-brief").waitFor({ timeout: 8000 });
      await page.waitForTimeout(400);
      await page.addScriptTag({ content: AXE });
      const v = await page.evaluate(async () => {
        const r = await (window as unknown as Axe).axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
          rules: { "scrollable-region-focusable": { enabled: false } },
        });
        return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.map((n) => n.html.slice(0, 140) + " @ " + JSON.stringify((n as any).target) + " " + String((n as any).failureSummary ?? "").slice(0, 160)).join(" | ")}`);
      });
      check(v.length === 0, `axe ${theme} ${width}px ringing call with the brief: no violations`, v);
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
