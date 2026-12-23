/**
 * End to end: the desktop app against a fake appliance (real console, real SIP digest auth and
 * WebSocket transport, real WebRTC media to a second phone). Covers first-run setup with the
 * appliance's own CA, sign-in, registration, ringing while minimised (ring window, notification,
 * taskbar flash), answering from the ring window, media both ways, hotkeys, tel: links handed
 * over by a second launch, missed-call badge and click-to-dial from the clipboard, and the Phone
 * page (directory click-to-call, voicemail, microphone test, call-center availability) and
 * signing in with company + extension.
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

/** Opens a page from the sidebar; below 1024 px the sidebar is behind "Open navigation". */
async function openPage(page: Page, name: string, url: RegExp): Promise<void> {
  const link = page.getByRole("link", { name: new RegExp(`^${name}(\\s*\\d+ new)?$`) }); // the count is part of the name
  if (!(await link.first().isVisible())) await page.getByRole("button", { name: "Open navigation" }).click();
  await link.filter({ visible: true }).first().click();
  await expect(page).toHaveURL(url);
}
const phonePages = {
  people: ["People", /\/acme\/phone$/],
  calls: ["Calls", /\/acme\/phone\?tab=calls$/],
  voicemail: ["Voicemail", /\/acme\/phone\?tab=voicemail$/],
  settings: ["Settings", /\/acme\/phone\?tab=settings$/],
} as const;
const openPhonePage = (page: Page, tab: keyof typeof phonePages = "people") =>
  openPage(page, phonePages[tab][0], phonePages[tab][1]);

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
    await expect(page).toHaveURL(/\/acme\/phone\?tab=home$/); // where an agent starts since the workspace redesign
    await expect.poll(() => zc((z) => z.phone.status), { timeout: 30_000 }).toBe("ready");
    expect(fake.registered("1001")).toBe(true);
    expect(fake.sipLog).toContain("REGISTER 1001");
    expect(await zc((z) => z.tray.statusLine)).toBe("Extension 1001 · Ready");
    expect(await zc((z) => z.signedIn)).toBe(true);
    await shot(page, "console-home");
    if (process.platform === "linux") {
      // Start at sign-in is on by default: an XDG autostart entry that opens hidden in the tray.
      const entry = readFileSync(join(userData, "xdg", "autostart", "zenconnect.desktop"), "utf8");
      expect(entry).toMatch(/^Exec=".+" --hidden$/m);
    }
    // Every hotkey is registered with the system.
    // (ZC_E2E_HOTKEYS_IN_USE=1 when an installed copy of the app on the same desktop holds them.)
    const keys = await zc((z) => z.hotkeysRegistered());
    if (!process.env.ZC_E2E_HOTKEYS_IN_USE) expect(keys.filter((k: [string, string, boolean]) => !k[2])).toEqual([]);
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
    if (process.env.ZC_E2E_HOTKEYS_IN_USE) expect(ok.errors.filter((e: string) => !/taken by another app/.test(e))).toEqual([]);
    else expect(ok).toEqual({ ok: true, errors: [] });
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

  test("Phone page: search the directory and call a colleague; the call says it is test audio", async () => {
    await zc((z) => z.showMain());
    const page = await consolePage();
    await openPhonePage(page);
    const list = page.getByTestId("dir-list");
    await expect(list).toContainText("Omar Caller");
    await expect(list).not.toContainText("Dana Agent"); // not your own extension
    await expect(list).not.toContainText("@"); // no e-mail addresses
    await page.getByTestId("dir-search").fill("omar");
    await expect(list.locator("li")).toHaveCount(1);
    await shot(page, "phone-directory");
    // Keyboard: Down from the search box to the row's Call button, Enter calls.
    await page.getByTestId("dir-search").press("ArrowDown");
    await expect(page.getByRole("button", { name: "Call Omar Caller, extension 1002" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await peerState()).call).toBe("incoming");
    expect(fake.sipLog).toContain("INVITE 1001->1002");
    await peer.evaluate(() => (window as any).peer.answer());
    await expect.poll(() => zc((z) => z.phone.call?.state)).toBe("talking");
    // This run uses Chromium's fake capture device, and the call says so instead of naming a mic.
    await page.getByTestId("call-panel").getByText("Audio & connection", { exact: true }).click();
    await expect(page.getByTestId("call-panel").getByTestId("call-mic")).toHaveText("Test audio (not a real microphone)");
    await expect.poll(async () => (await peer.evaluate(() => (window as any).peer.stats()))?.packets ?? 0, { timeout: 15_000 }).toBeGreaterThan(50);
    await shot(page, "phone-in-call");
    const ended = (await peerState()).ended;
    await zc((z) => z.hotkey("hangup"));
    await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
    await expect.poll(async () => (await peerState()).ended).toBe(ended + 1);
  });

  test("Enter in the People search calls the first match of what is typed now, and nothing when nothing matches", async () => {
    const page = await consolePage();
    await openPhonePage(page, "people");
    const search = page.getByTestId("dir-search");
    const list = page.getByTestId("dir-list");
    await search.fill("");
    await expect(list).toContainText("Omar Caller");
    await expect(list).toContainText("Lobby phone");
    const invites = () => fake.sipLog.filter((l) => l.startsWith("INVITE 1001->")).length;
    const before = invites();
    const peerBefore = await peerState();
    // The whole directory is loaded once and filtered as you type, so Enter never acts on an older result.
    // A query that matches nobody (and is not a number): Enter calls no one.
    await search.fill("zzz");
    await search.press("Enter");
    await expect(page.getByText(/No one matches|No match/i).first()).toBeVisible();
    await page.waitForTimeout(1000);
    expect(invites()).toBe(before);
    expect(await zc((z) => z.phone.call)).toBeNull();
    // A query that matches: Enter calls that person.
    await search.fill("lobby");
    await expect(list.locator("li")).toHaveCount(1);
    await search.press("Enter");
    await expect.poll(() => fake.sipLog.includes("INVITE 1001->1003")).toBe(true);
    expect(invites()).toBe(before + 1);
    await zc((z) => z.hotkey("hangup"));
    await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
    expect((await peerState()).ended).toBe(peerBefore.ended);
  });

  test("no microphone and a blocked microphone are told apart, and neither rings the other phone", async () => {
    const page = await consolePage();
    const invites = () => fake.sipLog.filter((l) => l === "INVITE 1001->1002").length;
    const before = invites();
    const peerBefore = await peerState();
    const cases = [
      { name: "NotFoundError", title: "No microphone", text: /No microphone found.*Record from this computer/ },
      { name: "NotAllowedError", title: "Microphone blocked", text: /Allow microphone access/ },
    ];
    for (const c of cases) {
      // getUserMedia fails the way Windows does with no capture device, then the way it does when access is denied.
      await page.evaluate((name) => {
        const md = navigator.mediaDevices as any;
        md.__real ??= md.getUserMedia.bind(md);
        md.getUserMedia = () => Promise.reject(new DOMException("test", name));
      }, c.name);
      await openPhonePage(page, "people");
      await page.getByTestId("dir-search").fill("omar");
      await page.getByRole("button", { name: "Call Omar Caller, extension 1002" }).click();
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: c.title });
      await expect(toast).toBeVisible();
      await expect(toast).toContainText("The call to Omar Caller was not placed.");
      await expect(toast).toContainText(c.text);
      await expect.poll(() => zc((z) => z.phone.call)).toBeNull();
      await shot(page, `mic-${c.name}`);
      if (c.name === "NotFoundError") {
        await expect(toast).not.toContainText(/blocked/i);
        // The toast's action goes to the audio settings.
        await toast.getByRole("button", { name: "Audio settings" }).click();
        await expect(page).toHaveURL(phonePages.settings[1]);
        await expect(page.getByRole("heading", { name: "Phone settings", exact: true }).first()).toBeVisible();
      }
    }
    // The other phone never rang: no INVITE left this phone.
    expect(invites()).toBe(before);
    expect((await peerState()).ended).toBe(peerBefore.ended);
    await page.evaluate(() => { const md = navigator.mediaDevices as any; md.getUserMedia = md.__real; });
  });

  test("Phone page: voicemail plays and is marked read, then unread, then deleted after confirming", async () => {
    const page = await consolePage();
    await openPhonePage(page, "voicemail");
    const list = page.getByTestId("vm-list");
    await expect(list).toContainText("Omar Caller");
    await list.getByRole("button", { name: /^New message from Omar Caller/ }).click();
    const audio = page.getByTestId("vm-audio");
    await expect(audio).toBeVisible();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.readyState >= 1 && a.duration > 0.5)).toBe(true);
    expect(fake.phone.audioFetches).toBeGreaterThan(0);
    await expect.poll(() => fake.phone.voicemail[0]?.read_at ?? null).not.toBeNull();
    await shot(page, "phone-voicemail");
    await page.getByRole("button", { name: "Mark message from Omar Caller as unread" }).click();
    await expect.poll(() => fake.phone.voicemail[0]!.read_at).toBeNull();
    // Dismissing the confirmation keeps the message.
    page.once("dialog", (d) => d.dismiss());
    await page.getByRole("button", { name: "Delete message from Omar Caller" }).click();
    await page.waitForTimeout(300);
    expect(fake.phone.voicemail.length).toBe(1);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Delete message from Omar Caller" }).click();
    await expect.poll(() => fake.phone.voicemail.length).toBe(0);
    await expect(page.getByText("No messages")).toBeVisible();
  });

  test("Phone page: microphone test labels Chromium's fake device as test audio", async () => {
    const page = await consolePage();
    await openPhonePage(page, "settings");
    await page.getByTestId("mic-test").click();
    await expect(page.getByTestId("mic-level")).toContainText("Test audio from the browser's fake device, not a real microphone.");
    await shot(page, "phone-settings");
    await page.getByTestId("mic-test").click();
    await expect(page.getByTestId("mic-level")).toHaveCount(0);
  });

  test("Phone page: call-center availability, away reason and queues", async () => {
    const page = await consolePage();
    const cc = page.getByTestId("call-center");
    await expect(cc.getByTestId("agent-queues")).toContainText("Support");
    await expect(cc.getByTestId("agent-state")).toHaveText("Logged out");
    await cc.getByTestId("agent-available").click();
    await expect.poll(() => fake.phone.agent.state).toBe("available");
    await expect(cc.getByTestId("agent-state")).toHaveText("Available");
    await cc.locator("#away-reason").selectOption("lunch");
    await cc.getByRole("button", { name: "Away", exact: true }).click();
    await expect.poll(() => fake.phone.agent.reason).toBe("lunch");
    await expect(cc.getByTestId("agent-state")).toHaveText("Away: at lunch");
    await shot(page, "phone-call-center");
  });

  test("axe: no WCAG 2.1 A/AA violations on the Phone page, the dock keypad and the agent desktop", async () => {
    const page = await consolePage();
    const scan = async (where: string) => {
      if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
      // Colours mid-transition (a popover fading in) are not what people read: let finite animations finish first.
      await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
      const found = await page.evaluate(async () => {
        const r = await (window as any).axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          // Off by default in axe (experimental); QA runs it: names must contain the visible label.
          rules: { "label-content-name-mismatch": { enabled: true } },
        });
        return r.violations.map((v: any) => `${v.id}: ${v.nodes.map((n: any) => `${n.target.join(" ")}${n.any?.[0]?.data?.contrastRatio ? ` (${n.any[0].data.fgColor} on ${n.any[0].data.bgColor} = ${n.any[0].data.contrastRatio})` : ""}`).join(", ")}`);
      });
      expect(found, `axe violations on ${where}`).toEqual([]);
    };
    for (const t of ["people", "calls", "voicemail", "settings"] as const) {
      await openPhonePage(page, t);
      await scan(`Phone > ${t}`);
    }
    // The dock's keypad: each key's name contains what the key shows ("2 ABC" when the letters show).
    await page.getByTestId("phone-dock").click();
    const keys = page.getByRole("dialog").locator("button").filter({ hasText: /^\d/ });
    await expect(keys).toHaveCount(10);
    for (let i = 0; i < 10; i++) {
      const key = keys.nth(i);
      await expect(key).toHaveAccessibleName((await key.innerText()).replace(/\s+/g, " ").trim());
    }
    await scan("phone dock");
    await page.keyboard.press("Escape");
    await openPage(page, "Agent workspace", /\/acme\/agent/);
    // Live data arrived: one line per queue with how many wait (the column is hidden below 1024 px).
    await expect(page.locator('[aria-label="Waiting callers"]')).toContainText("3 waiting");
    // The waiting-callers list scrolls, so it takes keyboard focus (the column is hidden below 1024 px).
    const waitingList = page.getByRole("region", { name: "Waiting callers" });
    if (await waitingList.isVisible()) {
      await waitingList.focus();
      await expect(waitingList).toBeFocused();
    }
    await scan("agent desktop");
    await openPhonePage(page);
  });

  test("signs in with company + extension instead of e-mail", async () => {
    const page = await consolePage();
    await page.evaluate(() => fetch("/api/v1/auth/logout", { method: "POST", headers: { "x-requested-with": "zenconnect" } }));
    await page.goto(`${fake.origin}/login`);
    await page.getByTestId("login-extension").click();
    await page.locator("#tenant").fill("ACME");
    await page.locator("#extension").fill("1001");
    await page.locator("#password").fill("wrong");
    await page.locator("button[type=submit]").first().click();
    await expect(page.getByText(/company, extension or password is not correct/i)).toBeVisible();
    await shot(page, "login-extension");
    await page.locator("#password").fill("desk-secret");
    await page.locator("button[type=submit]").first().click();
    await expect(page).toHaveURL(/\/acme\//);
    await expect.poll(() => zc((z) => z.phone.status), { timeout: 30_000 }).toBe("ready");
    expect(fake.registered("1001")).toBe(true);
  });

  test("restarting the app goes straight to the console with the saved trust and session", async () => {
    await app.close();
    app = await electron.launch(EXE ? { executablePath: EXE, args: [], env: baseEnv } : { executablePath: ELECTRON, args: [APP_DIR], env: baseEnv });
    const page = await consolePage();
    await expect(page).toHaveURL(/\/acme\/phone\?tab=home$/); // where an agent starts since the workspace redesign
    await expect.poll(() => zc((z) => z.phone.status), { timeout: 30_000 }).toBe("ready");
  });

  test("shares a whole screen only after a yes in the app", async () => {
    // Chromium's fake media answers for the person and hides the app's question, so start without it.
    await app.close();
    const { ZC_FAKE_MEDIA: _fake, ...env } = baseEnv;
    app = await electron.launch(EXE ? { executablePath: EXE, args: [], env } : { executablePath: ELECTRON, args: [APP_DIR], env });
    const page = await consolePage();
    await page.waitForLoadState();
    const answer = (button: string) => app.evaluate(({ dialog }, b) => {
      (globalThis as any).__asked = [];
      dialog.showMessageBox = (async (_w: unknown, o: Electron.MessageBoxOptions) => {
        (globalThis as any).__asked.push(o.message);
        return { response: o.buttons!.findIndex((x) => x === b), checkboxChecked: false };
      }) as unknown as typeof dialog.showMessageBox;
    }, button);
    const share = () => page.evaluate(async () => {
      try {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "monitor" }, audio: false });
        const surface = s.getVideoTracks()[0]!.getSettings().displaySurface;
        s.getTracks().forEach((t) => t.stop());
        return surface;
      } catch (e) { return (e as DOMException).name; }
    });
    await answer("Don't share");
    expect(await share()).not.toBe("monitor");
    expect(await app.evaluate(() => (globalThis as any).__asked)).toEqual(["Share your screen?"]);
    await answer("Share my screen");
    expect(await share()).toBe("monitor");
  });
});
