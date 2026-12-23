/**
 * Test call from the AI agents page (build plan P2-04). Serves dist/web with a stand-in for the registry
 * and for the voice agent's test-call API (services/voice-agent/voice_agent/testcall.py: same shapes) and checks:
 *   - "Test call" on an agent opens the test call; it starts with "caller verified" sent to web-admin;
 *   - typing a caller line shows what was heard, the reply, each tool step with the gateway's decision,
 *     "dry run" and the stage timings;
 *   - an action that needs a supervisor shows Approve / Refuse; Approve sends approved=true and the dry run shows;
 *   - ending shows the recorded transfer (not sent) and the result; a supervisor can test too;
 *   - axe (WCAG 2.1 A/AA) on the started test call, light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/test-call.e2e.ts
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "t@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const t = new Date(Date.now() - 86_400_000).toISOString();
const DEF = { name: "Order help", profile: "appliance", instructions: "Help with orders.", languages: ["en"], default_language: "en", handoff: { queue: "support" },
  tools: [{ name: "lookup_order", description: "Look up an order", parameters: { type: "object" } }, { name: "issue_refund", description: "Refund", parameters: { type: "object" } }] };
const AGENT = { agent_id: "order-help", name: "Order help", status: "published", draft_version: 3, published_version: 2, updated_at: t,
  languages: ["en"], profile: "appliance", handoff_queue: "support", tools: 2 };

const starts: unknown[] = [];
const said: string[] = [];
const decisions: unknown[] = [];
let ended = false;
const empty = { transcript: [], trace: [], latency: [], events: [], call_control: [], pending_approvals: [], result: null };
const base = { test_call_id: "tc-1", agent: { id: "order-help", name: "Order help", version: "version 3 (draft)" }, state: "listening", turns: 0, ...empty };

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (!path.startsWith("/api/")) {
      let file = join(DIST, path);
      if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
      return res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
    }
    const reg = `/api/v1/tenants/${TID}/ai-agents`;
    const va = `/api/v1/svc/voice-agent/tenants/${TID}/voice/test-calls/tc-1`;
    if (path === "/api/v1/auth/session") return json(200, session());
    if (path === "/api/v1/services") return json(200, { items: [{ name: "voice-agent", available: true }, { name: "acd", available: true }] });
    if (path === `${reg}/live`) return json(200, { live: 0, source: "voice-agent", agents: [{ id: "order-help", name: "Order help", languages: ["en"], live: 0 }] });
    if (path === `/api/v1/svc/acd/tenants/${TID}/queues`) return json(200, { items: [{ name: "support", display_name: "Support", number: "8001" }] });
    if (path === reg) return json(200, { items: [AGENT] });
    if (path === `${reg}/order-help`) return json(200, { ...AGENT, draft: { version: 3, definition: DEF, note: null, published_at: null }, published: { version: 2, definition: DEF, note: null, published_at: t } });
    if (path === `${reg}/order-help/versions`) return json(200, { items: [{ version: 3, note: null, created_at: t, updated_at: t, published_at: null, is_draft: true, is_published: false }] });
    if (path === `${reg}/order-help/test-calls` && req.method === "POST") {
      starts.push(await readBody(req)); ended = false;
      return json(201, { ...base, transcript: [{ role: "agent", text: "Hello, this is order help. How can I help?" }] });
    }
    if (path === `${va}/say` && req.method === "POST") {
      const text = String((await readBody(req)).text);
      said.push(text);
      const turn = said.length;
      const lat = [{ turn, endpoint_ms: 700, stt_final_ms: 12, model_first_text_ms: 340, tts_ms: 4, eot_to_first_audio_ms: 356 }];
      if (/order/.test(text)) {
        return json(200, { ...base, ...empty, turns: turn, turn_ms: 1210, timed_out: false, latency: lat,
          transcript: [{ role: "caller", text }, { role: "agent", text: "Your order A-1 has shipped." }],
          trace: [{ kind: "proposed", tool: "lookup_order", turn, decision: "allow", arguments: { order_id: "A-1" } },
            { kind: "checked", tool: "lookup_order", turn, decision: "allow" },
            { kind: "ran", tool: "lookup_order", turn, dry_run: true, ms: 18, arguments: { order_id: "A-1" }, result: { dry_run: true, status: "shipped" } }] });
      }
      if (/refund/.test(text)) {
        return json(200, { ...base, ...empty, turns: turn, turn_ms: 900, latency: lat, transcript: [{ role: "caller", text }],
          trace: [{ kind: "proposed", tool: "issue_refund", turn, decision: "needs_approval", reasons: ["Refunds over 100 need a supervisor"], arguments: { amount: 250 } }],
          pending_approvals: [{ approval_id: "r1", tool: "issue_refund", reasons: ["Refunds over 100 need a supervisor"], approver_roles: ["supervisor"] }] });
      }
      return json(200, { ...base, ...empty, turns: turn, transcript: [{ role: "caller", text }, { role: "agent", text: "Okay." }] });
    }
    if (path === `${va}/approvals/r1` && req.method === "POST") {
      decisions.push({ by_header: req.headers["x-requested-with"] ?? null, ...(await readBody(req)) });
      return json(200, { ...base, ...empty, transcript: [{ role: "agent", text: "Done, the refund is on its way." }],
        trace: [{ kind: "checked", tool: "issue_refund", turn: 2, decision: "allow" }, { kind: "ran", tool: "issue_refund", turn: 2, dry_run: true, ms: 22, arguments: { amount: 250 }, result: { dry_run: true } }] });
    }
    if (path === `${va}/end` && req.method === "POST") {
      ended = true;
      return json(200, { ...base, state: "ended", call_control: [{ action: "transfer", target: { type: "queue", value: "support" } }], result: { outcome: "handoff", handoff_reason: "caller_request" } });
    }
    return json(404, { title: "Not found", status: 404 });
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string; failureSummary?: string }>).map((n) => n.html.slice(-160) + " :: " + (n.failureSummary ?? "").slice(0, 200)).join(" | ")}`);
  });
}
async function startTest(page: Page, url: string) {
  await page.goto(url + "/ai-agents");
  await page.getByRole("button", { name: "Open Order help" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Test call" }).click();
  await page.getByRole("button", { name: "Start test call" }).click();
  await page.getByTestId("test-call-transcript").getByText("How can I help?").waitFor();
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/ai-agents");
    await page.getByRole("button", { name: "Open Order help" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Test call" }).click();
    const intro = await page.getByTestId("test-call-start").innerText();
    check(intro.includes("dry runs") && intro.includes("Nothing goes to your phone lines, reports or wallboard"), "explains what is simulated and that actions are dry runs", intro.slice(0, 200));
    await page.getByRole("button", { name: "Start test call" }).click();
    await page.getByTestId("test-call-transcript").getByText("How can I help?").waitFor();
    check(JSON.stringify(starts[0]) === JSON.stringify({ caller_verified: true }), "start sends caller_verified to web-admin", starts[0]);
    check((await page.getByRole("dialog").innerText()).includes("version 3 (draft)"), "the version under test is named");

    await page.locator("#tc-say").fill("where is my order A-1");
    await page.getByRole("button", { name: "Say" }).click();
    await page.getByText("Your order A-1 has shipped.").waitFor();
    const dbg = (await page.getByTestId("test-call-debug").innerText()).replace(/\s+/g, " ");
    check(dbg.includes("lookup_order proposed: allowed") && dbg.includes("lookup_order final check: allowed") && dbg.includes("lookup_order dry run, nothing changed in 18 ms"),
      "debug shows the tool proposal, the final check and the dry run", dbg.slice(0, 300));
    check(dbg.includes("Heard in 12 ms") && dbg.includes("model's first words 340 ms") && dbg.includes("first audio 356 ms after the caller stopped") && dbg.includes("(last turn 1210 ms)"),
      "debug shows the delay of each stage", dbg.slice(0, 300));
    await page.getByText("Arguments and result").first().click();
    check((await page.getByTestId("test-call-debug").innerText()).includes('"order_id": "A-1"'), "arguments and result can be opened");

    await page.locator("#tc-say").fill("I want a refund");
    await page.getByRole("button", { name: "Say" }).click();
    await page.getByTestId("test-call-approval").waitFor();
    check((await page.getByTestId("test-call-approval").innerText()).includes("Refunds over 100 need a supervisor"), "approval card with the reason");
    await page.getByTestId("test-call-approval").getByRole("button", { name: "Approve" }).click();
    await page.getByText("Done, the refund is on its way.").waitFor();
    check(JSON.stringify(decisions) === JSON.stringify([{ by_header: "zenconnect", approved: true }]), "Approve sends approved=true to the voice agent", decisions);
    check(!(await page.getByTestId("test-call-approval").count()) && (await page.getByTestId("test-call-debug").innerText()).includes("issue_refund dry run, nothing changed"), "after approval the refund ran as a dry run");

    await page.getByRole("button", { name: "End test call" }).click();
    await page.getByText("Ended: handoff (caller_request)").waitFor();
    const fin = (await page.getByTestId("test-call-debug").innerText()).replace(/\s+/g, " ");
    check(ended && fin.includes("Would transfer to queue support (recorded, not sent to the phone system)"), "the transfer is recorded, not sent", fin.slice(-200));
    check(await page.locator("#tc-say").isDisabled(), "no more typing after the end");
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  {
    session = me(["agent", "supervisor"], "Sara Supervisor");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await startTest(page, url);
    check(starts.length === 2, "a supervisor can start a test call", starts.length);
    await ctx.close();
  }
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      said.length = 0;
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((th) => { try { localStorage.setItem("zc.theme", th); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await startTest(page, url);
      await page.locator("#tc-say").fill("where is my order A-1");
      await page.getByRole("button", { name: "Say" }).click();
      await page.getByText("Your order A-1 has shipped.").waitFor();
      await page.locator("#tc-say").fill("I want a refund");
      await page.getByRole("button", { name: "Say" }).click();
      await page.getByTestId("test-call-approval").waitFor();
      await page.waitForTimeout(200);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px test call: no violations`, v);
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
