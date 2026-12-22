/**
 * Several calls at once on the browser phone, end to end: the real console (API + built web app) and four
 * Chromium browsers with fake microphones, each registered as its own extension through a tiny
 * SIP-over-WebSocket relay (e2e/sip-relay.ts). Bob is the receptionist. Checks call waiting (beside the call,
 * hold and answer, resume, decline, turned off), a call that goes on after the page is refreshed, asking a
 * colleague before a transfer (REFER with the right Replaces), a transfer without asking, a conference in which
 * everybody hears everybody, and parking. The phone system's part (pbx-control) is stubbed on the bus.
 *
 *   npm run build && TEST_PG_ADMIN_URL=... npx tsx e2e/multi-call.e2e.ts
 *
 * SHOTS=<dir> saves screenshots there. The real path (Kamailio, RTPEngine, FreeSWITCH) is checked by
 * tests/webrtc/multi_call.mjs on the telephony stack.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import type { Browser, BrowserContext, Page } from "playwright";
import { buildApp } from "../server/src/app.js";
import { loadConfig } from "../server/src/config.js";
import { Db } from "../server/src/lib/db.js";
import { MemorySessions } from "../server/src/auth/sessions.js";
import { TokenIssuer } from "../server/src/auth/jwt.js";
import { Bus } from "../server/src/events/bus.js";
import { LiveHub } from "../server/src/live/hub.js";
import { bootstrapAdmin, freshDatabase } from "../server/test/helpers.js";
import { SipRelay } from "./sip-relay.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const APP_PORT = Number(process.env.E2E_PORT ?? 8099);
const SIP_PORT = Number(process.env.E2E_SIP_PORT ?? 8098);
const SHOTS = process.env.SHOTS ?? "";
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const PASSWORD = "Multi-Passw0rd!";
const PEOPLE = [["alice", "1001", "Alice Caller"], ["bob", "1002", "Bob Reception"], ["carol", "1003", "Carol Sales"], ["dana", "1004", "Dana Support"]] as const;

let step = 0;
function ok(cond: unknown, what: string): asserts cond {
  step++;
  if (!cond) throw new Error(`check ${step} failed: ${what}`);
  console.log(`  ok ${step} - ${what}`);
}
async function eventually<T>(what: string, fn: () => Promise<T> | T, timeout = 15_000): Promise<T> {
  const until = Date.now() + timeout;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) {
        ok(true, what);
        return v;
      }
    } catch (e) {
      last = e;
    }
    if (Date.now() > until) throw new Error(`timed out: ${what}${last ? ` (${(last as Error).message})` : ""}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`) });
}
async function axe(page: Page, what: string) {
  await page.waitForTimeout(300); // let color transitions finish
  await page.evaluate(AXE); // not a script tag: the console's content security policy refuses those
  const found = await page.evaluate(async () => {
    const r = await (window as never as { axe: { run(c: unknown, o: unknown): Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } }).axe
      .run(".zc-call-panel", { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
    return r.violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 160)}`);
  });
  ok(!found.length, `${what} passes axe${found.length ? ` (${found.join("; ")})` : ""}`);
}

async function signedIn(browser: Browser, who: string): Promise<BrowserContext> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, permissions: ["microphone"] });
  ctx.on("page", (p) => p.on("pageerror", (e) => console.log(`  [${who} page error] ${e.message}`)));
  // Remember the page's connections, to measure what each person hears.
  await ctx.addInitScript(() => {
    const w = window as unknown as { pcs: RTCPeerConnection[]; RTCPeerConnection: typeof RTCPeerConnection };
    w.pcs = [];
    w.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(c?: RTCConfiguration) { super(c); w.pcs.push(this); }
    };
  });
  const r = await ctx.request.post(`${ORIGIN}/api/v1/auth/login`, { data: { email: `${who}@acme.test`, password: PASSWORD }, headers: { "x-requested-with": "zenconnect" } });
  if (!r.ok()) throw new Error(`login ${who}: ${r.status()}`);
  return ctx;
}

/** Sound energy that arrives over 1.5 seconds on the page's open calls (0: silence). */
const hears = (page: Page) => page.evaluate(async () => {
  const energy = [0, 0];
  for (const i of [0, 1]) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    for (const pc of (window as unknown as { pcs: RTCPeerConnection[] }).pcs) {
      if (pc.connectionState === "closed") continue;
      (await pc.getStats()).forEach((s) => { if (s.type === "inbound-rtp" && s.kind === "audio") energy[i]! += s.totalAudioEnergy ?? 0; });
    }
  }
  return energy[1]! - energy[0]!;
});

const front = (p: Page) => p.getByTestId("call-panel");
const status = (p: Page) => p.getByTestId("in-call").getByRole("status").first();
const button = (p: Page, name: string) => front(p).getByRole("button", { name, exact: true });

async function ready(page: Page, name: string) {
  const card = page.getByTestId("person-card").filter({ hasText: name });
  await card.waitFor();
  const until = Date.now() + 20_000;
  while (!(await card.locator("[data-dir-call]").isEnabled())) {
    if (Date.now() > until) throw new Error(`the phone is not ready to call ${name}`);
    await page.waitForTimeout(100);
  }
  return card.locator("[data-dir-call]");
}
const call = async (page: Page, name: string) => (await ready(page, name)).click();
async function idle(...pages: Page[]) {
  for (const p of pages) await p.waitForFunction(() => !document.querySelector(".zc-call-panel"), undefined, { timeout: 15_000 });
}

async function main() {
  const relay = new SipRelay();
  await relay.listen(SIP_PORT);
  const dbi = await freshDatabase();
  const cfg = loadConfig({
    NODE_ENV: "test", PGHOST: process.env.TEST_PGHOST ?? dbi.host, PGPORT: String(dbi.port), POSTGRES_DB: dbi.name,
    ZC_DEPLOYMENT: "multi", APP_DB_USER: "zen_app", APP_DB_PASSWORD: "test-app-pass", WEB_ROOT: resolve(import.meta.dirname, "../dist/web"),
    SIP_WSS_URL: `ws://127.0.0.1:${SIP_PORT}`,
  });
  const db = new Db(cfg.db);
  const { issuer } = await TokenIssuer.create(null);
  const bus = await Bus.create(null);
  // pbx-control's part: what the page asked for, and one parked call.
  const asked: Array<{ cmd: string; data: Record<string, any> }> = [];
  let parked: Array<Record<string, unknown>> = [];
  Object.defineProperty(bus, "hasNats", { get: () => true });
  (bus as any).request = async (subject: string, env: { data: Record<string, any> }) => {
    const cmd = subject.split(".cmd.")[1]!;
    if (cmd === "parked") return { ok: true, enabled: true, calls: parked };
    if (cmd !== "park" && cmd !== "phone_calls") throw new Error("not in this test");
    asked.push({ cmd, data: env.data });
    if (cmd === "park") parked = [{ slot: "7001", code: "7001", number: env.data.peer, name: env.data.peer_name, parked_at: Math.floor(Date.now() / 1000), parked_by: env.data.extension }];
    return { ok: true, slot: "7001", code: "7001", calls: 1 };
  };
  const live = new LiveHub(bus, db, { simulate: false });
  const app = await buildApp({ cfg, db, sessions: new MemorySessions(3600), issuer, bus, live });
  app.log.level = "warn";
  await app.listen({ port: APP_PORT, host: "127.0.0.1" });
  let browser: Browser | null = null;
  try {
    const creds = await bootstrapAdmin(db);
    const headers = { "content-type": "application/json", "x-requested-with": "zenconnect" };
    const root = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: "POST", headers, body: JSON.stringify(creds) });
    const cookie = root.headers.get("set-cookie")!.split(";")[0]!;
    const adm = async (path: string, body: unknown) => {
      const r = await fetch(`${ORIGIN}/api/v1${path}`, { method: "POST", headers: { cookie, ...headers }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return r.json() as Promise<Record<string, any>>;
    };
    const acme = (await adm("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).id as string;
    for (const [who, ext, name] of PEOPLE) {
      const { id } = await adm(`/tenants/${acme}/extensions`, { extension: ext, display_name: name });
      await adm(`/tenants/${acme}/users`, { email: `${who}@acme.test`, display_name: name, roles: ["agent"], password: PASSWORD, sip_subscriber_id: id });
    }

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns"],
    });
    const pages = [];
    for (const [who] of PEOPLE) pages.push(await (await signedIn(browser, who)).newPage());
    const [alice, bob, carol, dana] = pages as [Page, Page, Page, Page];
    await Promise.all(pages.map((p) => p.goto(`${ORIGIN}/acme/phone`)));
    for (const p of pages) await ready(p, p === bob ? "Alice Caller" : "Bob Reception");
    const answer = (p: Page) => p.getByTestId("popup-answer").click({ timeout: 15_000 });

    console.log("call waiting");
    await call(alice, "Bob Reception");
    await answer(bob);
    await eventually("Bob talks to Alice", async () => (await status(bob).textContent())?.includes("In call"));
    await call(carol, "Bob Reception");
    const waiting = bob.getByTestId("waiting-call");
    await eventually("Carol shows as waiting beside the call", async () => (await waiting.textContent())?.includes("Carol Sales"));
    ok((await status(bob).textContent())?.includes("In call"), "the call with Alice goes on");
    await axe(bob, "the call screen with a waiting caller");
    await shot(bob, "1-call-waiting");
    await waiting.getByTestId("waiting-answer").click();
    await eventually("Bob talks to Carol", async () => (await front(bob).textContent())?.includes("In call") && (await bob.getByTestId("in-call").getByText("Carol Sales").first().isVisible()));
    const other = bob.getByTestId("other-call");
    await eventually("Alice waits on hold", async () => /Alice Caller.*On hold/s.test((await other.textContent()) ?? ""));
    await eventually("Alice's phone says so", async () => (await status(alice).textContent())?.includes("On hold by other party"));
    ok((await hears(carol)) > 0, "Carol hears Bob");
    await shot(bob, "2-one-on-hold");
    await other.getByRole("button", { name: "Resume the call with Alice Caller" }).click();
    await eventually("Bob is back with Alice and Carol is on hold", async () => /Carol Sales.*On hold/s.test((await other.textContent()) ?? "") && (await status(alice).textContent())?.includes("In call"));

    console.log("a third caller, declined");
    await call(dana, "Bob Reception");
    await waiting.getByTestId("waiting-decline").click();
    await idle(dana);
    ok((await other.count()) === 1, "Dana is gone and the two calls stay");

    console.log("refresh the page during both calls");
    const invites = relay.log.length;
    const calls = [...relay.dialogs.keys()];
    await bob.reload();
    await eventually("Bob is still talking to Alice after the refresh", async () => (await status(bob).textContent())?.includes("In call") && (await bob.getByTestId("in-call").getByText("Alice Caller").first().isVisible()));
    await eventually("and Carol is still on hold", async () => /Carol Sales.*On hold/s.test((await other.textContent()) ?? ""));
    ok(!relay.log.slice(invites).some((l) => l.startsWith("BYE")), "no call was hung up");
    ok(relay.dialogs.size === calls.length, "and no new call was made");
    await eventually("Alice hears Bob again", async () => (await hears(alice)) > 0);
    ok((await hears(bob)) > 0, "and Bob hears Alice");
    const [left, back] = asked.filter((a) => a.cmd === "phone_calls").map((a) => a.data);
    ok(left?.action === "leaving" && back?.action === "back" && left.extension === "1002" && back.at > left.at, "the phone system was told that the page left and came back");
    ok(JSON.stringify([...left.sip_call_ids].sort()) === JSON.stringify([...back.sip_call_ids].sort()) && left.sip_call_ids.length === 2, "for both calls");
    await bob.reload();
    await eventually("a second refresh keeps them too", async () => (await status(bob).textContent())?.includes("In call") && (await other.count()) === 1);
    await eventually("Alice hears Bob after that as well", async () => (await hears(alice)) > 0);

    console.log("conference");
    await bob.getByTestId("call-merge").click();
    await eventually("Bob's phone shows a conference of three", async () => /Alice Caller.*Carol Sales|Carol Sales.*Alice Caller/.test((await bob.getByTestId("conference-people").textContent()) ?? ""));
    await eventually("Carol is not on hold any more", async () => (await status(carol).textContent())?.includes("In call"));
    await axe(bob, "the conference screen");
    await shot(bob, "3-conference");
    await button(bob, "Mute").click();
    await button(alice, "Mute").click();
    await eventually("Alice hears Carol through Bob's muted phone", async () => (await hears(alice)) > 0);
    await button(carol, "Mute").click();
    await eventually("with everybody muted there is silence", async () => (await hears(alice)) < 1e-6 && (await hears(carol)) < 1e-6);
    await button(alice, "Unmute").click();
    await eventually("Carol hears Alice", async () => (await hears(carol)) > 0);
    await button(bob, "Unmute").click();
    await button(alice, "Mute").click();
    await eventually("both hear Bob", async () => (await hears(carol)) > 0 && (await hears(alice)) > 0);
    await bob.getByTestId("conference-split").click();
    await eventually("splitting puts one of them on hold", async () => /On hold/.test((await other.textContent()) ?? ""));
    await button(alice, "Unmute").click();
    await button(carol, "Unmute").click().catch(() => {});
    await bob.getByTestId("phone-hangup").click();
    await eventually("the other call is still there, on hold", async () => (await status(bob).textContent())?.includes("On hold"));
    await button(bob, "Resume").click();
    await eventually("and goes on", async () => (await status(bob).textContent())?.includes("In call"));
    await bob.getByTestId("phone-hangup").click();
    await idle(alice, bob, carol);

    console.log("transfer after asking a colleague");
    await call(alice, "Bob Reception");
    await answer(bob);
    await eventually("Bob talks to Alice", async () => (await status(bob).textContent())?.includes("In call"));
    await bob.getByTestId("call-transfer").click();
    await bob.getByTestId("colleague-search").fill("car");
    const carolRow = bob.getByTestId("colleague-picker").locator('[data-ext="1003"]');
    await eventually("the colleague search finds Carol by name", () => carolRow.isVisible());
    await axe(bob, "the colleague search");
    await shot(bob, "4-transfer-search");
    await carolRow.getByRole("button", { name: "Ask first: Carol Sales" }).click();
    await answer(carol);
    const consult = bob.getByTestId("consult");
    await eventually("Bob asks Carol while Alice is on hold", async () => /Alice Caller.*on hold/s.test((await consult.textContent()) ?? "") && (await status(alice).textContent())?.includes("On hold"));
    await axe(bob, "the consult screen");
    await shot(bob, "5-ask-first");
    const [aliceCall, carolCall] = [...relay.dialogs.entries()].slice(-2);
    await consult.getByTestId("consult-complete").click();
    await idle(bob);
    const refer = relay.refers.at(-1)!;
    ok(refer.callId === aliceCall![0], "the transfer is asked on Alice's call");
    ok(refer.referTo.includes("sip:1003@acme.test") && refer.referTo.includes(`Replaces=${carolCall![0]}`), "to take the place of Bob in the call with Carol");
    ok(refer.referTo.includes(`to-tag=${carolCall![1].answerer}`) && refer.referTo.includes(`from-tag=${carolCall![1].caller}`), "with the tags as the phone system knows them");
    await idle(alice, carol);

    console.log("changing your mind");
    await call(alice, "Bob Reception");
    await answer(bob);
    await bob.getByTestId("call-transfer").click();
    await bob.getByTestId("colleague-search").fill("1003");
    await bob.getByTestId("colleague-search").press("Enter");
    await eventually("Enter asks the colleague first", () => carol.getByTestId("popup-answer").isVisible());
    await consult.getByTestId("consult-back").click();
    await idle(carol);
    await eventually("Bob is back with Alice, who is off hold", async () => (await status(bob).textContent())?.includes("In call") && (await status(alice).textContent())?.includes("In call"));

    console.log("transfer without asking");
    await bob.getByTestId("call-transfer").click();
    await bob.getByTestId("colleague-search").fill("dana");
    await bob.getByRole("button", { name: "Transfer to Dana Support now" }).click();
    await idle(bob);
    ok(relay.refers.at(-1)!.referTo.includes("sip:1004@acme.test") && !relay.refers.at(-1)!.referTo.includes("Replaces"), "Alice is sent to Dana");
    await idle(alice);

    console.log("park");
    await call(alice, "Bob Reception");
    await answer(bob);
    await eventually("Bob talks to Alice", async () => (await status(bob).textContent())?.includes("In call"));
    await bob.getByTestId("call-park").click();
    await eventually("Bob sees where the call is parked", () => bob.getByText("Alice Caller is parked at 7001").isVisible());
    const park = asked.at(-1)!;
    ok(park.cmd === "park" && park.data.sip_call_id === [...relay.dialogs.keys()].at(-1) && park.data.extension === "1002" && park.data.peer_name === "Alice Caller", "the phone system parks that call");
    await alice.getByTestId("phone-hangup").click();
    await idle(alice, bob);
    await dana.getByTestId("phone-dock").click();
    await eventually("Dana sees the parked call and can pick it up", async () => /7001.*Alice Caller.*by 1002/s.test((await dana.getByTestId("parked-calls").textContent()) ?? "") && (await dana.getByRole("button", { name: "Pick up the call parked at 7001" }).isEnabled()));
    await dana.waitForTimeout(300);
    await shot(dana, "6-parked-calls");
    await dana.getByRole("button", { name: "Pick up the call parked at 7001" }).click();
    await eventually("picking it up dials the code", () => relay.log.some((l) => l.startsWith("INVITE sip:7001@acme.test")));

    console.log("call waiting turned off");
    await bob.goto(`${ORIGIN}/acme/phone?tab=settings`);
    await bob.getByLabel("Call waiting").click();
    await call(alice, "Bob Reception");
    await answer(bob);
    await eventually("Bob talks to Alice", async () => (await status(bob).textContent())?.includes("In call"));
    await call(carol, "Bob Reception");
    await eventually("a second caller hears that Bob is busy", () => carol.getByText("Bob Reception is busy").isVisible());
    ok((await waiting.count()) === 0, "and Bob is not disturbed");
    await alice.getByTestId("phone-hangup").click();
    await idle(alice, bob, carol);

    console.log("the phone app on a phone");
    const qr = await (await dana.request.post(`${ORIGIN}/api/v1/phone-app/my-qr`, { data: {}, headers: { "x-requested-with": "zenconnect" } })).json() as { code: string };
    await dana.context().close();
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ["microphone"] });
    const app1 = await mobile.newPage();
    app1.on("pageerror", (e) => console.log(`  [phone app error] ${e.message}`));
    await app1.goto(`${ORIGIN}/phone/app/#pair=${qr.code}`);
    await app1.getByRole("button", { name: /connect/i }).first().click();
    await eventually("the phone app is ready", () => app1.getByRole("status").filter({ hasText: /ready/i }).first().isVisible(), 20_000);
    await call(alice, "Dana Support");
    await answer(app1);
    await call(carol, "Dana Support");
    await eventually("a second caller waits in the phone app too", async () => (await app1.getByTestId("waiting-call").textContent())?.includes("Carol Sales"));
    ok(await app1.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the call screen fits the phone");
    await shot(app1, "7-phone-app-waiting");
    await app1.getByTestId("waiting-answer").click();
    await eventually("and is answered while Alice holds", async () => (await status(app1).textContent())?.includes("In call") && /Alice Caller.*On hold/s.test((await app1.getByTestId("other-call").textContent()) ?? ""));
    await app1.reload();
    await eventually("both calls go on after the app is reloaded", async () => (await status(app1).textContent())?.includes("In call") && /Alice Caller.*On hold/s.test((await app1.getByTestId("other-call").textContent()) ?? ""));
    await app1.getByTestId("call-transfer").click();
    await app1.getByTestId("colleague-search").fill("bob");
    await eventually("the app finds colleagues to transfer to", () => app1.getByRole("button", { name: "Transfer to Bob Reception now" }).isVisible());
    await app1.getByRole("button", { name: "Transfer to Bob Reception now" }).scrollIntoViewIfNeeded();
    await shot(app1, "8-phone-app-transfer");

    console.log(`\nall ${step} checks passed`);
  } catch (e) {
    if (browser) for (const [i, c] of browser.contexts().entries()) for (const [j, p] of c.pages().entries()) await shot(p, `fail-${i}-${j}`).catch(() => {});
    console.log(relay.log.slice(-30).join("\n"));
    throw e;
  } finally {
    await browser?.close();
    await app.close();
    live.stop();
    await db.close();
    await dbi.drop();
    relay.close();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
