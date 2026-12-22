/**
 * Live team, listen / whisper / barge and away reasons (ADR 0060). Serves dist/web with a stubbed session, live
 * stream and monitor API, and checks:
 *   - everyone signed in with state, reason and time; calls at risk first, with the reason in words; the filters;
 *   - switched off: said on the page, and a click explains instead of asking the server;
 *   - an administrator switches it on (the agent is told by default, the warning shows when that is taken away);
 *   - Listen, Whisper and Leave call post what they say; the bar shows the state, also during a card payment;
 *   - a supervisor cannot change the settings; "Who listened" lists the sessions; the wallboard's call window has the
 *     same buttons;
 *   - the agent's desktop shows who is on the call in English and Arabic, and Away asks for a reason and sends it;
 *   - axe (WCAG 2.1 A/AA), light and dark, 320/768/1440 px; no page errors.
 *
 *   npm run build && npx tsx e2e/live-team.e2e.ts      SHOT=<folder>: pictures for review
 */
import { createServer, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const DIST = join(resolve(import.meta.dirname, ".."), "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const ME = "00000000-0000-4000-8000-000000000001";
const C1 = "0193a1f2-0000-7000-8000-0000000000c1";
const C2 = "0193a1f2-0000-7000-8000-0000000000c2";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

type Who = "admin" | "supervisor" | "agent";
let who: Who = "admin";
const session = () => ({
  user: { id: ME, tenant_id: TID, email: "x@northwind.demo", display_name: who === "agent" ? "Adel Haddad" : "Sara Supervisor", roles: who === "admin" ? ["tenant_admin", "supervisor"] : [who], sip_subscriber_id: "x", extension: who === "agent" ? "1001" : "2101" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: false }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const ago = (s: number) => Date.now() - s * 1000;
const agent = (extension: string, name: string, state: string, seconds: number, x: Record<string, unknown> = {}) => ({ extension, name, state, since: ago(seconds), call_uuid: null, handled: 3, talk_seconds: 600, simulated_human: false, ...x });
const call = (id: string, ext: string, name: string, seconds: number, x: Record<string, unknown> = {}) => ({
  call_uuid: id, caller_id_number: "+971500000001", caller_name: name, queue: "Support", queue_id: "q1", language: "en", direction: "inbound", state: "talking", agent_extension: ext,
  started_at: ago(seconds + 20), queued_at: ago(seconds + 18), answered_at: ago(seconds), ended_at: null, sentiment: null, topic: null, ...x,
});
let monitors: Array<Record<string, unknown>> = [];
let agentState: Record<string, unknown> = { state: "available", reason: null };
const snapshot = () => ({
  simulated: false, server_time: Date.now(), alerts: [], monitors, queues: [],
  calls: who === "agent" ? (monitors.length ? [call(C1, "1001", "Layla Mansour", 95)] : []) : [call(C1, "1001", "Layla Mansour", 95, { sentiment: -0.7 }), call(C2, "1002", "Direct Caller", 900, { queue: null, queue_id: null })],
  agents: who === "agent" ? [agent("1001", "Adel Haddad", monitors.length ? "busy" : String(agentState.state), 95, { call_uuid: monitors.length ? C1 : null, reason: agentState.reason })] : [
    agent("1001", "Adel Haddad", "busy", 95, { call_uuid: C1 }), agent("1002", "Dana Khoury", "busy", 900, { call_uuid: C2 }), agent("1003", "Hadi Nasser", "away", 1200, { reason: "prayer" }),
    agent("1004", "Mona Saleh", "away", 60, { reason: "lunch" }), agent("1005", "Omar Khalid", "available", 300), agent("1006", "Rami Aziz", "offline", 300)],
});
const DEFAULTS = { enabled: false, who: "supervisors", modes: ["listen", "whisper", "barge"], notify_agent: true, include_direct_calls: false, long_call_seconds: 600, long_away_seconds: 900, long_wrap_seconds: 180 };
let settings: Record<string, unknown> = { ...DEFAULTS };
const rule = () => ({ ...settings, defaults: false, simulated: false, can_change: who === "admin", me: { allowed: settings.enabled === true, reason: settings.enabled ? null : "off", session: monitors[0] ?? null } });
const posted: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
const streams = new Set<ServerResponse>();
const push = (type: string, data: unknown) => {
  const env = { specversion: "1.0", id: crypto.randomUUID(), source: "service/web-admin", type, time: new Date().toISOString(), tenantid: TID, datacontenttype: "application/json", data };
  for (const s of streams) s.write(`data: ${JSON.stringify(env)}\n\n`);
};
const monitor = (x: Record<string, unknown>) => {
  const m = { id: "m1", call_id: C1, mode: "listen", state: "ringing", supervisor_user_id: ME, supervisor_name: "Sara Supervisor", agent_extension: "1001", agent_notified: true, since: Date.now(), ...monitors[0], ...x };
  monitors = m.state === "ended" ? [] : [m];
  push("zc.monitor.updated", m);
  return m;
};

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
      const body = (f: (b: Record<string, unknown>) => void) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { const v = JSON.parse(b || "{}"); posted.push({ path: path.replace(`/api/v1/tenants/${TID}`, ""), method: req.method ?? "", body: v }); f(v); }); };
      const lm = `/api/v1/tenants/${TID}/live/monitor`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [] });
      if (path === `${lm}/settings`) return req.method === "PUT" ? body((b) => { settings = { ...settings, ...b }; json(200, rule()); }) : json(200, rule());
      // Slow on purpose: the dialog opens before its rows arrive.
      if (path === `${lm}/sessions`) return void setTimeout(() => json(200, { days: 30, everyone: who === "admin", items: [
        { id: "s1", supervisor_name: "Sara Supervisor", agent_name: "Adel Haddad", agent_extension: "1001", queue_name: "Support", modes_used: ["listen", "whisper"], agent_notified: true, simulated: false, state: "ended", started_at: new Date(ago(3600)).toISOString(), joined_at: new Date(ago(3590)).toISOString(), seconds: 184, end_reason: "stopped" },
        { id: "s2", supervisor_name: "Omar Lead", agent_name: null, agent_extension: "1002", queue_name: null, modes_used: ["listen"], agent_notified: true, simulated: false, state: "ended", started_at: new Date(ago(7200)).toISOString(), joined_at: null, seconds: null, end_reason: "unregistered" }] }), 1500);
      if (path === `${lm}/stop`) return body(() => { monitor({ state: "ended" }); json(200, { ok: true }); });
      if (path === lm) return body((b) => json(202, monitor(monitors.length ? { mode: b.mode } : { mode: b.mode, state: "ringing" })));
      if (path === `/api/v1/tenants/${TID}/agent/control`) return body((b) => {
        agentState = { state: b.state, reason: b.reason ?? null };
        push("zc.agent.state_changed", { extension: "1001", display_name: "Adel Haddad", state: b.state, reason: b.reason ?? null });
        json(202, { accepted: true, extension: "1001" });
      });
      if (path.startsWith(`/api/v1/tenants/${TID}/live/calls/`)) return json(200, { call: null, transcript: [], suggestions: [], detected: [], brief: null });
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
const text = async (l: import("playwright").Locator) => (await l.innerText({ timeout: 4000 }).catch(() => "")).replace(/\s+/g, " ");
const until = async (f: () => boolean | Promise<boolean>) => { for (let i = 0; i < 40; i++) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

const { url, close } = await serve();
const browser = await chromium.launch();
const open = async (path: string, width = 1440, theme: "light" | "dark" = "light", dsf = 1) => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: dsf, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } }, theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + path);
  return { ctx, page, errors };
};
const shot = async (page: Page, name: string) => { if (process.env.SHOT) await page.screenshot({ path: join(process.env.SHOT, `${name}.png`), fullPage: true }); };

try {
  {
    who = "admin"; settings = { ...DEFAULTS }; monitors = [];
    const { ctx, page, errors } = await open("/live-team");
    const row = (e: string) => page.getByTestId(`agent-${e}`);
    await row("1001").waitFor({ timeout: 8000 });
    const order = await page.locator("tbody tr").evaluateAll((x) => x.map((r) => r.getAttribute("data-testid")));
    check(order.join() === "agent-1001,agent-1002,agent-1003,agent-1004,agent-1005", "calls at risk first, then long ones, and nobody who is signed out", order);
    check(/very negative/.test(await text(row("1001"))) && /Long call: over 10 min/.test(await text(row("1002"))) && /Away: at prayer/.test(await text(row("1003"))) && /Away for over 15 min/.test(await text(row("1003"))), "why each one needs attention, and the away reason in words", [await text(row("1001")), await text(row("1003"))]);
    check(/for 1:\d\d/.test(await text(row("1001"))) && !(await row("1005").getByRole("button").count()), "time in state; no buttons without a call", await text(row("1001")));
    check(await page.getByRole("link", { name: "Live team" }).first().isVisible().catch(() => false), "Live team is in the menu");
    check(/switched off. You can switch it on in Settings/.test(await text(page.getByTestId("monitor-off"))), "says that listening is switched off");
    posted.length = 0;
    await row("1001").getByRole("button", { name: "Listen: Adel Haddad" }).click({ force: true });
    await page.waitForTimeout(300);
    check(posted.length === 0, "a click while it is off asks the server for nothing", posted);
    await page.getByRole("radio", { name: /Needs attention \(3\)/ }).click();
    check((await page.locator("tbody tr").count()) === 3, "the filter keeps those who need attention");
    await page.getByRole("radio", { name: /Everyone/ }).click();
    await page.getByLabel("Find an agent").fill("mona");
    check((await page.locator("tbody tr").count()) === 1, "find by name");
    await page.getByLabel("Find an agent").fill("");

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dlg = page.getByRole("dialog");
    await dlg.waitFor();
    check(await dlg.getByLabel(/^Tell the agent/).getAttribute("aria-checked") === "true" && await dlg.getByLabel(/^Include direct calls/).getAttribute("aria-checked") === "false", "by default the agent is told and direct calls are left out");
    await dlg.getByLabel(/^Allow listening/).click();
    await dlg.getByLabel(/^Tell the agent/).click();
    check(/Check your local rules/.test(await text(dlg)), "a warning when the agent is not told");
    await dlg.getByLabel(/^Tell the agent/).click();
    await dlg.getByLabel("Away", { exact: true }).fill("x");
    check(await dlg.getByRole("button", { name: "Save" }).isDisabled(), "a bad number cannot be saved");
    await dlg.getByLabel("Away", { exact: true }).fill("30");
    await shot(page, "settings");
    await dlg.getByRole("button", { name: "Save" }).click();
    await until(() => posted.length > 0);
    check(posted[0]?.method === "PUT" && posted[0].body.enabled === true && posted[0].body.notify_agent === true && posted[0].body.long_away_seconds === 1800, "saves the settings", posted[0]);
    check(await until(async () => !(await page.getByTestId("monitor-off").count())), "the page says at once that it is on");
    check(!/Away for over/.test(await text(row("1003"))), "the new limit is used at once", await text(row("1003")));

    posted.length = 0;
    await row("1002").getByRole("button", { name: "Listen: Dana Khoury" }).click({ force: true });
    await page.waitForTimeout(200);
    check(posted.length === 0, "a direct call is not offered while the company leaves those out");
    await row("1001").getByRole("button", { name: "Listen: Adel Haddad" }).click();
    const bar = page.getByTestId("session-bar");
    await bar.waitFor({ timeout: 4000 }).catch(() => {});
    check(JSON.stringify(posted[0]) === JSON.stringify({ path: "/live/monitor", method: "POST", body: { call_uuid: C1, mode: "listen" } }) && /Your phone is ringing/.test(await text(bar)), "one click asks to listen, and says to answer the phone", [posted[0], await text(bar)]);
    monitor({ state: "active" });
    check(await until(async () => /Listening: Adel Haddad Hear the call. Nobody hears you. The agent is told/.test(await text(bar))), "the bar says what everyone hears", await text(bar));
    await bar.getByRole("button", { name: "Whisper" }).click();
    check(await until(async () => /Whispering: Adel Haddad/.test(await text(bar))), "whisper with one more click", await text(bar));
    await shot(page, "live-team");
    monitor({ state: "paused" });
    check(await until(async () => /paying by card/.test(await text(bar))), "silence during a card payment is explained");
    await bar.getByRole("button", { name: "Leave call" }).click();
    check(await until(async () => !(await bar.count())) && posted.at(-1)?.path === "/live/monitor/stop", "Leave call ends it", posted.at(-1));
    monitor({ id: "m2", state: "active", supervisor_user_id: "someone-else", supervisor_name: "Omar Lead", mode: "barge" });
    check(await until(async () => /Omar Lead is on this call \(barge\)/.test(await text(row("1001")))) && !(await bar.count()), "a colleague on the call is shown", await text(row("1001")));
    monitor({ state: "ended" });

    await page.getByRole("button", { name: "Who listened" }).click();
    const log = page.getByRole("dialog").getByRole("listitem");
    check(await until(async () => await log.count() === 2), "the sessions appear when a slow answer arrives", await text(page.getByRole("dialog")));
    const [joined, failed] = [await text(log.nth(0)), await text(log.nth(1))];
    check(/Sara Supervisor was on Adel Haddad's call Support · Listen, Whisper · agent told/.test(joined) && / · 3:04 /.test(joined), "who listened to whom, how, how long", joined);
    check(/Omar Lead tried to join extension 1002's call Listen/.test(failed) && /Phone not connected/.test(failed), "and why someone could not join", failed);
    await page.keyboard.press("Escape");

    await page.goto(url + "/wallboard");
    await page.getByRole("button", { name: "Monitor call with Adel Haddad" }).click({ timeout: 8000 }).catch(() => {});
    posted.length = 0;
    await page.getByRole("dialog").getByRole("button", { name: "Whisper" }).click({ timeout: 4000 }).catch(() => {});
    check(await until(() => posted.some((p) => p.path === "/live/monitor" && p.body.mode === "whisper")), "the wallboard's call window joins too", posted);
    monitor({ state: "ended" });
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
  {
    who = "supervisor"; monitors = [];
    const { ctx, page, errors } = await open("/live-team");
    await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 8000 });
    const dlg = page.getByRole("dialog");
    check(/Set by your administrators/.test(await text(dlg)) && !(await dlg.getByRole("button", { name: "Save" }).count()) && await dlg.getByLabel(/^Allow listening/).isDisabled(), "a supervisor reads the settings but cannot change them");
    check(errors.length === 0, "no page errors for a supervisor", errors);
    await ctx.close();
  }
  {
    who = "agent"; monitors = []; agentState = { state: "available", reason: null }; posted.length = 0;
    const { ctx, page, errors } = await open("/agent");
    await page.getByTestId("go-away").click({ timeout: 8000 });
    check(/Why are you away\?/i.test(await text(page.getByRole("menu"))) && /Prayer صلاة/.test(await text(page.getByRole("menu"))), "Away asks why, in English and Arabic", await text(page.getByRole("menu")));
    await shot(page, "away-reasons");
    await page.getByRole("menuitem", { name: /Prayer/ }).click();
    check(await until(() => posted.length > 0) && posted[0]!.body.state === "away" && posted[0]!.body.reason === "prayer", "and sends the reason", posted[0]);
    check(await until(async () => /Away: at prayer/.test(await text(page.locator("main")))), "the desktop shows it");
    check(await page.getByRole("link", { name: "Live team" }).count() === 0, "agents have no Live team");
    await ctx.close();
    monitor({ id: "m3", state: "active", mode: "listen" });
    const b = await open("/agent");
    const note = b.page.getByTestId("monitor-notice");
    await note.waitFor({ timeout: 8000 }).catch(() => {});
    check(/Sara Supervisor is listening to this call/.test(await text(note)) && /يستمع إلى هذه المكالمة/.test(await text(note)), "the agent is told who is listening, in both languages", await text(note));
    await shot(b.page, "agent-notice");
    monitor({ mode: "barge" });
    check(await until(async () => /has joined this call/.test(await text(note))), "and when they join in");
    monitor({ state: "ended" });
    check(await until(async () => !(await note.count())), "the notice goes when they leave");
    check(errors.length + b.errors.length === 0, "no page errors for an agent", [...errors, ...b.errors]);
    await b.ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    await Promise.all([320, 768, 1440].map(async (width) => {
      who = "admin"; settings = { ...DEFAULTS, enabled: true };
      monitors = [{ id: "m1", call_id: C1, mode: "listen", state: "active", supervisor_user_id: ME, supervisor_name: "Sara Supervisor", agent_extension: "1001", agent_notified: true, since: Date.now() }];
      const { ctx, page } = await open("/live-team", width, theme);
      await page.getByTestId("session-bar").waitFor({ timeout: 8000 });
      const run = async (what: string) => {
        await page.waitForTimeout(300);
        await page.addScriptTag({ content: AXE });
        const v = await page.evaluate(async () => {
          const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } }).axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
          return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`);
        });
        check(v.length === 0, `axe ${theme} ${width}px ${what}: no violations`, v);
      };
      await run("live team");
      if (width === 320) check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${theme} ${width}px: the page does not scroll sideways`);
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("dialog").waitFor();
      await run("settings");
      await ctx.close();
    }));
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
