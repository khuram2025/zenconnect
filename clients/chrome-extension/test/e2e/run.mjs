// End-to-end test of the built extension (dist-test/) in real Chromium against a real Kamailio
// SIP server, with two far-end JsSIP phones and a faithful fake of the console API.
//
//   npm run e2e                      build the test extension and run everything
//   E2E_HEADED=1 npm run e2e         watch it (needs a display, or run under xvfb-run)
//   CHROMIUM_PATH=/path/to/chrome    use another Chromium build
//
// Calls are real: SIP over WSS (TLS) from the extension's offscreen document, digest auth with
// the HA1 the API hands out, DTLS-SRTP Opus media between browsers, re-INVITE hold, RFC 4733
// DTMF, REFER transfer, CANCEL and 603 decline.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startApi } from "./fake-api.mjs";
import { ha1, startKamailio } from "./sip-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = join(here, "..", "..", "dist-test");
const DOMAIN = "acme.test";
const TENANT = { id: "7d4f6b8e-1c2a-4e1b-9a55-0c3f1e2d4b6a", slug: "acme", name: "Acme", domain: DOMAIN };

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeout = 15_000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
    await sleep(every);
  }
}

const results = [];
let failed = false;
async function step(name, fn) {
  if (failed) {
    results.push({ name, status: "skipped" });
    return;
  }
  const t = Date.now();
  try {
    await fn();
    results.push({ name, status: "pass", ms: Date.now() - t });
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed = true;
    results.push({ name, status: "fail", error: e });
    console.log(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
  }
}

// ---------------------------------------------------------------------------------------------

const [wssPort, wsPort] = await Promise.all([freePort(), freePort()]);
const users = [
  { id: "u-1001", email: "agent@acme.test", password: "Agent-Passw0rd!", display_name: "Alice Agent", roles: ["agent"], extension: "1001", sipPassword: "s3cret-1001" },
  { id: "u-1002", email: "bob@acme.test", password: "x", display_name: "Bob", roles: ["agent"], extension: "1002", sipPassword: "s3cret-1002" },
  { id: "u-1003", email: "carol@acme.test", password: "x", display_name: "Carol", roles: ["agent"], extension: "1003", sipPassword: "s3cret-1003" },
  { id: "u-admin", email: "noext@acme.test", password: "NoExt-Passw0rd!", display_name: "No Extension", roles: ["tenant_admin"], extension: null },
];
for (const u of users) if (u.extension) u.ha1 = ha1(u.extension, DOMAIN, u.sipPassword);

console.log("starting Kamailio, the console API stand-in and Chromium…");
const kam = await startKamailio({ domain: DOMAIN, users: Object.fromEntries(users.filter((u) => u.ha1).map((u) => [u.extension, u.ha1])), wssPort, wsPort, carrier: "1003" });
const api = await startApi({ tenant: TENANT, users, wssUrl: `wss://127.0.0.1:${wssPort}` });
const profile = mkdtempSync(join(tmpdir(), "zc-chrome-"));
const headed = process.env.E2E_HEADED === "1";
const ctx = await chromium.launchPersistentContext(profile, {
  channel: process.env.CHROMIUM_PATH ? undefined : "chromium",
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: !headed,
  args: [
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--ignore-certificate-errors",
    "--autoplay-policy=no-user-gesture-required",
  ],
  viewport: { width: 360, height: 600 },
  deviceScaleFactor: process.env.E2E_SHOTS ? 2 : 1,
});
/** E2E_SHOTS=<dir> saves screenshots of the popup at key moments (for docs and reviews). */
const shot = async (page, name) => {
  if (!process.env.E2E_SHOTS) return;
  await sleep(350);
  await page.screenshot({ path: join(process.env.E2E_SHOTS, `${name}.png`) });
};
const consoleLines = [];
ctx.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));

let sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 15_000 }));
const extId = new URL(sw.url()).host;
const extUrl = (p) => `chrome-extension://${extId}/${p}`;
const swEval = async (fn, arg) => {
  if (sw.isClosed?.()) sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  return sw.evaluate(fn, arg);
};
const offscreen = (type) => swEval((t) => chrome.runtime.sendMessage({ to: "offscreen", type: t }), type).then((r) => (r?.ok ? r.data : null));
const phoneState = () => offscreen("get-state");
const diag = () => offscreen("diag");
const badge = () => swEval(() => chrome.action.getBadgeText({}));
const notifications = () => swEval(() => chrome.notifications.getAll());
const callLog = () => swEval(async () => {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).find(([k]) => /^calls:[^:]+:[^:]+$/.test(k))?.[1] ?? [];
});

const peerPage = await ctx.newPage();
await peerPage.goto(`${api.url}/peer.html${process.env.E2E_DEBUG ? "?debug" : ""}`);
const peer = (fn, ...args) => peerPage.evaluate(([f, a]) => window.peer[f](...a), [fn, args]);
const peerState = (ext) => peer("state", ext);
const lastPeerCall = async (ext) => (await peerState(ext)).calls.at(-1);

const popup = await ctx.newPage();
const openPopup = async () => {
  await popup.goto(extUrl("popup.html"));
  await popup.waitForLoadState("domcontentloaded");
};

console.log(`extension ${extId}, Kamailio wss://127.0.0.1:${wssPort} ws://127.0.0.1:${wsPort}, API ${api.url}\n`);

await step("far-end phones 1002 and 1003 register on Kamailio", async () => {
  await peer("start", "1002", users[1].ha1, `ws://127.0.0.1:${wsPort}`, DOMAIN, false);
  await peer("start", "1003", users[2].ha1, `ws://127.0.0.1:${wsPort}`, DOMAIN, true);
  await until("1002 and 1003 in the location table", () => {
    const l = kam.locations().join(" ");
    return l.includes("1002") && l.includes("1003");
  });
});

await step("popup shows the sign-in form and refuses a wrong password", async () => {
  await openPopup();
  await popup.getByLabel("Server").fill(api.url);
  await popup.getByLabel("E-mail").fill("agent@acme.test");
  await shot(popup, "1-sign-in");
  await popup.getByLabel("Password").fill("wrong");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByRole("alert").filter({ hasText: "not correct" }).waitFor({ timeout: 10_000 });
});

await step("signs in with a bearer token and registers extension 1001 over WSS", async () => {
  await popup.getByLabel("Password").fill("Agent-Passw0rd!");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByTestId("extension").filter({ hasText: "1001" }).waitFor({ timeout: 10_000 });
  await popup.getByTestId("phone-status").filter({ hasText: "Phone ready" }).waitFor({ timeout: 15_000 });
  assert.ok(kam.locations().includes(`1001@${DOMAIN}`) || kam.locations().some((l) => l.startsWith("1001")), `1001 not registered: ${kam.locations()}`);
  const tokenCall = api.requests.find((r) => r.path === "/api/v1/auth/token");
  assert.equal(tokenCall.bearer, false);
  assert.ok(api.requests.filter((r) => r.path.endsWith("/agent/sip")).every((r) => r.bearer), "SIP login must use the bearer token");
  const stored = await swEval(() => chrome.storage.local.get("auth"));
  assert.equal(stored.auth.user.extension, "1001");
  assert.equal((await phoneState()).status, "ready");
  assert.equal((await diag()).registered, true);
});

await step("agent status: Logged out -> Available from the popup reaches the console API", async () => {
  const sel = popup.getByTestId("agent-state");
  await until("agent state loaded", async () => (await sel.inputValue()) === "logged_out");
  await sel.selectOption("available");
  await until("API agent available", () => api.agents.get("1001").state === "available");
  await until("popup shows available", async () => (await sel.inputValue()) === "available");
  await popup.getByTestId("dial-input").fill("1002");
  await shot(popup, "2-keypad");
  await popup.getByTestId("dial-input").fill("");
});

await step("outgoing call 1001 -> 1002 with two-way Opus audio", async () => {
  await popup.getByTestId("dial-input").fill("1002");
  await popup.getByTestId("call-button").click();
  await until("1002 rings", async () => (await lastPeerCall("1002"))?.status === "ringing");
  const view = popup.getByTestId("call-view");
  await view.waitFor();
  assert.equal(await view.getAttribute("data-state"), "dialing");
  assert.equal((await badge()), "●");
  await peer("answer", "1002");
  await until("popup shows talking", async () => (await view.getAttribute("data-state")) === "talking");
  await until("extension receives audio", async () => (await diag()).bytesReceived > 4000, 15_000);
  const d = await diag();
  assert.ok(d.bytesSent > 4000, `extension sent ${d.bytesSent} bytes`);
  assert.ok(d.audioPlaying && d.remoteTracks === 1, `remote audio not playing: ${JSON.stringify(d)}`);
  let heard;
  await until("1002 hears the extension", async () => {
    heard = await lastPeerCall("1002");
    return heard.bytesReceived > 4000 && heard.energy > 0 && /opus/i.test(heard.codec ?? "");
  }).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(heard)}`); });
  await popup.getByTestId("quality").filter({ hasText: "Opus" }).waitFor({ timeout: 10_000 });
  await shot(popup, "4-in-call");
});

await step("mute silences the microphone; unmute restores it", async () => {
  // Compare how much sound 1002 hears per 1.5 s before and while muted.
  const energy = async () => (await lastPeerCall("1002")).energy;
  const e0 = await energy();
  await sleep(1500);
  const talking = (await energy()) - e0;
  assert.ok(talking > 0.005, `far end hears too little before mute (${talking})`);
  await popup.getByTestId("mute").click();
  await until("muted", async () => (await phoneState()).call?.muted === true);
  assert.equal((await diag()).localAudioEnabled, false);
  await sleep(600); // let audio already in flight play out
  const m0 = await energy();
  await sleep(1500);
  const muted = (await energy()) - m0;
  assert.ok(muted < talking * 0.1, `far end still hears the agent while muted (${muted} vs ${talking})`);
  await popup.getByTestId("mute").click();
  await until("unmuted", async () => (await phoneState()).call?.muted === false);
  assert.equal((await diag()).localAudioEnabled, true);
  const u0 = await energy();
  await until("audio flows again", async () => (await energy()) - u0 > talking * 0.3, 8000);
});

await step("hold and resume with re-INVITE (far end sees it)", async () => {
  await popup.getByTestId("hold").click();
  await until("1002 sees hold", async () => (await lastPeerCall("1002")).heldByRemote === true);
  assert.equal((await phoneState()).call.held, true);
  await popup.getByTestId("hold").click();
  await until("1002 sees resume", async () => (await lastPeerCall("1002")).heldByRemote === false);
  assert.equal((await phoneState()).call.held, false);
});

await step("in-call keypad sends DTMF (RFC 4733)", async () => {
  await popup.getByTestId("keypad").click();
  for (const k of ["1", "2", "#"]) {
    await popup.locator(`.dtmf [data-key="${k}"]`).click();
    await sleep(250);
  }
  await until("DTMF sent", async () => (await diag()).dtmfSent.join("") === "12#");
});

await step("hang up from the popup; the far end gets BYE and the call is logged", async () => {
  await popup.getByTestId("hangup").click();
  await until("1002 ended", async () => (await lastPeerCall("1002")).status === "ended");
  await until("popup back to keypad", async () => (await popup.getByTestId("call-view").count()) === 0);
  const [e] = await callLog();
  assert.equal(e.direction, "outgoing");
  assert.equal(e.peer, "1002");
  assert.equal(e.result, "answered");
});

await step("incoming call rings with a notification and badge; answered from the notification button", async () => {
  await peer("call", "1002", "1001");
  await until("extension rings", async () => (await phoneState()).call?.state === "ringing");
  await until("badge RING", async () => (await badge()) === "RING");
  const notes = await until("call notification", async () => Object.keys(await notifications()).find((k) => k.startsWith("call:")));
  await popup.getByTestId("call-view").filter({ hasText: "Incoming call" }).waitFor();
  await shot(popup, "3-incoming");
  await swEval((id) => globalThis.__zcNotificationButton(id, 0), notes);
  await until("talking", async () => (await phoneState()).call?.state === "talking");
  await until("1002 confirmed", async () => (await lastPeerCall("1002")).status === "confirmed");
  await until("notification cleared", async () => !Object.keys(await notifications()).some((k) => k.startsWith("call:")));
  await until("audio both ways", async () => (await diag()).bytesReceived > 2000 && (await lastPeerCall("1002")).bytesReceived > 2000);
});

await step("blind transfer to 1003 with REFER; the extension leaves the call", async () => {
  await popup.getByTestId("transfer").click();
  await popup.getByTestId("transfer-input").fill("1003");
  await shot(popup, "5-transfer");
  await popup.locator("form.xfer button[type=submit]").click();
  await sleep(800);
  if (await popup.locator(".toast").count()) throw new Error(`transfer error: ${await popup.locator(".toast").textContent()}`);
  await until("1002 got REFER to 1003", async () => (await peerState("1002")).events.includes("refer:1003"));
  await until("extension call ended", async () => (await phoneState()).call === null);
  await until("1002 talks to 1003", async () => {
    const s = await peerState("1003");
    return s.calls.some((c) => c.from === "1002" && c.status === "confirmed");
  });
  assert.equal((await callLog())[0].result, "answered");
  await peer("hangup", "1002");
});

await step("missed call: caller hangs up while ringing -> missed notification, badge and Recent list", async () => {
  await peer("call", "1002", "1001");
  await until("ringing", async () => (await phoneState()).call?.state === "ringing");
  await sleep(800);
  await peer("hangup", "1002");
  await until("not ringing", async () => (await phoneState()).call === null);
  await until("missed in log", async () => (await callLog())[0]?.result === "missed");
  await until("missed notification", async () => Object.keys(await notifications()).some((k) => k.startsWith("missed:")));
  await until("badge shows 1", async () => (await badge()) === "1");
  await popup.locator('[data-tab="recent"] .badge').filter({ hasText: "1" }).waitFor();
  await popup.locator('[data-tab="recent"]').click();
  await popup.getByTestId("recent-list").locator('li[data-result="missed"]').first().waitFor();
  await until("badge cleared after viewing", async () => (await badge()) === "");
  await shot(popup, "6-recent");
});

await step("decline sends 603 to the caller", async () => {
  await peer("call", "1002", "1001");
  await until("ringing", async () => (await phoneState()).call?.state === "ringing");
  await popup.getByTestId("decline").click();
  await until("1002 failed", async () => (await lastPeerCall("1002")).status === "failed");
  const c = await lastPeerCall("1002");
  assert.equal(c.statusCode, 603, `caller got ${c.statusCode} ${c.cause}`);
  assert.equal((await callLog())[0].result, "declined");
});

await step("call back from Recent", async () => {
  await peer("setAutoAnswer", "1002", true);
  await popup.locator('[data-tab="recent"]').click();
  await popup.locator("li .call-back").first().click();
  await until("talking to 1002", async () => (await phoneState()).call?.state === "talking" && (await phoneState()).call.peer === "1002");
  await popup.getByTestId("hangup").click();
  await until("ended", async () => (await phoneState()).call === null);
  await peer("setAutoAnswer", "1002", false);
});

let crm;
await step("click-to-call: numbers on a web page are marked without changing the page, and calling one dials it", async () => {
  crm = await ctx.newPage();
  await crm.goto(`${api.url}/crm.html`);
  await until("content script ran", async () => (await crm.evaluate(() => document.documentElement.dataset.zcClickToCall)) === "on");
  const nums = await until("numbers found", async () => crm.evaluate(() => document.documentElement.dataset.zcNumbers));
  assert.equal(nums, "+14155550100", "only the real phone number (not dates, prices, IPs or the textarea)");
  assert.equal(await crm.locator("#num").evaluate((el) => el.childNodes.length), 1, "page DOM must stay untouched");
  const box = await crm.evaluate(() => {
    const t = document.getElementById("num").firstChild;
    const r = document.createRange();
    r.setStart(t, 3);
    r.setEnd(t, 6);
    const b = r.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  await crm.mouse.move(box.x, box.y);
  await crm.mouse.move(box.x + 2, box.y);
  const chip = crm.locator("zc-click-to-call");
  await until("chip shown", async () => (await chip.evaluate((el) => el.style.display)) === "block");
  await shot(crm, "7-click-to-call");
  const cb = await chip.boundingBox();
  await crm.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await crm.mouse.click(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await until("carrier (1003) rings with the dialled number", async () => {
    const c = (await peerState("1003")).calls.at(-1);
    return c?.dialled === "+14155550100";
  });
  await until("talking", async () => (await phoneState()).call?.state === "talking");
  assert.equal((await phoneState()).call.peer, "+14155550100");
  await swEval(() => chrome.runtime.sendMessage({ to: "offscreen", type: "command", command: { cmd: "hangup" } }));
  await until("ended", async () => (await phoneState()).call === null);
});

await step("click-to-call: tel: links call through ZenConnect", async () => {
  await crm.bringToFront();
  await crm.locator("#tel").click();
  await until("1002 rings", async () => (await lastPeerCall("1002"))?.status === "ringing" && (await phoneState()).call?.peer === "1002");
  await swEval(() => chrome.runtime.sendMessage({ to: "offscreen", type: "command", command: { cmd: "hangup" } }));
  await until("ended", async () => (await phoneState()).call === null);
  assert.equal(crm.url(), `${api.url}/crm.html`, "the tel: link must not navigate");
});

await step("context menu path: dialling selected text normalises it", async () => {
  // Context-menu clicks cannot be automated; the menu handler sends this same message.
  const res = await popup.evaluate(() => chrome.runtime.sendMessage({ to: "background", type: "dial", number: "tel:+1-415-555-0100", source: "menu" }));
  assert.equal(res.ok, true, JSON.stringify(res));
  await until("carrier rings again", async () => (await peerState("1003")).calls.filter((c) => c.dialled === "+14155550100").length >= 2);
  await swEval(() => chrome.runtime.sendMessage({ to: "offscreen", type: "command", command: { cmd: "hangup" } }));
  await until("ended", async () => (await phoneState()).call === null);
});

await step("the phone survives closing the popup and the service worker restarting", async () => {
  await popup.close();
  // Stop the service worker the way Chrome does when it is idle (via CDP), then ring the phone.
  const cdp = await ctx.newCDPSession(peerPage);
  const { targetInfos } = await cdp.send("Target.getTargets");
  const swTarget = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extId));
  if (swTarget) await cdp.send("Target.closeTarget", { targetId: swTarget.targetId }).catch(() => {});
  await sleep(500);
  await peer("call", "1002", "1001");
  // The offscreen phone still rings; its message wakes a fresh service worker that shows the notification.
  await until("call notification after worker restart", async () => {
    sw = ctx.serviceWorkers().find((w) => w.url().includes(extId)) ?? sw;
    return Object.keys(await notifications()).some((k) => k.startsWith("call:"));
  }, 15_000);
  await peer("hangup", "1002");
  await until("missed", async () => (await callLog())[0]?.result === "missed");
});

await step("an ended session (token revoked on the server) signs the extension out", async () => {
  api.revokeAll();
  const p2 = await ctx.newPage();
  await p2.goto(extUrl("popup.html"));
  await p2.getByTestId("agent-state").waitFor({ timeout: 10_000 }).catch(() => {});
  // The next API call (agent status poll) gets 401 and the worker signs out.
  await until("signed out", async () => !(await swEval(() => chrome.storage.local.get("auth"))).auth, 15_000);
  await until("unregistered from Kamailio", () => !kam.locations().some((l) => l.startsWith("1001")), 15_000);
  await p2.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 10_000 });
  await until("signed-out notification", async () => Object.keys(await notifications()).includes("signed-out"));
  await p2.close();
});

await step("sign in again, then Sign out revokes the token and unregisters", async () => {
  const p3 = await ctx.newPage();
  await p3.goto(extUrl("popup.html"));
  await p3.getByLabel("Password").fill("Agent-Passw0rd!");
  await p3.getByRole("button", { name: "Sign in" }).click();
  await p3.getByTestId("phone-status").filter({ hasText: "Phone ready" }).waitFor({ timeout: 15_000 });
  assert.equal(api.tokens.size, 1);
  await p3.locator('[data-tab="settings"]').click();
  await shot(p3, "8-settings");
  await p3.getByRole("button", { name: "Sign out" }).click();
  await p3.getByRole("button", { name: "Sign in" }).waitFor();
  await until("token revoked", () => api.tokens.size === 0);
  await until("unregistered", () => !kam.locations().some((l) => l.startsWith("1001")), 15_000);
  assert.equal(await swEval(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).then((c) => c.length)), 0, "offscreen phone closed");
  await p3.close();
});

await step("an account without an extension signs in but explains there is no phone", async () => {
  const p4 = await ctx.newPage();
  await p4.goto(extUrl("popup.html"));
  await p4.getByLabel("E-mail").fill("noext@acme.test");
  await p4.getByLabel("Password").fill("NoExt-Passw0rd!");
  await p4.getByRole("button", { name: "Sign in" }).click();
  await p4.getByRole("alert").filter({ hasText: "no extension" }).waitFor({ timeout: 10_000 });
  await p4.locator('[data-tab="settings"]').click();
  await p4.getByRole("button", { name: "Sign out" }).click();
  await p4.close();
});

// ---------------------------------------------------------------------------------------------

const passed = results.filter((r) => r.status === "pass").length;
console.log(`\n${passed}/${results.length} end-to-end checks passed`);
if (failed) {
  for (const ext of ["1002", "1003"]) {
    const st = await peerState(ext).catch((e) => String(e));
    console.log(`\n--- far-end phone ${ext} ---\n${JSON.stringify(st, null, 1).slice(0, 3000)}`);
  }
  console.log(`\n--- extension phone ---\n${JSON.stringify(await phoneState().catch(String))}\n${JSON.stringify(await diag().catch(String))}`);
  console.log("\n--- Kamailio log (last 40 lines) ---");
  console.log(kam.log.slice(-40).join("\n"));
  console.log("\n--- browser console (last 40 lines) ---");
  console.log(consoleLines.slice(-(Number(process.env.E2E_DEBUG) || 40)).join("\n"));
  if (process.env.E2E_SHOTS) for (const [i, p] of ctx.pages().entries()) await p.screenshot({ path: join(process.env.E2E_SHOTS, `failure-${i}.png`) }).catch(() => {});
}
await ctx.close();
api.stop();
kam.stop();
rmSync(profile, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
