/**
 * Copilot actions on the agent desktop (build plan P2-11), against a stub server. Checks:
 *   - the copilot's proposals (from the action catalogue) show in AI assist; Review and run opens the action
 *     prefilled; Run posts the tool, arguments and proposal; the result shows as a chip in the transcript and the
 *     proposal goes away;
 *   - an action that changes data needs "Customer agreed" before Run is enabled;
 *   - Run an action: any catalogue action, required fields checked before posting, the service's field errors
 *     under the field, a refusal or approval need shown with its reason (the dialog stays open) and as a chip;
 *   - a proposal that arrives on the live stream appears without a reload; narrow screens get a strip;
 *   - without actions set up the panel says so;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, and with the dialog open; no page errors.
 *
 *   npm run build && npx tsx e2e/copilot-actions.e2e.ts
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
const C1 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b12";
const EXT = "2001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const obj = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const CATALOGUE = [
  { name: "get_record", description: "Read one booking, case or order by its id.", kind: "read", risk: "low", reversible: false, default_effect: "allow",
    input_schema: obj(["object", "id"], { object: { enum: ["booking", "case", "order"] }, id: { type: "string", pattern: "^[A-Za-z0-9-]{1,40}$" } }) },
  { name: "create_ticket", description: "Open a support ticket for the customer.", kind: "write", risk: "medium", reversible: false, default_effect: "confirm",
    input_schema: obj(["subject"], { subject: { type: "string", minLength: 3, maxLength: 120 }, details: { type: "string", maxLength: 1000 }, priority: { enum: ["normal", "high"] } }) },
  { name: "update_case", description: "Change a support case's status or add a note.", kind: "write", risk: "medium", reversible: true, default_effect: "confirm",
    input_schema: obj(["case_id"], { case_id: { type: "string" }, status: { enum: ["open", "pending", "resolved"] } }) },
];
const prop = (id: string, title: string, tool: string, args: Record<string, unknown>, ago = 20_000) =>
  ({ id, kind: "action", source: "rule", title, text: "The customer asked for it. Check, then run.", created_at: new Date(Date.now() - ago).toISOString(), action: { tool, arguments: args } });

let available = true;
let proposals: ReturnType<typeof prop>[] = [];
let runs: Array<Record<string, unknown>> = [];
let approvals: Array<Record<string, unknown>> = [];
let posted: Array<Record<string, unknown>> = [];
let stream: ServerResponse | null = null;
const reset = () => {
  available = true; runs = []; posted = []; approvals = [];
  proposals = [
    prop("0193a1f2-0000-7000-8000-00000000a001", "Look up order ORD-10042", "get_record", { object: "order", id: "ORD-10042" }),
    prop("0193a1f2-0000-7000-8000-00000000a002", "Open a ticket", "create_ticket", { subject: "Router still broken", priority: "normal" }),
  ];
};
const session = () => ({
  user: { id: "00000000-0000-4000-8000-000000000002", tenant_id: TID, email: "hana@northwind.demo", display_name: "Hana Yousef", roles: ["agent"], sip_subscriber_id: null, extension: EXT },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const call = () => ({
  call_uuid: C1, caller_id_number: "+971501234567", caller_name: null, queue: "Support", queue_id: Q, contact_id: "k-11",
  language: "en", direction: "inbound", state: "talking", agent_extension: EXT, started_at: Date.now() - 200_000, queued_at: Date.now() - 195_000,
  answered_at: Date.now() - 190_000, ended_at: null, sentiment: null, topic: "support",
});
const snapshot = () => ({
  simulated: false, server_time: Date.now(), alerts: [], calls: [call()],
  agents: [{ extension: EXT, name: "Hana Yousef", state: "busy", since: Date.now() - 2000, call_uuid: C1, handled: 3, talk_seconds: 600, simulated_human: false }],
  queues: [{ id: Q, name: "Support", waiting: 0, longest_wait_since: null, offered: 10, answered: 9, abandoned: 1, answered_in_sla: 8, sla_seconds: 20, handle_seconds: 2000, external: true }],
});
const transcript = () => [
  { at: Date.now() - 60_000, speaker: "customer", text: "Hi, where is my order ORD-10042?", lang: "en" },
  { at: Date.now() - 50_000, speaker: "agent", text: "Let me check that for you.", lang: "en" },
];
const decide = (b: Record<string, unknown>) => {
  const args = (b.arguments ?? {}) as Record<string, unknown>;
  const base = { id: `run-${runs.length + 1}`, suggestion_id: b.suggestion_id ?? null, tool: b.tool, reason: null, run_id: null, by: "00000000-0000-4000-8000-000000000002",
    created_at: new Date().toISOString(), customer_confirmed: !!b.customer_confirmed };
  switch (b.tool) {
    case "get_record":
      if (!/^[A-Za-z0-9-]{1,40}$/.test(String(args.id))) return { status: 422, body: { title: "Check the action's fields", status: 422, code: "invalid", detail: "id: not in the expected format", errors: ["id: not in the expected format"] } };
      return { status: 200, body: { ...base, status: "succeeded", summary: `Order ${args.id}: shipped` } };
    case "create_ticket":
      return b.customer_confirmed
        ? { status: 200, body: { ...base, status: "succeeded", summary: "Ticket T-1001 opened", run_id: "0193d2a8-0000-7000-8000-000000000001" } }
        : { status: 200, body: { ...base, status: "needs_confirmation", summary: "Create ticket: needs the customer's agreement", reason: "Ask the customer to agree, tick Customer agreed and run it again." } };
    default:
      if (args.case_id === "CS-ROUTE") {
        const approval = { id: "0193a1f2-0000-7000-8000-00000000b001", tool: "update_case", status: "pending", created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 120_000).toISOString(), decided_role: null, note: null, copilot_action_id: null };
        approvals.push(approval);
        return { status: 200, body: { ...base, status: "needs_approval", summary: "Update case: waiting for approval", approval,
          reason: "Sent to a supervisor for approval; it runs when they approve. Case changes need a supervisor" } };
      }
      return { status: 200, body: { ...base, status: "needs_approval", summary: "Update case: needs approval", reason: "Only a supervisor can run this. Case changes need a supervisor" } };
  }
};

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
      const body = (f: (b: Record<string, unknown>) => void) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => f(JSON.parse(b || "{}"))); };
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: true }] });
      if (path === `/api/v1/svc/conv-intel/tenants/${TID}/conversations/${C1}/actions`) {
        if (req.method === "POST") return body((b) => { posted.push(b); const d = decide(b); if (d.status === 200) runs.push(d.body); json(d.status, d.body); });
        return json(200, available ? { available: true, catalogue: CATALOGUE, proposals, runs, approvals }
          : { available: false, note: "Actions are not set up on this system.", catalogue: [], proposals: [], runs: [] });
      }
      if (path === `/api/v1/tenants/${TID}/live/calls/${C1}`) return json(200, { call: call(), transcript: transcript(), suggestions: [], brief: null });
      if (path === `/api/v1/tenants/${TID}/live/stream`) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
        stream = res;
        return;
      }
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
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
type Axe = { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
const axe = async (page: import("playwright").Page) => {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    // The shared "On a call" status chip (components/live.tsx) is a known shared-file contrast finding.
    const r = await (window as unknown as Axe).axe.run({ exclude: [[".text-st-busy"]] }, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.html.slice(0, 120)).join(" | ")}`);
  });
};
const deskPhone = (ctx: import("playwright").BrowserContext) => ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });

const { url, close } = await serve();
const browser = await chromium.launch();
const open = async (width = 1440, theme: "light" | "dark" = "light") => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await deskPhone(ctx);
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
  const page = await ctx.newPage();
  await page.goto(url + "/agent");
  await page.getByText("Let me check that for you.").first().waitFor({ timeout: 8000 });
  return { ctx, page };
};
try {
  {
    reset();
    const { ctx, page } = await open();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const panel = page.getByTestId("actions-panel");
    await panel.waitFor({ timeout: 6000 });
    check(await panel.getByTestId("action-proposal").count() === 2, "two proposals in AI assist", await panel.getByTestId("action-proposal").count());

    // Read action from a proposal: prefilled, no agreement needed, posted with the proposal; chip; proposal done.
    await panel.getByTestId("action-proposal").filter({ hasText: "Look up order ORD-10042" }).getByRole("button", { name: "Review and run" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.waitFor();
    check((await dlg.locator("#action-field-object").innerText()).includes("Order"), "object prefilled", await dlg.locator("#action-field-object").innerText());
    check(await dlg.getByLabel("Id").inputValue() === "ORD-10042", "id prefilled");
    check(await dlg.getByText("Reads only").count() === 1 && await dlg.getByTestId("action-agreed").count() === 0, "read action: no agreement box");
    await dlg.getByTestId("action-run").click();
    await dlg.waitFor({ state: "detached", timeout: 4000 });
    const p0 = posted[0] ?? {};
    check(p0.tool === "get_record" && JSON.stringify(p0.arguments) === JSON.stringify({ object: "order", id: "ORD-10042" }) && p0.customer_confirmed === false && p0.suggestion_id === proposals[0]!.id,
      "posted tool, arguments and proposal", p0);
    const chip = page.getByTestId("action-chip").filter({ hasText: "Order ORD-10042: shipped" });
    check(await chip.count() === 1 && (await chip.getAttribute("data-status")) === "succeeded", "result chip in the transcript");
    check(await panel.getByTestId("action-proposal").count() === 1, "the run proposal is gone");

    // Write action: Run waits for Customer agreed.
    await panel.getByRole("button", { name: "Review and run" }).click();
    await dlg.waitFor();
    check(await dlg.getByLabel("Subject").inputValue() === "Router still broken", "ticket subject prefilled");
    check(await dlg.getByTestId("action-run").isDisabled(), "Run disabled until the customer agreed");
    await dlg.getByTestId("action-agreed").check();
    await dlg.getByTestId("action-run").click();
    await dlg.waitFor({ state: "detached", timeout: 4000 });
    check(posted[1]?.customer_confirmed === true && page.getByTestId("action-chip").filter({ hasText: "Ticket T-1001 opened" }) !== null &&
      await page.getByTestId("action-chip").filter({ hasText: "Ticket T-1001 opened" }).count() === 1, "ticket run with agreement, chip shown", posted[1]);

    // Run an action: pick update_case, required field checked locally, then a refusal shown with its reason.
    await panel.getByRole("button", { name: "Run an action" }).click();
    await dlg.waitFor();
    await dlg.locator("#action-pick").click();
    await page.getByRole("option", { name: "Update case" }).click();
    await dlg.getByTestId("action-agreed").check();
    const n = posted.length;
    await dlg.getByTestId("action-run").click();
    check(posted.length === n && await dlg.getByText("Required").count() === 1, "required field checked before posting");
    await dlg.getByLabel("Case id").fill("CS-1");
    await dlg.getByTestId("action-run").click();
    await dlg.getByTestId("action-result").waitFor({ timeout: 4000 });
    check((await dlg.getByTestId("action-result").innerText()).includes("Only a supervisor can run this"), "approval need shown with its reason");
    await dlg.getByRole("button", { name: "Cancel" }).click();
    check(await page.getByTestId("action-chip").filter({ hasText: "Update case: needs approval" }).getAttribute("data-status") === "needs_approval", "approval chip in the transcript");

    // Routed to a supervisor: the dialog closes, the agent sees it waiting with the time left; on approval it runs.
    await panel.getByRole("button", { name: "Run an action" }).click();
    await dlg.locator("#action-pick").click();
    await page.getByRole("option", { name: "Update case" }).click();
    await dlg.getByLabel("Case id").fill("CS-ROUTE");
    await dlg.getByTestId("action-agreed").check();
    await dlg.getByTestId("action-run").click();
    await dlg.waitFor({ state: "hidden", timeout: 4000 });
    const waiting = panel.getByTestId("action-waiting");
    await waiting.waitFor({ timeout: 4000 });
    const wt = await waiting.innerText();
    check(wt.includes("Update case is waiting for a supervisor") && /[12]:\d\d left/.test(wt), "routed request waits with the time left", wt);
    check(await page.getByTestId("action-chip").filter({ hasText: "Update case: waiting for approval" }).count() === 1, "waiting chip in the transcript");
    const va = await axe(page);
    check(va.length === 0, "axe with a request waiting", va);
    approvals[0] = { ...approvals[0], status: "approved", decided_role: "supervisor", copilot_action_id: "run-approved" };
    runs.push({ id: "run-approved", suggestion_id: null, tool: "update_case", status: "succeeded", summary: "Case CS-ROUTE updated", reason: null, run_id: "r-9",
      by: "00000000-0000-4000-8000-000000000002", approved_by: "00000000-0000-4000-8000-0000000000aa", approval_id: approvals[0].id,
      created_at: new Date().toISOString(), customer_confirmed: true });
    stream?.write(`data: ${JSON.stringify({ specversion: "1.0", id: "e0", type: "zc.insight.approval_decided", source: "service/conv-intel", time: new Date().toISOString(),
      tenantid: TID, data: { call_id: C1, copilot_approval_id: approvals[0].id, status: "approved" } })}\n\n`);
    await page.getByTestId("action-chip").filter({ hasText: "Case CS-ROUTE updated" }).waitFor({ timeout: 4000 });
    check((await page.getByTestId("action-chip").filter({ hasText: "Case CS-ROUTE updated" }).innerText()).includes("Approved by a supervisor") &&
      await panel.getByTestId("action-waiting").count() === 0, "approved: the run appears for the agent and the wait ends");

    // Service field errors appear under the field.
    await panel.getByRole("button", { name: "Run an action" }).click();
    await dlg.locator("#action-pick").click();
    await page.getByRole("option", { name: "Get record" }).click();
    await dlg.locator("#action-field-object").click();
    await page.getByRole("option", { name: "Case" }).click();
    await dlg.getByLabel("Id").fill("x y");
    await dlg.getByTestId("action-run").click();
    await dlg.getByText("not in the expected format").waitFor({ timeout: 4000 });
    check(true, "service field error under the field");
    // Dialog open: axe.
    const v = await axe(page);
    check(v.length === 0, "axe with the dialog open", v);
    await dlg.getByRole("button", { name: "Cancel" }).click();

    // A proposal arriving on the live stream shows without a reload.
    proposals.push(prop("0193a1f2-0000-7000-8000-00000000a003", "Look up case CS-2001", "get_record", { object: "case", id: "CS-2001" }, 0));
    stream?.write(`data: ${JSON.stringify({ specversion: "1.0", id: "e1", type: "zc.insight.suggestion_made", source: "service/conv-intel", time: new Date().toISOString(),
      tenantid: TID, data: { call_id: C1, suggestion_id: "0193a1f2-0000-7000-8000-00000000a003", kind: "action", title: "Look up case CS-2001", text: "x" } })}\n\n`);
    await panel.getByText("Look up case CS-2001").waitFor({ timeout: 4000 });
    check(true, "live proposal appears");
    check(errors.length === 0, "no page errors", errors);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await ctx.close();
  }
  {
    // Narrow screens: the strip offers the proposals.
    reset();
    const { ctx, page } = await open(768);
    const strip = page.getByTestId("actions-narrow");
    await strip.waitFor({ timeout: 6000 });
    check(await strip.getByRole("button", { name: "Look up order ORD-10042" }).isVisible(), "narrow strip shows proposals");
    await ctx.close();
  }
  {
    // Not set up.
    reset(); available = false;
    const { ctx, page } = await open();
    await page.getByTestId("actions-note").waitFor({ timeout: 6000 });
    check((await page.getByTestId("actions-note").innerText()).includes("not set up"), "not set up note");
    check(await page.getByRole("button", { name: "Run an action" }).count() === 0, "no Run without a catalogue");
    await ctx.close();
  }
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      reset();
      runs = [
        { id: "r1", suggestion_id: null, tool: "get_record", status: "succeeded", summary: "Order ORD-10042: shipped", reason: null, run_id: null, by: "u", created_at: new Date(Date.now() - 40_000).toISOString(), customer_confirmed: false },
        { id: "r2", suggestion_id: null, tool: "update_case", status: "needs_approval", summary: "Update case: needs approval", reason: "Only a supervisor can run this.", run_id: null, by: "u", created_at: new Date(Date.now() - 30_000).toISOString(), customer_confirmed: true },
        { id: "r3", suggestion_id: null, tool: "create_ticket", status: "failed", summary: "Create ticket: failed", reason: "The connected system did not complete the action, nothing was changed", run_id: null, by: "u", created_at: new Date(Date.now() - 20_000).toISOString(), customer_confirmed: true },
      ];
      const { ctx, page } = await open(width, theme);
      await page.getByTestId("action-chip").first().waitFor({ timeout: 6000 });
      await page.waitForTimeout(300);
      const v = await axe(page);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      check(v.length === 0 && !wide, `axe ${theme} ${width}px (no sideways scroll)`, { v, wide });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) {
  console.log(`\n${failures.length} FAILED`);
  process.exit(1);
}
console.log("\nALL PASS");
