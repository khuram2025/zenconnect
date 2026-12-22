/**
 * Wrap-up at hang-up on the agent desktop (build plan P2-12), against a stub server. Checks:
 *   - while conv-intel drafts, the panel says so and asks about once a second; the draft fills the notes, the
 *     proposed outcome (the company's list) and contact reason; polling stops once it is there;
 *   - edits are marked; Finish saves to the conversation (PATCH summary: confirmed, outcome, reason, text) and
 *     then makes the agent available with the outcome label; Ctrl+Enter accepts the draft as is;
 *   - without a conv-intel conversation (or without conv-intel) the console's outcomes and the call-details
 *     draft are used and nothing is saved to conv-intel;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/wrap-up.e2e.ts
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
const Q = "0193a1f2-0000-7000-8000-0000000000a3";
const C1 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b12";
const EXT = "2001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

let roles = ["agent"];
let draftReadyAt = 0;           // ms after the wrap-up starts when conv-intel has the draft (0: never in this run)
let convIntel = true;           // conv-intel reachable
let conversationKnown = true;   // conv-intel transcribed this call
let wrapStarted = 0;
let patched: Record<string, unknown> | null = null;
let control: Record<string, unknown> | null = null;
const askedAt: number[] = [];
const session = () => ({
  user: { id: "00000000-0000-4000-8000-000000000002", tenant_id: TID, email: "hana@northwind.demo", display_name: "Hana Yousef", roles, sip_subscriber_id: null, extension: EXT },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const DISPOSITIONS = [{ code: "resolved", label: "Resolved" }, { code: "follow_up", label: "Follow-up needed" }, { code: "escalated", label: "Escalated" }, { code: "other", label: "Other" }];
const REASONS = [{ code: "billing", label: "Billing and payments" }, { code: "delivery", label: "Order and delivery" }, { code: "other", label: "Other" }];
const DRAFT = "Customer: I was charged twice for my November invoice. Agent: I have refunded the duplicate charge today.";
const wrapView = () => {
  const ready = draftReadyAt > 0 && Date.now() - wrapStarted >= draftReadyAt;
  return { call_id: C1, status: "ended", ended_at: new Date(wrapStarted).toISOString(), post_call_status: ready ? "done" : "pending",
    summary: ready ? { summary: DRAFT, disposition: "resolved", reason: "billing", method: "extractive", status: "draft", generated_at: new Date().toISOString(), edited: null } : null,
    dispositions: DISPOSITIONS, reasons: REASONS };
};
const call = () => ({
  call_uuid: C1, caller_id_number: "+971501234567", caller_name: null, queue: "Billing", queue_id: Q, contact_id: "k-11",
  language: "en", direction: "inbound", state: "ended", agent_extension: EXT, started_at: Date.now() - 200_000, queued_at: Date.now() - 195_000,
  answered_at: Date.now() - 190_000, ended_at: Date.now() - 2_000, sentiment: null, topic: "billing",
});
const snapshot = () => ({
  simulated: false, server_time: Date.now(), alerts: [], calls: [call()],
  agents: [{ extension: EXT, name: "Hana Yousef", state: "wrap_up", since: Date.now() - 2000, call_uuid: C1, handled: 3, talk_seconds: 600, simulated_human: false }],
  queues: [{ id: Q, name: "Billing", waiting: 0, longest_wait_since: null, offered: 10, answered: 9, abandoned: 1, answered_in_sla: 8, sla_seconds: 20, handle_seconds: 2000, external: true }],
});

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const body = (f: (b: Record<string, unknown>) => void) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => f(JSON.parse(b || "{}"))); };
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: convIntel }] });
      if (path === `/api/v1/svc/conv-intel/tenants/${TID}/conversations/${C1}/wrap-up`) {
        askedAt.push(Date.now() - wrapStarted);
        return conversationKnown ? json(200, wrapView()) : json(404, { title: "Not found", status: 404 });
      }
      if (path === `/api/v1/svc/conv-intel/tenants/${TID}/conversations/${C1}/summary` && req.method === "PATCH") {
        return body((b) => { patched = b; json(200, { ...wrapView().summary, ...b, method: "human", edited: true }); });
      }
      if (path === `/api/v1/tenants/${TID}/agent/control` && req.method === "POST") return body((b) => { control = b; json(200, { accepted: true }); });
      if (path === `/api/v1/tenants/${TID}/live/calls/${C1}`) return json(200, { call: call(), transcript: [], suggestions: [], brief: null });
      if (path === `/api/v1/tenants/${TID}/live/stream`) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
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
const flat = (s: string) => s.replace(/\s+/g, " ");
type Axe = { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
const deskPhone = (ctx: import("playwright").BrowserContext) => ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });


const { url, close } = await serve();
const browser = await chromium.launch();
const open = async (width = 1440, theme: "light" | "dark" = "light") => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await deskPhone(ctx);
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
  const page = await ctx.newPage();
  wrapStarted = Date.now(); patched = null; control = null; askedAt.length = 0;
  await page.goto(url + "/agent");
  await page.getByTestId("wrap-up").waitFor({ timeout: 8000 });
  return { ctx, page };
};
try {
  {
    // The draft arrives 1.5 s into the wrap-up: the panel says it is drafting, then fills text, outcome and reason.
    draftReadyAt = 1500; convIntel = true; conversationKnown = true;
    const { ctx, page } = await open();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const src = page.getByTestId("wrap-up-source");
    check((await src.innerText()).includes("Drafting"), "drafting shown until the draft is ready", await src.innerText());
    await src.getByText("Draft from AI").waitFor({ timeout: 6000 });
    check((await page.getByRole("textbox", { name: "Call notes" }).inputValue()) === DRAFT, "AI draft fills the notes");
    check(await page.getByRole("radio", { name: "Resolved" }).getAttribute("aria-checked") === "true", "proposed outcome selected");
    check((await page.locator("#wrap-up-reason").innerText()).includes("Billing and payments"), "proposed reason selected", await page.locator("#wrap-up-reason").innerText());
    check(askedAt.length >= 2 && askedAt.length <= 6, "polled about once a second until ready, then stopped", askedAt);
    const before = askedAt.length;
    await page.waitForTimeout(2500);
    check(askedAt.length === before, "no polling after the draft arrived", askedAt.length);
    // Edit: another outcome and a line added; Finish saves and becomes available with the label.
    await page.getByRole("radio", { name: "Follow-up needed" }).click();
    await page.getByRole("textbox", { name: "Call notes" }).fill(DRAFT + " Customer will check the bank statement.");
    check((await src.innerText()).includes("AI draft, edited"), "marked as edited", await src.innerText());
    await page.getByRole("button", { name: /Finish wrap-up/ }).click();
    await page.waitForTimeout(500);
    const p = patched as Record<string, unknown> | null;
    check(!!p && p.status === "confirmed" && p.disposition === "follow_up" && p.reason === "billing" && String(p.summary).endsWith("bank statement."), "saved to the conversation (confirmed, outcome, reason, text)", p);
    const c = control as Record<string, unknown> | null;
    check(!!c && c.action === "set_state" && c.state === "available" && c.disposition === "Follow-up needed", "agent made available with the outcome label", c);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  {
    // Keyboard: Ctrl+Enter finishes once an outcome is chosen; without one nothing is sent.
    draftReadyAt = 1; convIntel = true; conversationKnown = true;
    const { ctx, page } = await open();
    await page.getByTestId("wrap-up-source").getByText("Draft from AI").waitFor({ timeout: 6000 });
    await page.getByRole("textbox", { name: "Call notes" }).click();
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(500);
    check((patched as Record<string, unknown> | null)?.disposition === "resolved" && (control as Record<string, unknown> | null)?.disposition === "Resolved", "Ctrl+Enter accepts the draft as is", patched);
    await ctx.close();
  }
  {
    // conv-intel did not transcribe this call: the console's own outcomes and the call-details draft; no PATCH.
    draftReadyAt = 0; convIntel = true; conversationKnown = false;
    const { ctx, page } = await open();
    await page.getByTestId("wrap-up-source").getByText("From call details").waitFor({ timeout: 6000 });
    check(await page.getByRole("radio", { name: "Information only" }).count() === 1, "console outcomes when conv-intel has no draft");
    check(await page.locator("#wrap-up-reason").count() === 0, "no reason list without conv-intel's");
    check((await page.getByRole("textbox", { name: "Call notes" }).inputValue()).includes("called about billing"), "notes from the call details");
    const finish = page.getByRole("button", { name: /Finish wrap-up/ });
    check(await finish.isDisabled(), "finish needs an outcome");
    await page.getByRole("radio", { name: "Information only" }).click();
    await finish.click();
    await page.waitForTimeout(500);
    check(patched === null && (control as Record<string, unknown> | null)?.disposition === "Information only", "finished without saving to conv-intel", { patched, control });
    await ctx.close();
  }
  {
    // conv-intel not installed: same, and it is never asked.
    draftReadyAt = 0; convIntel = false; conversationKnown = true;
    const { ctx, page } = await open();
    await page.waitForTimeout(1500);
    check(askedAt.length === 0, "conv-intel not asked when it is not installed", askedAt);
    check((await page.getByTestId("wrap-up-source").innerText()).includes("From call details"), "call-details draft");
    await ctx.close();
  }
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      draftReadyAt = 1; convIntel = true; conversationKnown = true;
      const { ctx, page } = await open(width, theme);
      await page.getByTestId("wrap-up-source").getByText("Draft from AI").waitFor({ timeout: 6000 });
      await page.waitForTimeout(300);
      if (width === 1440 && theme === "light" && process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      await page.addScriptTag({ content: AXE });
      const v = await page.evaluate(async () => {
        // The shared "On a call" status chip (components/live.tsx) is a known shared-file contrast finding.
        const r = await (window as unknown as Axe).axe.run({ exclude: [[".text-st-busy"]] }, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
          rules: { "scrollable-region-focusable": { enabled: false } },
        });
        return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`);
      });
      check(v.length === 0, `axe wrap-up ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `wrap-up ${theme} ${width}px: no sideways scroll`, overflow);
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  close();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nALL PASS");
process.exit(failures.length ? 1 : 0);
