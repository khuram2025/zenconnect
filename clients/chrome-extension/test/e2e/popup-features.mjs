// End-to-end test of the popup's phone-agent features in real Chromium, against the console API
// stand-in (fake-api.mjs). No SIP server is needed (it runs on Windows and macOS too), so the phone
// itself stays offline here; calls are covered by run.mjs.
//
//   npm run e2e:popup                 build the test extension and run these checks
//   E2E_SHOTS=<dir> npm run e2e:popup also save screenshots of each state
//
// Covers: sign-in by company + extension (and the generic failure), the tab bar and its keyboard
// navigation, People (loading, list, search, empty, failure, access denied, arrow keys), Voicemail
// (badge, play, read/unread, missing audio, delete with confirmation, unavailable, empty), Queue
// (availability, away reasons, queues, header sync), who does NOT get queue controls or voicemail,
// and that nothing overflows the 360 px popup.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startApi } from "./fake-api.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = join(here, "..", "..", "dist-test");
const TENANT = { id: "7d4f6b8e-1c2a-4e1b-9a55-0c3f1e2d4b6a", slug: "acme", name: "Acme", domain: "acme.test" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeout = 10_000, every = 150) {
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
const deadPort = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

const results = [];
let failed = false;
async function step(name, fn) {
  if (failed) return results.push({ name, status: "skipped" });
  const t = Date.now();
  try {
    await fn();
    results.push({ name, status: "pass" });
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed = true;
    results.push({ name, status: "fail" });
    console.log(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
  }
}

const U1 = "0b0e7d4c-1111-4222-8333-944444444401";
const U2 = "0b0e7d4c-1111-4222-8333-944444444402";
const users = [
  { id: "u-1001", email: "agent@acme.test", password: "Agent-Passw0rd!", display_name: "Alice Agent", roles: ["agent"], extension: "1001", queues: [{ id: "q1", name: "sales", display_name: "Sales", number: "8001" }] },
  { id: "u-1002", email: "bob@acme.test", password: "x", display_name: "Bob Builder", roles: ["agent"], extension: "1002" },
  { id: "u-1003", email: "carol@acme.test", password: "Carol-Passw0rd!", display_name: "Carol Developer", roles: ["developer"], extension: "1003" },
  { id: "u-admin", email: "noext@acme.test", password: "NoExt-Passw0rd!", display_name: "No Extension", roles: ["tenant_admin"], extension: null },
];
const api = await startApi({
  tenant: TENANT,
  users,
  wssUrl: `wss://127.0.0.1:${deadPort}`,
  voicemail: {
    "1001": [
      { id: U1, created_at: new Date(Date.now() - 3_600_000).toISOString(), caller_name: "Bob Builder", caller_number: "1002", duration_seconds: 12 },
      { id: U2, created_at: new Date(Date.now() - 86_400_000 * 2).toISOString(), read_at: new Date().toISOString(), caller_name: null, caller_number: "+14155550100", duration_seconds: 64, audio: false },
    ],
  },
});

const profile = mkdtempSync(join(tmpdir(), "zc-popup-"));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: process.env.CHROMIUM_PATH ? undefined : "chromium",
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: process.env.E2E_HEADED !== "1",
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  viewport: { width: 360, height: 600 },
  deviceScaleFactor: process.env.E2E_SHOTS ? 2 : 1,
});
const consoleLines = [];
ctx.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
const shot = async (page, name) => {
  if (!process.env.E2E_SHOTS) return;
  await sleep(300);
  await page.screenshot({ path: join(process.env.E2E_SHOTS, `popup-${name}.png`) });
};
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 15_000 }));
const extId = new URL(sw.url()).host;
const popup = await ctx.newPage();
const open = async () => {
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForLoadState("domcontentloaded");
};
const tab = (id) => popup.locator(`[data-tab="${id}"]`);
const tabIds = () => popup.locator('[role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-tab")));
/** Nothing in the 360 px popup scrolls sideways. */
const fits = async (where) => {
  const w = await popup.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.clientWidth }));
  assert.ok(w.doc <= 360, `${where}: content is ${w.doc}px wide in a 360px popup`);
};
/** axe-core, WCAG 2.1 A/AA plus the label-in-name rule QA runs (experimental, off by default). */
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const axeScan = async (where) => {
  if (!(await popup.evaluate(() => "axe" in window))) await popup.evaluate(AXE);
  // Colours mid-transition are not what people read: let finite animations finish first.
  await popup.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
  const found = await popup.evaluate(async () => {
    const r = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules: { "label-content-name-mismatch": { enabled: true } },
    });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")}${n.any?.[0]?.data?.contrastRatio ? ` (${n.any[0].data.fgColor} on ${n.any[0].data.bgColor} = ${n.any[0].data.contrastRatio})` : ""}`).join(", ")}`);
  });
  assert.deepEqual(found, [], `axe violations on ${where}`);
};
const signOut = async () => {
  await tab("settings").click();
  await popup.getByRole("button", { name: "Sign out" }).click();
  await popup.getByRole("button", { name: "Sign in" }).waitFor();
};

console.log(`extension ${extId}, API ${api.url}\n`);

await step("sign-in offers e-mail or company + extension, switchable with the arrow keys", async () => {
  await open();
  await popup.getByLabel("Server").fill(api.url);
  const email = popup.getByTestId("login-email");
  assert.equal(await email.getAttribute("aria-checked"), "true");
  await email.focus();
  await popup.keyboard.press("ArrowRight");
  assert.equal(await popup.getByTestId("login-extension").getAttribute("aria-checked"), "true");
  assert.equal(await popup.evaluate(() => document.activeElement?.getAttribute("data-testid")), "login-extension");
  await popup.getByLabel("Company").waitFor();
  await fits("sign-in");
  await shot(popup, "1-sign-in-extension");
});

await step("a wrong extension password gets the one generic answer", async () => {
  await popup.getByLabel("Company").fill("ACME.TEST");
  await popup.getByLabel("Extension", { exact: true }).fill("1001");
  await popup.getByLabel("Password").fill("wrong");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByRole("alert").filter({ hasText: "company, extension or password is not correct" }).waitFor();
  // The extension field takes digits only.
  await popup.getByLabel("Extension", { exact: true }).fill("10a01");
  assert.equal(await popup.getByLabel("Extension", { exact: true }).inputValue(), "1001");
});

await step("signs in by SIP domain + extension and remembers the method (never the password)", async () => {
  await popup.getByLabel("Password").fill("Agent-Passw0rd!");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByTestId("extension").filter({ hasText: "1001" }).waitFor();
  const body = api.requests.filter((r) => r.path === "/api/v1/auth/token");
  assert.ok(body.length >= 2);
  const stored = await sw.evaluate(() => chrome.storage.local.get(null));
  assert.equal(stored.lastMethod, "extension");
  assert.equal(stored.lastTenant, "acme.test");
  assert.equal(stored.lastExtension, "1001");
  assert.ok(!JSON.stringify(stored).includes("Agent-Passw0rd!"), "password must not be stored");
});

await step("an agent gets Keypad, People, Voicemail, Recent and Queue (Settings is the header gear); arrow keys move between tabs", async () => {
  await until("queue tab", async () => (await tabIds()).includes("queue"));
  // This console has no chat service (collab not installed), so there is no Chats tab.
  assert.deepEqual(await tabIds(), ["keypad", "people", "voicemail", "recent", "queue"]);
  await tab("keypad").focus();
  await popup.keyboard.press("ArrowRight");
  assert.equal(await tab("people").getAttribute("aria-selected"), "true");
  await popup.keyboard.press("End");
  assert.equal(await tab("queue").getAttribute("aria-selected"), "true");
  await popup.keyboard.press("Home");
  assert.equal(await tab("keypad").getAttribute("aria-selected"), "true");
  assert.equal(await popup.getByRole("tabpanel").getAttribute("aria-labelledby"), "tab-keypad");
  await fits("tabs");
  await shot(popup, "2-tabs");
});

await step("People: loading, the list, search, empty result, arrow keys", async () => {
  api.delays.directory = 900;
  await tab("people").click();
  await popup.getByTestId("loading").waitFor();
  await shot(popup, "3-people-loading");
  await popup.getByTestId("people-list").waitFor();
  delete api.delays.directory;
  const rows = popup.getByTestId("people-list").locator("li");
  assert.deepEqual(await rows.evaluateAll((li) => li.map((x) => x.getAttribute("data-ext"))), ["1001", "1002", "1003"]);
  await popup.getByText("You", { exact: true }).waitFor();
  assert.equal(await popup.locator('li[data-ext="1001"] button').count(), 0, "no call button on your own row");
  // The phone is offline in this test (no SIP server), so calls are refused but rows stay focusable.
  assert.equal(await popup.getByRole("button", { name: "Call Bob Builder, extension 1002" }).getAttribute("aria-disabled"), "true");
  assert.ok(!(await popup.getByTestId("people-list").innerText()).includes("@"), "no e-mail addresses in the directory");
  await fits("people");
  await shot(popup, "4-people");
  await popup.getByTestId("people-search").fill("car");
  await until("search narrows", async () => (await rows.count()) === 1 && (await rows.first().getAttribute("data-ext")) === "1003");
  assert.ok(api.requests.some((r) => r.path.endsWith("/directory")), "searched on the server");
  await popup.getByTestId("people-search").fill("zzz");
  await popup.getByTestId("people-empty").filter({ hasText: "No one matches" }).waitFor();
  await popup.getByTestId("people-search").fill("");
  await until("full list again", async () => (await rows.count()) === 3);
  await popup.getByTestId("people-search").focus();
  await popup.keyboard.press("ArrowDown");
  assert.equal(await popup.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Call Bob Builder, extension 1002");
  await popup.keyboard.press("ArrowDown");
  assert.equal(await popup.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Call Carol Developer, extension 1003");
  await popup.keyboard.press("ArrowDown");
  assert.equal(await popup.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Call Carol Developer, extension 1003", "stays on the last row");
  const dials = api.requests.length;
  await popup.keyboard.press("Enter");
  await sleep(300);
  assert.equal(await popup.getByTestId("call-view").count(), 0, "no call while the phone is offline");
  assert.ok(api.requests.length >= dials);
  await popup.keyboard.press("ArrowUp");
  await popup.keyboard.press("ArrowUp");
  assert.equal(await popup.evaluate(() => document.activeElement?.getAttribute("data-testid")), "people-search");
});

await step("People: Enter right after typing calls the match for what is typed, never an older result", async () => {
  // This test has no SIP server, so the popup is told the phone is ready (every way it learns the
  // phone state is patched) and its dial requests are recorded instead of sent.
  await popup.addInitScript(() => {
    if (!sessionStorage.getItem("zcForceReady")) return;
    window.__dials = [];
    const ready = (p) => (p ? { ...p, status: "ready", error: null } : p);
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (m, ...a) => {
      if (m?.type === "dial") return window.__dials.push(m.number), { ok: true, data: null };
      const r = await send(m, ...a);
      return m?.type === "get-state" && r?.ok && r.data ? { ...r, data: { ...r.data, phone: ready(r.data.phone) } } : r;
    };
    const onMsg = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
    chrome.runtime.onMessage.addListener = (fn) => onMsg((m, ...a) => fn(m?.type === "phone-state" ? { ...m, state: ready(m.state) } : m, ...a));
    const onStore = chrome.storage.onChanged.addListener.bind(chrome.storage.onChanged);
    chrome.storage.onChanged.addListener = (fn) => onStore((ch, area) => fn(ch.phone ? { ...ch, phone: { ...ch.phone, newValue: ready(ch.phone.newValue) } } : ch, area));
  });
  await popup.evaluate(() => sessionStorage.setItem("zcForceReady", "1"));
  await popup.reload();
  await tab("people").click();
  const dials = () => popup.evaluate(() => window.__dials);
  const search = popup.getByTestId("people-search");
  const rows = popup.getByTestId("people-list").locator("li");
  await until("full list, Bob first to call", async () => (await rows.count()) === 3);
  await until("phone ready", async () => (await popup.getByRole("button", { name: "Call Bob Builder, extension 1002" }).getAttribute("aria-disabled")) === "false");
  api.delays.directory = 800;
  // QA's case: Bob is the first result, a query that matches nobody, Enter at once.
  await search.fill("zzz");
  await search.press("Enter");
  await popup.getByTestId("people-empty").waitFor();
  await sleep(1200);
  assert.deepEqual(await dials(), [], "Enter on a query with no match calls nobody (not Bob)");
  // A query that matches someone else: Enter at once waits for its results and calls that person.
  await search.fill("car");
  await search.press("Enter");
  await until("Carol called", async () => (await dials()).length === 1);
  await sleep(1000);
  assert.deepEqual(await dials(), ["1003"]);
  // Typing after Enter cancels the waiting call.
  await search.fill("bob");
  await search.press("Enter");
  await search.fill("bobx");
  await sleep(1500);
  assert.deepEqual(await dials(), ["1003"], "a changed query cancels the waiting Enter");
  delete api.delays.directory;
  // With current results, Enter calls straight away.
  await search.fill("");
  await until("full list", async () => (await rows.count()) === 3);
  await sleep(300);
  await search.press("Enter");
  await until("Bob called", async () => (await dials()).length === 2);
  assert.deepEqual(await dials(), ["1003", "1002"]);
  await popup.evaluate(() => sessionStorage.removeItem("zcForceReady"));
  await popup.reload();
  await tab("people").waitFor();
});

await step("People: a server failure offers Try again; a refusal shows access denied", async () => {
  api.faults.directory = { status: 503, code: "unavailable", detail: "The database is not reachable" };
  await tab("keypad").click();
  await tab("people").click();
  await popup.getByTestId("load-error").filter({ hasText: "The database is not reachable" }).waitFor();
  await shot(popup, "5-people-error");
  delete api.faults.directory;
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByTestId("people-list").waitFor();
  api.faults.directory = { status: 403, code: "forbidden", detail: "You do not have access to this tenant" };
  await tab("keypad").click();
  await tab("people").click();
  await popup.getByTestId("access-denied").waitFor();
  assert.equal(await popup.getByRole("button", { name: "Try again" }).count(), 0);
  await shot(popup, "6-people-denied");
  delete api.faults.directory;
});

await step("Voicemail: new-message badge, play marks read, mark unread", async () => {
  await until("voicemail badge 1", async () => (await tab("voicemail").locator(".badge").textContent().catch(() => null)) === "1");
  await tab("voicemail").click();
  await popup.getByTestId("vm-list").waitFor();
  assert.equal(await popup.getByTestId("vm-summary").textContent(), "1 new · 2 total");
  await fits("voicemail");
  await shot(popup, "7-voicemail");
  const first = popup.locator(`li[data-id="${U1}"]`);
  await first.getByRole("button", { name: /^New\. Bob Builder/ }).click();
  await first.locator("audio").waitFor();
  await until("audio decodes", () => first.locator("audio").evaluate((a) => a.readyState >= 1 && a.duration > 0.3));
  await until("marked read on the server", () => !!api.boxes.get("1001").find((m) => m.id === U1).read_at);
  await until("badge cleared", async () => (await tab("voicemail").locator(".badge").count()) === 0);
  await shot(popup, "8-voicemail-playing");
  await first.getByTestId("vm-toggle-read").click();
  await until("unread on the server", () => api.boxes.get("1001").find((m) => m.id === U1).read_at === null);
  await first.getByTestId("vm-toggle-read").filter({ hasText: "Mark read" }).waitFor();
});

await step("Voicemail: a missing recording says so; delete asks first", async () => {
  const second = popup.locator(`li[data-id="${U2}"]`);
  await second.locator("button.vm-main").click();
  await second.getByRole("alert").filter({ hasText: "recording for this message is missing" }).waitFor();
  await second.getByTestId("vm-delete").click();
  await second.getByRole("button", { name: "Keep" }).click();
  assert.equal(api.boxes.get("1001").length, 2, "Keep does not delete");
  await second.getByTestId("vm-delete").click();
  await second.getByTestId("vm-delete-confirm").click();
  await until("deleted on the server", () => api.boxes.get("1001").length === 1);
  await until("gone from the list", async () => (await popup.locator(`li[data-id="${U2}"]`).count()) === 0);
});

await step("Voicemail: unavailable phone system and an empty box", async () => {
  api.faults["me/voicemail"] = { status: 503, code: "voicemail_unavailable", detail: "pbx-control did not answer" };
  await tab("keypad").click();
  await tab("voicemail").click();
  await popup.getByTestId("load-error").filter({ hasText: "Voicemail is not reachable" }).waitFor();
  delete api.faults["me/voicemail"];
  api.boxes.set("1001", []);
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByTestId("vm-empty").waitFor();
  await shot(popup, "9-voicemail-empty");
});

await step("Queue: Available, Away with a reason and Log out reach the ACD; the header follows", async () => {
  await tab("queue").click();
  const card = popup.getByTestId("queue-state");
  await until("logged out", async () => (await card.getAttribute("data-state")) === "logged_out");
  await popup.getByTestId("queue-list").filter({ hasText: "Sales" }).waitFor();
  await fits("queue");
  await shot(popup, "10-queue");
  await popup.getByTestId("go-available").click();
  await until("ACD available", () => api.agents.get("1001").state === "available");
  await until("card available", async () => (await card.getAttribute("data-state")) === "available");
  assert.equal(await popup.getByTestId("agent-state").inputValue(), "available");
  await popup.getByTestId("away-reason").selectOption("lunch");
  await popup.getByTestId("go-away").click();
  await until("ACD away for lunch", () => api.agents.get("1001").state === "away" && api.agents.get("1001").reason === "lunch");
  await card.filter({ hasText: "Away · Lunch" }).waitFor();
  assert.equal(await popup.getByTestId("agent-state").inputValue(), "away");
  // The header select changes it too.
  await popup.getByTestId("agent-state").selectOption("logged_out");
  await until("ACD logged out", () => api.agents.get("1001").state === "logged_out");
  await until("card follows the header", async () => (await card.getAttribute("data-state")) === "logged_out");
});

await step("Queue: a wrap-up shows Finish wrap-up, which makes the agent available", async () => {
  Object.assign(api.agents.get("1001"), { state: "wrap_up", reason: null });
  await tab("keypad").click();
  await tab("queue").click();
  await popup.getByTestId("finish-wrapup").click({ timeout: 12_000 });
  await until("ACD available after wrap-up", () => api.agents.get("1001").state === "available");
  await shot(popup, "11-queue-available");
});

await step("no microphone and a blocked microphone get different banners with their own fix", async () => {
  const phone = (await sw.evaluate(() => chrome.storage.session.get("phone"))).phone;
  const show = (micIssue) => sw.evaluate((state) => chrome.runtime.sendMessage({ to: "ui", type: "phone-state", state }).catch(() => {}), { ...phone, status: "ready", error: null, micIssue });
  const banner = popup.getByTestId("mic-issue");
  await show("missing");
  await until("missing banner", async () => (await banner.getAttribute("data-issue").catch(() => null)) === "missing");
  const missing = await banner.innerText();
  assert.match(missing, /No microphone found/);
  assert.match(missing, /Record from this computer/);
  assert.doesNotMatch(missing, /blocked/i);
  await banner.getByRole("button", { name: /Check/ }).waitFor();
  await fits("mic-missing");
  await shot(popup, "13-mic-missing");
  await show("blocked");
  await until("blocked banner", async () => (await banner.getAttribute("data-issue").catch(() => null)) === "blocked");
  assert.match(await banner.innerText(), /Microphone blocked/);
  await banner.getByRole("button", { name: /Allow/ }).waitFor();
  await shot(popup, "14-mic-blocked");
  await show(null);
  await until("banner gone", async () => (await banner.count()) === 0);
});

await step("axe: no WCAG 2.1 A/AA violations on any tab; keypad names contain their letters", async () => {
  for (const t of ["keypad", "people", "voicemail", "recent", "queue", "settings"]) {
    await tab(t).click();
    await sleep(300);
    await axeScan(t);
    await fits(t);
  }
  await tab("keypad").click();
  for (const [digit, name] of [["2", "2 ABC"], ["9", "9 WXYZ"], ["0", "0 +"], ["1", "1"]]) {
    assert.equal(await popup.locator(`[data-key="${digit}"]`).evaluate((b) => b.innerText.replace(/\s+/g, " ").trim()), name);
    await popup.getByRole("button", { name, exact: true }).waitFor();
  }
});

await step("a developer with an extension gets People and Voicemail but no queue controls", async () => {
  await signOut();
  await popup.getByTestId("login-email").click();
  await popup.getByLabel("E-mail").fill("carol@acme.test");
  await popup.getByLabel("Password").fill("Carol-Passw0rd!");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByTestId("extension").filter({ hasText: "1003" }).waitFor();
  await until("profile loaded", () => api.requests.some((r) => r.path.endsWith("/agent/profile")));
  await sleep(500);
  assert.deepEqual(await tabIds(), ["keypad", "people", "voicemail", "recent"]);
  assert.equal(await popup.getByTestId("agent-state").count(), 0, "no availability control for a non-agent");
});

await step("an account without an extension gets no voicemail tab", async () => {
  await signOut();
  await popup.getByLabel("E-mail").fill("noext@acme.test");
  await popup.getByLabel("Password").fill("NoExt-Passw0rd!");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByRole("tab", { name: /Recent/ }).waitFor();
  await sleep(500);
  assert.deepEqual(await tabIds(), ["keypad", "people", "recent"]);
  await tab("settings").click();
  await fits("settings");
  await shot(popup, "12-settings");
});

const passed = results.filter((r) => r.status === "pass").length;
console.log(`\n${passed}/${results.length} popup checks passed`);
if (failed) {
  console.log("\n--- browser console (last 30 lines) ---");
  console.log(consoleLines.slice(-30).join("\n"));
  if (process.env.E2E_SHOTS) await popup.screenshot({ path: join(process.env.E2E_SHOTS, "popup-failure.png") }).catch(() => {});
}
await ctx.close();
api.stop();
rmSync(profile, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
