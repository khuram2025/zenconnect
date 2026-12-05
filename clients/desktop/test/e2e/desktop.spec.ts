/**
 * End to end: the desktop app against a fake appliance (real console, real SIP digest auth and
 * WebSocket transport, real WebRTC media to a second phone). Covers first-run setup with the
 * appliance's own CA, sign-in, registration, ringing while minimised (ring window, notification,
 * taskbar flash), answering from the ring window, media both ways, hotkeys, tel: links handed
 * over by a second launch, missed-call badge and click-to-dial from the clipboard.
 *
 * Needs services/web-admin built (npm run build there) or WEB_DIST pointing at a built console.
 * ZC_E2E_EXECUTABLE runs the packaged app instead of the source build.
 */
import { test, expect, _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { build } from "esbuild";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeAppliance, ha1, SIP_DOMAIN, type FakeAppliance } from "../support/fake-appliance";
import { describeCert } from "../../src/main/trust";

const APP_DIR = resolve(__dirname, "../..");
const WEB_DIST = process.env.WEB_DIST ?? resolve(APP_DIR, "../../services/web-admin/dist/web");
const EXE = process.env.ZC_E2E_EXECUTABLE;
const ELECTRON = require("electron") as unknown as string;
/** ZC_E2E_SHOTS=<dir> saves screenshots of each screen for review. */
const SHOTS = process.env.ZC_E2E_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

let fake: FakeAppliance;
let app: ElectronApplication;
let peerApp: ElectronApplication;
let peer: Page;
let userData: string;
let baseEnv: Record<string, string>;

/** Reads the test hooks the main process exposes when ZC_TEST is set. */
const zc = <T,>(fn: (z: any) => T | Promise<T>): Promise<T> => app.evaluate(async (_e, src) => {
  const f = eval(`(${src})`);
  return f((globalThis as any).__zc);
}, fn.toString()) as Promise<T>;

const peerState = () => peer.evaluate(() => (window as any).peer.state());

async function consolePage(): Promise<Page> {
  await expect.poll(() => app.windows().find((w) => w.url().startsWith(fake.origin)) !== undefined, { timeout: 30_000 }).toBe(true);
  return app.windows().find((w) => w.url().startsWith(fake.origin))!;
}

test.describe.serial("ZenConnect desktop", () => {
  test.beforeAll(async () => {
    test.setTimeout(120_000);
    if (!existsSync(join(WEB_DIST, "index.html"))) throw new Error(`Build the console first: no ${WEB_DIST}/index.html`);
    const peerDir = mkdtempSync(join(tmpdir(), "zc-peer-"));
    await build({ entryPoints: [join(__dirname, "../support/peer/peer.ts")], bundle: true, outfile: join(peerDir, "peer.js"), format: "iife", platform: "browser", logLevel: "warning" });
    copyFileSync(join(__dirname, "../support/peer/peer.html"), join(peerDir, "peer.html"));
    fake = await startFakeAppliance({ webDist: WEB_DIST, peerDir });

    peerApp = await electron.launch({ executablePath: ELECTRON, args: [join(__dirname, "../support/peer/main.cjs")], env: { ...process.env, ZC_PEER_URL: `${fake.origin}/__peer/peer.html`, ZC_PEER_USER_DATA: mkdtempSync(join(tmpdir(), "zc-peerdata-")) } as Record<string, string> });
    peer = await peerApp.firstWindow();
    await peer.waitForFunction(() => !!(window as any).peer);
    await peer.evaluate(([h, d]) => (window as any).peer.start("1002", h, d), [ha1("1002", "peer-secret"), SIP_DOMAIN]);
    await expect.poll(() => fake.registered("1002")).toBe(true);

    userData = mkdtempSync(join(tmpdir(), "zc-desktop-"));
    baseEnv = { ...process.env, ZC_TEST: "1", ZC_USER_DATA: userData, ZC_FAKE_MEDIA: "1", ZC_LOG_STDOUT: "1", ZENCONNECT_POLICY: join(userData, "no-policy.json"), XDG_CONFIG_HOME: join(userData, "xdg") } as Record<string, string>;
    delete baseEnv.NODE_OPTIONS;
    app = await electron.launch(EXE ? { executablePath: EXE, args: [], env: baseEnv } : { executablePath: ELECTRON, args: [APP_DIR], env: baseEnv });
    app.process().stdout?.on("data", (d) => process.env.ZC_E2E_VERBOSE && process.stdout.write(`[desktop] ${d}`));
  });

  test.afterAll(async () => {
    await app?.close().catch(() => {});
    await peerApp?.close().catch(() => {});
    await fake?.close();
  });

  test("first run asks for the server and approves the appliance's own CA", async () => {
    const setup = await app.firstWindow();
    await expect(setup).toHaveTitle("Connect to ZenConnect");
    await shot(setup, "setup-address");
    await setup.fill("#addr", `127.0.0.1:${fake.port}`);
    await setup.click("#connect");
    await expect(setup.locator("#trust")).toBeVisible();
    // The fingerprint shown is the CA's, the one certs.sh prints on the appliance.
    await expect(setup.locator("#t-fp")).toHaveText(describeCert(fake.pki.caPem).sha256);
    await expect(setup.locator("#t-name")).toHaveText("ZenConnect Test CA");
    await shot(setup, "setup-approve-ca");
    await setup.click("#approve");
    const page = await consolePage();
    await expect(page.locator("input[type=email], input[name=email]").first()).toBeVisible();
    expect(await zc((z) => z.settings.serverUrl)).toBe(fake.origin);
    expect(await zc((z) => z.settings.caPems.length)).toBe(1);
  });

  test("signs in on the console and the phone registers", async () => {
    const page = await consolePage();
    await page.locator("input[type=email], input[name=email]").first().fill("dana@acme.local");
    await page.locator("input[type=password]").first().fill("desk-secret");
    await page.locator("button[type=submit]").first().click();
    await expect(page).toHaveURL(/\/t\/t1\/agent/);
    await expect.poll(() => zc((z) => z.phone.status), { timeout: 30_000 }).toBe("ready");
    expect(fake.registered("1001")).toBe(true);
    expect(fake.sipLog).toContain("REGISTER 1001");
    expect(await zc((z) => z.tray.statusLine)).toBe("Extension 1001 · Ready");
    expect(await zc((z) => z.signedIn)).toBe(true);
    await shot(page, "console-agent-desktop");
    if (process.platform === "linux") {
      // Start at sign-in is on by default: an XDG autostart entry that opens hidden in the tray.
      const entry = readFileSync(join(userData, "xdg", "autostart", "zenconnect.desktop"), "utf8");
      expect(entry).toMatch(/^Exec=".+" --hidden$/m);
    }
    // Every hotkey is registered with the system.
    const keys = await zc((z) => z.hotkeysRegistered());
    expect(keys.filter((k: [string, string, boolean]) => !k[2])).toEqual([]);
  });

  test("rings while minimised and answers from the ring window, with audio both ways", async () => {
    // Xvfb has no window manager to minimise into, so hide the window (same as closing to the tray).
    await zc((z) => z.hide());
    await peer.evaluate((d) => (window as any).peer.call("1001", d), SIP_DOMAIN);
    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("ringing");
    expect(await zc((z) => z.phone.call.peer)).toBe("1002");
    await expect.poll(() => zc((z) => z.ringOpen)).toBe(true);
    expect(await zc((z) => z.tray.icon)).toBe("ringing");
    const log = await zc((z) => z.log);
    expect(log.notifications.some((n: { title: string; body: string }) => n.title === "Incoming call" && n.body.includes("1002"))).toBe(true);
    expect(log.flashes).toBeGreaterThan(0);

    await expect.poll(() => app.windows().some((w) => w.url().endsWith("ring.html"))).toBe(true);
    const ring = app.windows().find((w) => w.url().endsWith("ring.html"))!;
    await expect(ring.locator("#name")).toHaveText("Omar Caller");
    await expect(ring.locator("#num")).toHaveText("1002");
    await shot(ring, "ring-window");
    await ring.click("#answer");

    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("talking");
    await expect.poll(async () => (await peerState()).call).toBe("talking");
    await expect.poll(() => zc((z) => z.ringOpen)).toBe(false);
    // Audio from the desktop's microphone reaches the other phone.
    await expect.poll(async () => (await peer.evaluate(() => (window as any).peer.stats()))?.packets ?? 0, { timeout: 15_000 }).toBeGreaterThan(50);
    expect((await peer.evaluate(() => (window as any).peer.stats())).codec).toMatch(/opus/i);
    // And the window came back to the front for the call.
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible() && !w.isMinimized() && w.getTitle() !== "Incoming call"))).toBe(true);
  });

  test("hotkeys mute and hang up", async () => {
    expect((await zc((z) => z.hotkey("mute"))).ok).toBe(true);
    await expect.poll(() => zc((z) => z.phone.call?.muted)).toBe(true);
    expect(await zc((z) => z.tray.statusLine)).toMatch(/muted/);
    await zc((z) => z.hotkey("mute"));
    await expect.poll(() => zc((z) => z.phone.call?.muted)).toBe(false);
    const ended = (await peerState()).ended;
    expect((await zc((z) => z.hotkey("hangup"))).ok).toBe(true);
    await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
    await expect.poll(async () => (await peerState()).ended).toBe(ended + 1);
    expect(fake.sipLog).toContain("BYE");
  });

  test("a tel: link opened by another app dials through the running app", async () => {
    const before = (await peerState()).ended;
    // What Windows/Linux do when a tel: link is clicked: start the app again with the link.
    // (Chromium refuses to run as root, as in some CI containers, without --no-sandbox.)
    const extra = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
    const second = spawn(EXE ?? ELECTRON, [...(EXE ? [] : [APP_DIR]), ...extra, "tel:1002"], { env: baseEnv, stdio: "ignore" });
    const code = await new Promise<number | null>((r) => second.on("exit", r));
    expect(code).toBe(0); // the second launch hands the link over and exits
    await expect.poll(async () => (await peerState()).call).toBe("incoming");
    expect(fake.sipLog).toContain("INVITE 1001->1002");
    await peer.evaluate(() => (window as any).peer.answer());
    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("talking");
    expect(await zc((z) => z.phone.call.direction)).toBe("outgoing");
    await peer.evaluate(() => (window as any).peer.hangup());
    await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
    await expect.poll(async () => (await peerState()).ended).toBe(before + 1);
  });

  test("a missed call shows on the tray and taskbar badge", async () => {
    await zc((z) => z.hide());
    await peer.evaluate((d) => (window as any).peer.call("1001", d), SIP_DOMAIN);
    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("ringing");
    await peer.evaluate(() => (window as any).peer.hangup());
    await expect.poll(() => zc((z) => z.phone.missed)).toBe(1);
    expect(await zc((z) => z.badge)).toBe(1);
    expect(await zc((z) => z.tray.statusLine)).toBe("Extension 1001 · Ready · 1 missed");
    expect(await zc((z) => z.ringOpen)).toBe(false);
  });

  test("calls the number on the clipboard", async () => {
    await app.evaluate(({ clipboard }) => clipboard.writeText("Please call Omar on 1002 after lunch"));
    expect((await zc((z) => z.hotkey("dialClipboard"))).ok).toBe(true);
    await expect.poll(async () => (await peerState()).call).toBe("incoming");
    await peer.evaluate(() => (window as any).peer.answer());
    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("talking");
    await zc((z) => z.hotkey("hangup"));
    await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
  });

  test("hotkeys can be changed, and bad ones are refused", async () => {
    const bad = await zc((z) => z.applySettings({ hotkeys: { answer: "A" } }));
    expect(bad.ok).toBe(false);
    const ok = await zc((z) => z.applySettings({ hotkeys: { answer: "CommandOrControl+Alt+F9" } }));
    expect(ok).toEqual({ ok: true, errors: [] });
    expect(await app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered("CommandOrControl+Alt+F9"))).toBe(true);
    expect(await app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered("CommandOrControl+Alt+A"))).toBe(false);
    if (SHOTS) {
      await zc((z) => z.openSettings());
      await expect.poll(() => app.windows().some((w) => w.url().endsWith("settings.html"))).toBe(true);
      const sw = app.windows().find((w) => w.url().endsWith("settings.html"))!;
      await expect(sw.locator("#key-answer")).toHaveValue("CommandOrControl+Alt+F9");
      await shot(sw, "settings");
      await sw.close();
    }
  });

  test("restarting the app goes straight to the console with the saved trust and session", async () => {
    await app.close();
    app = await electron.launch(EXE ? { executablePath: EXE, args: [], env: baseEnv } : { executablePath: ELECTRON, args: [APP_DIR], env: baseEnv });
    const page = await consolePage();
    await expect(page).toHaveURL(/\/t\/t1\/agent/);
    await expect.poll(() => zc((z) => z.phone.status), { timeout: 30_000 }).toBe("ready");
  });
});
