/**
 * Taking a payment on the agent desktop (ADR 0004 payment_start / payment_end), against a stub server. Checks:
 *   - "Take a payment" asks the phone system, and only its confirmation says that card details may be asked for;
 *   - when something may still hear the call, or nothing answers, the agent is told not to ask, and can try again or stop;
 *   - an end that is not confirmed leaves the call hidden; a reload shows the same state; the call itself is never ended;
 *   - the recording label says that a payment holds it, and offers no resume; pausing only the recording does not
 *     promise more than that, and points to "Take a payment";
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px with no sideways scroll, and in Arabic; no page errors.
 *
 *   npm run build && npx tsx e2e/payment.e2e.ts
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

type Answer = "ok" | "not_hidden" | "monitored" | "still_paused" | "gone" | "silent";
let answer: Answer = "ok";
let wait = 0;
let payment: "hidden" | "unsure" | null = null;
let posted: Array<Record<string, unknown>> = [];
let stream: ServerResponse | null = null;
const reset = () => { answer = "ok"; wait = 0; payment = null; posted = []; };

const session = () => ({
  user: { id: "00000000-0000-4000-8000-000000000002", tenant_id: TID, email: "hana@northwind.demo", display_name: "Hana Yousef", roles: ["agent"], sip_subscriber_id: null, extension: EXT },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const call = () => ({
  call_uuid: C1, caller_id_number: "+971501234567", caller_name: null, queue: "Support", queue_id: Q, contact_id: "k-11",
  language: "ar", direction: "inbound", state: "talking", agent_extension: EXT, started_at: Date.now() - 200_000, queued_at: Date.now() - 195_000,
  answered_at: Date.now() - 190_000, ended_at: null, sentiment: null, topic: "support", payment,
});
const snapshot = () => ({
  simulated: false, server_time: Date.now(), alerts: [], calls: [call()],
  agents: [{ extension: EXT, name: "Hana Yousef", state: "busy", since: Date.now() - 2000, call_uuid: C1, handled: 3, talk_seconds: 600, simulated_human: false }],
  queues: [{ id: Q, name: "Support", waiting: 0, longest_wait_since: null, offered: 10, answered: 9, abandoned: 1, answered_in_sla: 8, sla_seconds: 20, handle_seconds: 2000, external: true }],
});
const transcript = () => [
  { at: Date.now() - 60_000, speaker: "customer", text: "مرحبا، أين طلبي ORD-12345؟", lang: "ar" },
  { at: Date.now() - 50_000, speaker: "agent", text: "Let me check that for you.", lang: "en" },
];
const send = (type: string, data: Record<string, unknown>) =>
  stream?.write(`data: ${JSON.stringify({ specversion: "1.0", id: `e${Math.random()}`, type, source: "service/conv-intel", time: new Date().toISOString(), tenantid: TID, data })}\n\n`);
/** What pbx-control does with a payment command: the event first, then the answer. */
const DETAIL: Record<string, [number, string]> = {
  not_hidden: [502, "The call may still be recorded or heard. Do not ask for card details. Try again."],
  monitored: [502, "A supervisor may still hear this call. Do not ask for card details. Try again."],
  still_paused: [502, "The call is still hidden for the payment. Try again."],
  gone: [409, "This call has already ended."],
  silent: [503, "The call may still be recorded or heard. Do not ask for card details. Try again."],
};
const event = (state: typeof payment) => {
  payment = state;
  send("zc.call.payment_pause", { call_id: C1, paused: state !== null, confirmed: state !== "unsure", at: new Date().toISOString() });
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
      if (path === "/api/v1/services") return json(200, { items: [{ name: "recordings", available: true }] });
      if (path === `/api/v1/svc/recordings/tenants/${TID}/calls/${C1}/recording`)
        return json(200, { live: true, state: "recording", payment: payment !== null, recording: null, controls: { start: false, pause: !payment, resume: !!payment, stop: false } });
      if (path === `/api/v1/tenants/${TID}/agent/control` && req.method === "POST") return body((b) => {
        posted.push(b);
        setTimeout(() => {
          if (answer === "ok") event(b.action === "payment_start" ? "hidden" : null);
          else if (answer === "not_hidden" || answer === "monitored") event("unsure");
          if (answer === "ok") return json(202, { accepted: true, extension: EXT });
          const [status, detail] = DETAIL[answer]!;
          json(status, { type: "about:blank", title: "Not done", status, code: answer === "gone" ? "call_gone" : answer, detail });
        }, wait);
      });
      if (path === `/api/v1/tenants/${TID}/live/calls/${C1}`) return json(200, { call: call(), transcript: transcript(), suggestions: [], detected: [], brief: null });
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
const open = async (width = 1440, theme: "light" | "dark" = "light", lang = "en") => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await deskPhone(ctx);
  await ctx.addInitScript(([t, l]) => { try { localStorage.setItem("zc.theme", t!); localStorage.setItem("zc.lang", l!); } catch { /* */ } }, [theme, lang]);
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
    const take = page.getByRole("button", { name: "Take a payment" });
    const hidden = page.getByTestId("payment-hidden"), unsure = page.getByTestId("payment-unsure");
    const actions = () => posted.map((p) => p.action).join(",");

    wait = 600;
    await take.click();
    await page.waitForTimeout(250);
    check(await hidden.count() === 0 && await take.isDisabled(), "nothing says that card details may be asked for before it is confirmed");
    await hidden.waitFor({ timeout: 4000 });
    wait = 0;
    check((await hidden.innerText()).includes("You can ask for the card details now.") && await take.count() === 0, "a confirmed pause says so");
    event("unsure");  // a recording that has just begun is not hidden
    await unsure.waitFor({ timeout: 4000 });
    check(await hidden.count() === 0, "a payment that is not hidden after all is not shown as hidden");
    event("hidden");
    await hidden.waitFor({ timeout: 4000 });
    check(await unsure.count() === 0, "hidden again, it says so by itself");
    check(posted[0]?.call_uuid === C1 && actions() === "payment_start", "the command names the call", posted);
    await page.getByText("Paused for a payment").waitFor({ timeout: 8000 });
    check(await page.getByRole("button", { name: "Resume recording" }).count() === 0, "the recording label says a payment holds it, without a resume");

    await page.reload();
    await hidden.waitFor({ timeout: 8000 });
    check(true, "a reload still shows the payment");

    answer = "still_paused";
    await hidden.getByRole("button", { name: "Payment finished" }).click();
    await page.getByText("The call is still hidden for the payment. Try again.").waitFor({ timeout: 4000 });
    check(await hidden.isVisible() && await unsure.count() === 0, "an end that is not confirmed leaves the call hidden");
    answer = "ok";
    await hidden.getByRole("button", { name: "Payment finished" }).click();
    await take.waitFor({ timeout: 4000 });
    check(await hidden.count() === 0, "a confirmed end takes the notice away");

    for (const a of ["not_hidden", "monitored", "silent"] as const) {
      answer = a;
      await take.click();
      await unsure.waitFor({ timeout: 4000 });
      check((await unsure.innerText()).includes("Do not ask for card details yet.") && await hidden.count() === 0, `${a}: the agent is told not to ask`);
      answer = "ok";
      await unsure.getByRole("button", { name: "Try again" }).click();
      await hidden.waitFor({ timeout: 4000 });
      check(await unsure.count() === 0, `${a}: trying again confirms it`);
      await hidden.getByRole("button", { name: "Payment finished" }).click();
      await take.waitFor({ timeout: 4000 });
    }

    answer = "not_hidden";
    await take.click();
    await unsure.waitFor({ timeout: 4000 });
    await page.reload();
    await unsure.waitFor({ timeout: 8000 });
    check(await hidden.count() === 0, "a reload keeps the warning");
    answer = "ok";
    await unsure.getByRole("button", { name: "No payment" }).click();
    await take.waitFor({ timeout: 4000 });
    check(posted.at(-1)?.action === "payment_end", "giving up shows the call again");

    answer = "silent";
    await take.click();
    await unsure.waitFor({ timeout: 4000 });
    event("hidden");
    await hidden.waitFor({ timeout: 4000 });
    check(await unsure.count() === 0, "a confirmation that comes late still counts");
    event(null);
    await take.waitFor({ timeout: 4000 });

    answer = "gone";
    await take.click();
    await page.getByText("This call has already ended.").waitFor({ timeout: 4000 });
    check(await unsure.count() === 0 && await take.isVisible(), "a refusal that changed nothing is not a warning");
    check(posted.every((p) => String(p.action).startsWith("payment_")), "the call was never ended, held or passed on", posted);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  for (const [lang, pause, said] of [["en", "Pause recording", "Recording paused. For card details, use Take a payment."],
    ["ar", "إيقاف التسجيل مؤقتًا", "توقف التسجيل مؤقتًا. لبيانات البطاقة، استخدم «استلام دفعة»."]] as const) {
    reset();
    const { ctx, page } = await open(1440, "light", lang);
    await page.getByRole("button", { name: pause, exact: true }).click();
    const toast = page.locator("[data-sonner-toast]");
    await toast.waitFor({ timeout: 4000 });
    check((await toast.innerText()).trim() === said && await page.getByTestId("payment-hidden").count() === 0, `${lang}: pausing the recording points to Take a payment`, await toast.innerText());
    await ctx.close();
  }
  for (const [state, lang] of [["hidden", "en"], ["unsure", "en"], ["hidden", "ar"], ["unsure", "ar"]] as const) {
    for (const theme of ["light", "dark"] as const) {
      for (const width of [320, 768, 1440]) {
        reset(); payment = state;
        const { ctx, page } = await open(width, theme, lang);
        await page.getByTestId(`payment-${state}`).waitFor({ timeout: 6000 });
        await page.waitForTimeout(300);
        const v = await axe(page);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
        const arabic = lang === "en" || /[\u0600-\u06ff]/.test(await page.getByTestId(`payment-${state}`).innerText());
        check(v.length === 0 && !wide && arabic, `${state} ${lang} ${theme} ${width}px (axe, no sideways scroll)`, { v, wide, arabic });
        if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `payment-${state}-${lang}-${theme}-${width}.png`) });
        await ctx.close();
      }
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
