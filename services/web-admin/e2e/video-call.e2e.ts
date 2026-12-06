/**
 * One-to-one video on phone calls, end to end: the real console (API + built web app) and two Chromium
 * browsers with fake cameras, each registered as its own extension through a tiny SIP-over-WebSocket
 * relay (e2e/sip-relay.ts) instead of Kamailio/FreeSWITCH, so the browsers talk peer to peer. Checks
 * that an audio call switches to video both ways with re-INVITEs, that the camera turns off again,
 * and that a call placed with Video rings as a video call and shows both cameras.
 *
 *   npm run build && TEST_PG_ADMIN_URL=... npx tsx e2e/video-call.e2e.ts
 *
 * SHOTS=<dir> saves screenshots there. The phone system path (Kamailio, RTPEngine, FreeSWITCH) is
 * checked on the dev VM instead.
 */
import { mkdirSync } from "node:fs";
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

const APP_PORT = Number(process.env.E2E_PORT ?? 8099);
const SIP_PORT = Number(process.env.E2E_SIP_PORT ?? 8098);
const SHOTS = process.env.SHOTS ?? "";
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;

let step = 0;
function ok(cond: unknown, what: string): asserts cond {
  step++;
  if (!cond) throw new Error(`check ${step} failed: ${what}`);
  console.log(`  ok ${step} - ${what}`);
}
async function eventually<T>(what: string, fn: () => Promise<T>, timeout = 15_000): Promise<T> {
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
    await new Promise((r) => setTimeout(r, 250));
  }
}
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`) });
}

async function waitHttp(url: string, timeout = 60_000) {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      /* not yet */
    }
    if (Date.now() > until) throw new Error(`${url} did not start`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function watch(ctx: BrowserContext, who: string) {
  ctx.on("page", (p) => {
    p.on("pageerror", (e) => console.log(`  [${who} page error] ${e.message}\n${(e.stack ?? "").split("\n").slice(0, 6).join("\n")}`));
    p.on("console", (m) => { if (m.type() === "error") console.log(`  [${who} console] ${m.text().slice(0, 300)}`); });
  });
  return ctx;
}

async function signedIn(browser: Browser, email: string, password: string): Promise<BrowserContext> {
  const ctx = watch(await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["camera", "microphone"] }), email.split("@")[0]!);
  const r = await ctx.request.post(`${ORIGIN}/api/v1/auth/login`, { data: { email, password }, headers: { "x-requested-with": "zenconnect" } });
  if (!r.ok()) throw new Error(`login ${email}: ${r.status()}`);
  return ctx;
}

/** The <video> in the call window has frames. */
function videoPlaying(page: Page, testid: string) {
  return page.evaluate((id) => {
    const v = document.querySelector<HTMLVideoElement>(`[data-testid="${id}"]`);
    return !!v && v.videoWidth > 0 && !v.paused;
  }, testid);
}
const windowState = (page: Page, attr: "data-remote" | "data-local") => page.getByTestId("video-call").getAttribute(attr, { timeout: 1000 }).catch(() => null);

async function phoneReady(page: Page, name: string) {
  const card = page.getByTestId("person-card").filter({ hasText: name });
  await card.waitFor();
  await eventually(`${name}'s Call button is enabled (my browser phone registered)`, () => card.locator("[data-dir-call]").isEnabled(), 20_000);
  return card;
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
  const live = new LiveHub(bus, db, { simulate: false });
  const app = await buildApp({ cfg, db, sessions: new MemorySessions(3600), issuer, bus, live });
  app.log.level = "warn";
  await app.listen({ port: APP_PORT, host: "127.0.0.1" });
  let browser: Browser | null = null;
  try {
    const creds = await bootstrapAdmin(db);
    const root = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "zenconnect" }, body: JSON.stringify(creds) });
    const cookie = root.headers.get("set-cookie")!.split(";")[0]!;
    const adm = async (path: string, body: unknown) => {
      const r = await fetch(`${ORIGIN}/api/v1${path}`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-requested-with": "zenconnect" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return r.json() as Promise<Record<string, any>>;
    };
    const acme = (await adm("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).id as string;
    const e1 = (await adm(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Alice desk" })).id;
    const e2 = (await adm(`/tenants/${acme}/extensions`, { extension: "1002", display_name: "Bob desk" })).id;
    await adm(`/tenants/${acme}/users`, { email: "alice@acme.test", display_name: "Alice Caller", roles: ["agent"], password: "Video-Passw0rd!", sip_subscriber_id: e1 });
    await adm(`/tenants/${acme}/users`, { email: "bob@acme.test", display_name: "Bob Callee", roles: ["agent"], password: "Video-Passw0rd!", sip_subscriber_id: e2 });

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns"],
    });
    const aCtx = await signedIn(browser, "alice@acme.test", "Video-Passw0rd!");
    const bCtx = await signedIn(browser, "bob@acme.test", "Video-Passw0rd!");
    const alice = await aCtx.newPage();
    const bob = await bCtx.newPage();
    await Promise.all([alice.goto(`${ORIGIN}/acme/phone`), bob.goto(`${ORIGIN}/acme/phone`)]);
    const bobCard = await phoneReady(alice, "Bob Callee");
    await phoneReady(bob, "Alice Caller");

    // 1. An audio call: no video window.
    await bobCard.locator("[data-dir-call]").click();
    const popup = bob.getByTestId("incoming-call");
    await eventually("Bob's phone rings", () => popup.isVisible());
    ok(!(await popup.textContent())?.includes("video"), "an audio call rings as a normal call");
    await popup.getByTestId("popup-answer").click();
    await eventually("Alice is talking to Bob", () => alice.getByTestId("current-call").getByText("In call").isVisible());
    ok(!(await alice.getByTestId("video-call").isVisible()), "no video window on an audio call");

    // 2. Alice switches to video: a re-INVITE adds her camera; Bob sees it and is offered his own.
    await alice.getByTestId("call-video").click();
    await eventually("Alice's call window shows her own camera", () => videoPlaying(alice, "video-local"));
    await eventually("Bob's call window opens with Alice's video", async () => (await windowState(bob, "data-remote")) === "on" && videoPlaying(bob, "video-remote"));
    ok(relay.log.filter((l) => l.startsWith("INVITE")).some((l) => l.endsWith("+video")), "the switch went out as a re-INVITE with video");
    ok(await bob.getByTestId("video-turn-on").isVisible(), "Bob is offered to turn on his camera");
    await shot(bob, "v1-bob-sees-alice");

    // 3. Bob turns his camera on: video both ways.
    await bob.getByTestId("video-turn-on").click();
    await eventually("Alice sees Bob's video", async () => (await windowState(alice, "data-remote")) === "on" && videoPlaying(alice, "video-remote"));
    await eventually("Bob sees his own camera", () => videoPlaying(bob, "video-local"));
    await shot(alice, "v2-video-both-ways");

    // 4. Bob turns his camera off again: Alice's window shows that.
    await bob.getByTestId("video-call").hover();
    await bob.getByTestId("video-cam").click();
    await eventually("Alice sees Bob's camera go off", async () => (await windowState(alice, "data-remote")) === "off", 15_000);
    ok(await alice.getByTestId("video-call").getByText("camera is off").isVisible(), "Alice's window says Bob's camera is off");
    await alice.getByTestId("video-call").hover();
    await alice.getByTestId("video-hangup").click();
    await eventually("the call ends for both", async () => !(await alice.getByTestId("video-call").isVisible()) && !(await bob.getByTestId("video-call").isVisible()));

    // 5. Video from People rings as a video call; answering with video shows both cameras.
    await alice.getByTestId("phone-tab-people").click();
    const card = await phoneReady(alice, "Bob Callee");
    await card.getByTestId("person-video").click();
    await eventually("Bob's phone rings with a video call", async () => (await popup.isVisible()) && !!(await popup.textContent())?.includes("Incoming video call"));
    await shot(bob, "v3-incoming-video-call");
    await popup.getByTestId("popup-answer-video").click();
    await eventually("both see each other on a video call", async () => (await videoPlaying(alice, "video-remote")) && (await videoPlaying(bob, "video-remote")));
    await shot(alice, "v4-video-call");
    await alice.getByTestId("video-call").hover();
    await alice.getByTestId("video-hangup").click();
    await eventually("the video call ends", async () => !(await bob.getByTestId("video-call").isVisible()));
    console.log(`\nall ${step} checks passed`);
  } catch (e) {
    if (browser) for (const [i, c] of browser.contexts().entries()) for (const [j, p] of c.pages().entries()) await shot(p, `fail-${i}-${j}`).catch(() => {});
    console.log(relay.log.slice(-20).join("\n"));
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
