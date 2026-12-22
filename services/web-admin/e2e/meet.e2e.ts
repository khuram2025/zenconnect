/**
 * Meetings end-to-end: a real LiveKit server, the real console (API + built web app) on a throw-away
 * database, and three Chromium browsers with fake cameras and microphones (Alice the organizer, Bob a
 * colleague, Gail a guest without an account).
 *
 *   npm run build && TEST_PG_ADMIN_URL=... LIVEKIT_BIN=/path/to/livekit-server npx tsx e2e/meet.e2e.ts
 *
 * Without LIVEKIT_BIN it runs LiveKit with Docker (livekit/livekit-server, host network).
 * SHOTS=<dir> saves screenshots there. Exits non-zero on the first failed check.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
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

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");

const APP_PORT = Number(process.env.E2E_PORT ?? 8099);
const LK_PORT = 7880;
const KEY = "e2ekey";
// a throw-away key for this run only
const SECRET = randomBytes(24).toString("hex");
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

function startLiveKit(): ChildProcess {
  const yaml = [
    `port: ${LK_PORT}`,
    `bind_addresses: ["127.0.0.1"]`,
    `rtc:`,
    `  tcp_port: 7881`,
    `  udp_port: 7882`,
    `  use_external_ip: false`,
    `  node_ip: 127.0.0.1`,
    `keys:`,
    `  ${KEY}: ${SECRET}`,
    `webhook:`,
    `  api_key: ${KEY}`,
    `  urls: ["${ORIGIN}/api/v1/meetings/livekit/webhook"]`,
    `logging:`,
    `  level: warn`,
  ].join("\n");
  const file = resolve(process.env.TMPDIR ?? "/tmp", `zc-livekit-${process.pid}.yaml`);
  writeFileSync(file, yaml);
  const bin = process.env.LIVEKIT_BIN;
  const p = bin
    ? spawn(bin, ["--config", file], { stdio: ["ignore", "inherit", "inherit"] })
    : spawn("docker", ["run", "--rm", "--network", "host", "-v", `${file}:/lk.yaml:ro`, "livekit/livekit-server:v1.13", "--config", "/lk.yaml"], { stdio: ["ignore", "inherit", "inherit"] });
  return p;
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

async function remoteVideoPlaying(page: Page, identityPrefix: string) {
  return page.evaluate((prefix) => {
    const tile = [...document.querySelectorAll<HTMLElement>('[data-testid="meet-tile"]')].find((t) => t.dataset.identity?.startsWith(prefix) && t.dataset.kind === "camera");
    const v = tile?.querySelector("video");
    return !!v && v.videoWidth > 0 && !v.paused;
  }, identityPrefix);
}

async function main() {
  const lk = startLiveKit();
  const dbi = await freshDatabase();
  const cfg = loadConfig({
    NODE_ENV: "test", PGHOST: process.env.TEST_PGHOST ?? dbi.host, PGPORT: String(dbi.port), POSTGRES_DB: dbi.name,
    ZC_DEPLOYMENT: "multi", APP_DB_USER: "zen_app", APP_DB_PASSWORD: "test-app-pass", WEB_ROOT: resolve(import.meta.dirname, "../dist/web"),
    LIVEKIT_URL: `http://127.0.0.1:${LK_PORT}`, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, LIVEKIT_PUBLIC_URL: `ws://127.0.0.1:${LK_PORT}`,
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
    await waitHttp(`http://127.0.0.1:${LK_PORT}/`);
    console.log("LiveKit and the console are up");

    // Company, two colleagues (Alice has an extension), the organizer view.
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
    await adm(`/tenants/${acme}/users`, { email: "alice@acme.test", display_name: "Alice Organizer", roles: ["agent"], password: "Meet-Passw0rd!", sip_subscriber_id: e1 });
    await adm(`/tenants/${acme}/users`, { email: "bob@acme.test", display_name: "Bob Colleague", roles: ["agent"], password: "Meet-Passw0rd!", sip_subscriber_id: e2 });

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--auto-select-desktop-capture-source=Entire screen", "--autoplay-policy=no-user-gesture-required"],
    });
    const aCtx = await signedIn(browser, "alice@acme.test", "Meet-Passw0rd!");
    const bCtx = await signedIn(browser, "bob@acme.test", "Meet-Passw0rd!");
    const gCtx = watch(await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["camera", "microphone"] }), "guest");

    // Bob sits on his Phone page (the invitation rings there).
    const bob = await bCtx.newPage();
    await bob.goto(`${ORIGIN}/acme/phone`);
    await bob.getByRole("link", {name:"People", exact:true}).first().waitFor();

    // Alice: Open Meetings from the workspace and start a video meeting from People.
    const alice = await aCtx.newPage();
    await alice.goto(`${ORIGIN}/acme/phone`);
    await alice.getByRole("link", {name:"Meetings", exact:true}).first().click();
    await alice.getByTestId("meet-view").waitFor();
    ok(await alice.getByTestId("meet-now").isVisible(), "The Meet page includes Meet now");
    await shot(alice, "1-phone-meet-tab");
    await alice.getByRole("link", {name:"People", exact:true}).first().click();
    const card = alice.locator('[data-testid="person-card"], [data-testid="person-row"]').filter({ hasText: "Bob Colleague" });
    await card.waitFor();
    ok(await card.getByTestId("person-video").isVisible(), "each colleague has a Video button next to Call and Chat");
    await shot(alice, "2-people-video-button");
    const [created] = await Promise.all([
      alice.waitForResponse(r=>r.request().method()==="POST" && r.url().endsWith("/meetings")),
      card.getByTestId("person-video").click()
    ]);
    const {code}=await created.json();
    const aRoom=alice;
    ok(aCtx.pages().length===1,"The organizer stays in the workspace tab");
    await aRoom.getByTestId("meet-join-card").waitFor();
    await eventually("Alice sees her camera preview before joining", () => aRoom.evaluate(() => (document.querySelector('[data-testid="meet-preview"] video') as HTMLVideoElement | null)?.videoWidth ?? 0));
    await shot(aRoom, "3-prejoin");
    await aRoom.getByTestId("meet-join").click();
    await aRoom.getByTestId("meeting-room").waitFor();
    await eventually("Alice is connected", async () => (await aRoom.getByTestId("meeting-room").getAttribute("data-state")) === "connected");

    // Bob gets a ringing invitation and joins from it.
    const ring = bob.getByTestId("meeting-ring");
    await eventually("Bob's Phone page rings with the invitation", () => ring.isVisible());
    ok((await ring.textContent())?.includes("Alice Organizer is video calling you") || (await ring.textContent())?.includes("Alice Organizer"), "the invitation names Alice");
    await shot(bob, "4-ringing");
    await bob.getByTestId("ring-join").click();
    const bRoom=bob;
    ok(bCtx.pages().length===1,"The invitation stays in the workspace tab");
    await bRoom.getByTestId("meet-join").click();
    await bRoom.getByTestId("meeting-room").waitFor();

    await eventually("Alice receives Bob's camera video", () => remoteVideoPlaying(aRoom, "u:"), 20_000);
    await eventually("Bob receives Alice's camera video", async () => (await bRoom.locator('[data-testid="meet-tile"][data-video="on"]').count()) >= 2, 20_000);
    await eventually("both see two people", async () => (await aRoom.locator('[data-testid="meet-tile"][data-kind="camera"]').count()) === 2);
    await shot(aRoom, "5-two-people");

    // Chat, hand, reaction.
    await bRoom.getByTestId("meet-chat").click();
    await bRoom.getByTestId("meet-chat-input").fill("Hello from Bob");
    await bRoom.getByTestId("meet-chat-input").press("Enter");
    await aRoom.getByTestId("meet-chat").click();
    await eventually("Alice gets Bob's chat message", () => aRoom.getByTestId("meet-chat-list").getByText("Hello from Bob").isVisible());
    await bRoom.getByTestId("meet-hand").click();
    await eventually("Alice sees Bob's raised hand", () => aRoom.getByText("Hand raised").isVisible());
    await bRoom.getByTestId("meet-react").click();
    await bRoom.getByRole("button", { name: "React 👏" }).click();
    await eventually("Alice sees Bob's reaction", () => aRoom.getByText("👏").first().isVisible(), 5000);
    await shot(aRoom, "6-chat-hand-reaction");

    // Screen share from Alice: it takes the stage for Bob.
    await aRoom.getByTestId("meet-share").click();
    await eventually("Bob sees Alice's shared screen", async () => (await bRoom.locator('[data-testid="meet-tile"][data-kind="screen"][data-video="on"]').count()) === 1, 20_000);
    await shot(bRoom, "7-screen-share");
    await aRoom.getByTestId("meet-share").click();
    await eventually("screen share stops", async () => (await bRoom.locator('[data-testid="meet-tile"][data-kind="screen"]').count()) === 0);

    // A guest joins by link and waits in the lobby; Alice lets them in.
    const guest = await gCtx.newPage();
    await guest.goto(`${ORIGIN}/m/${code}`);
    await guest.getByTestId("guest-name").fill("Gail Guest");
    await guest.getByTestId("meet-join").click();
    await guest.getByTestId("meet-lobby-wait").waitFor();
    ok(true, "the guest waits in the lobby");
    await shot(guest, "8-guest-lobby");
    await aRoom.getByTestId("meet-people").click();
    await eventually("Alice sees Gail in the lobby", () => aRoom.getByTestId("meet-lobby").getByText("Gail Guest").isVisible());
    await shot(aRoom, "9-host-lobby");
    await aRoom.getByTestId("lobby-admit").click();
    await guest.getByTestId("meeting-room").waitFor({ timeout: 15_000 });
    await eventually("three people are in the meeting", async () => (await aRoom.locator('[data-testid="meet-tile"][data-kind="camera"]').count()) === 3, 20_000);
    await eventually("the guest receives video", async () => (await guest.locator('[data-testid="meet-tile"][data-video="on"]').count()) >= 3, 20_000);

    // Host mutes the guest.
    await eventually("the guest's microphone is on", () => guest.evaluate(() => document.querySelector('[data-testid="meet-mic"]')?.getAttribute("aria-label")?.startsWith("Mute") ?? false));
    const gRow = aRoom.getByTestId("meet-person").filter({ hasText: "Gail Guest" });
    await gRow.getByRole("button", { name: /Options for Gail/ }).click();
    await aRoom.getByRole("menuitem", { name: "Mute" }).click();
    await eventually("the host's mute reaches the guest", () => guest.evaluate(() => document.querySelector('[data-testid="meet-mic"]')?.getAttribute("aria-label")?.startsWith("Unmute") ?? false));
    await shot(aRoom, "10-three-people");

    // End for everyone.
    await aRoom.getByTestId("meet-leave").click();
    await aRoom.getByRole("menuitem", { name: "End meeting for everyone" }).click();
    await eventually("Bob is told the meeting ended", () => bRoom.getByTestId("meet-left").getByText("The meeting has ended").isVisible(), 15_000);
    await eventually("the guest leaves too", () => guest.getByTestId("meet-left").isVisible(), 15_000);

    // Past meetings show attendance.
    await alice.goto(`${ORIGIN}/acme/meet`);
    await alice.getByRole("button", { name: "Past" }).click();
    await alice.getByTestId("meet-row").first().locator("button").first().click();
    await eventually("attendance lists the three people", async () => (await alice.getByTestId("meet-attendance").locator("li").count()) >= 3);
    await shot(alice, "11-attendance");
    console.log(`\nall ${step} checks passed`);
  } catch (e) {
    if (browser) for (const [i, c] of browser.contexts().entries()) for (const [j, p] of c.pages().entries()) await shot(p, `fail-${i}-${j}`).catch(() => {});
    throw e;
  } finally {
    await browser?.close();
    await app.close();
    live.stop();
    await db.close();
    await dbi.drop();
    lk.kill("SIGTERM");
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
