// End-to-end test of presence and team chat in the popup, in real Chromium with the built
// extension, against the console API stand-in with the collab stand-in (fake-collab.mjs). The
// other people are driven from the test (they post, type, read, react, take calls).
//
//   npm run e2e:collab                 build the test extension and run these checks
//   E2E_SHOTS=<dir> npm run e2e:collab also save screenshots of each state
//
// Covers: the live stream (opened by the background, client=chrome, reconnects and catches up),
// the status menu (status with expiry, status message presets, reset), People with presence dots,
// call states and phone-only extensions (BLF), favourites and the profile card, chats (direct from
// People, groups, announcement channels read-only), sending with bold text and @mentions, typing,
// "Seen", reactions, edit (Up arrow) and delete, picture upload and display, unread counts on the
// list, the tab and the toolbar badge, chat notifications (and quiet in Do not disturb and for
// muted chats), opening a chat from a notification, idle reporting, message search, and that
// signing out closes the stream.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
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

/** A small solid-colour PNG (so the picture has real pixels and a size). */
function png(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

const ALICE = "a11ce000-0000-4000-8000-000000000001";
const BOB = "b0b00000-0000-4000-8000-000000000002";
const CAROL = "ca201000-0000-4000-8000-000000000003";
const DAN = "da900000-0000-4000-8000-000000000004";
const ERIN = "e2140000-0000-4000-8000-000000000005";
const users = [
  { id: ALICE, email: "alice@acme.test", password: "Alice-Passw0rd!", display_name: "Alice Agent", roles: ["agent"], extension: "1001", title: "Support agent", department: "Support" },
  { id: BOB, email: "bob@acme.test", password: "x", display_name: "Bob Builder", roles: ["agent"], extension: "1002", title: "Sales agent", department: "Sales" },
  { id: CAROL, email: "carol@acme.test", password: "x", display_name: "Carol Lead", roles: ["supervisor"], extension: "1003", title: "Team lead", department: "Support" },
  { id: DAN, email: "dan@acme.test", password: "x", display_name: "Dan Remote", roles: ["agent"], extension: null, title: "Back office" },
  { id: ERIN, email: "erin@acme.test", password: "x", display_name: "Erin Ops", roles: ["developer"], extension: "1005" },
  { id: "f0000000-0000-4000-8000-0000000000ff", email: "lobby@acme.test", password: null, display_name: "Lobby phone", roles: [], extension: "1099", directoryOnly: true, label: "Reception" },
];
const api = await startApi({ tenant: TENANT, users, wssUrl: `wss://127.0.0.1:${deadPort}`, collab: true });
const collab = api.collab;

const profile = mkdtempSync(join(tmpdir(), "zc-collab-"));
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
  await sleep(350);
  await page.screenshot({ path: join(process.env.E2E_SHOTS, `chat-${name}.png`) });
};
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 15_000 }));
const extId = new URL(sw.url()).host;
const popup = await ctx.newPage();
const open = async () => {
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForLoadState("domcontentloaded");
};
const tab = (id) => popup.locator(`[data-tab="${id}"]`);
const fits = async (where) => {
  const w = await popup.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(w <= 360, `${where}: content is ${w}px wide in a 360px popup`);
};
const notes = () => sw.evaluate(() => chrome.notifications.getAll());
const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
const aliceStreams = () => collab.streamsOf(ALICE);
const lastMessage = (convId) => collab.messages.get(convId).at(-1);
const directWith = (id) => [...collab.convs.values()].find((c) => c.kind === "direct" && c.members.some((m) => m.user_id === id) && c.members.some((m) => m.user_id === ALICE));
const bubbles = () => popup.getByTestId("message");

console.log(`extension ${extId}, API ${api.url}\n`);

// Colleagues: Bob online in the web app, Carol on a call, Erin in DND with a message, Dan offline.
collab.online(BOB, "web");
collab.online(CAROL, "desktop");
collab.setCall("1003", "on_call");
collab.online(ERIN, "android");
collab.setStatus(ERIN, "dnd", { text: "Focus time", emoji: "🎧" });

await step("signs in; the background opens the live presence stream as Chrome", async () => {
  await open();
  await popup.getByLabel("Server").fill(api.url);
  await popup.getByLabel("E-mail").fill("alice@acme.test");
  await popup.getByLabel("Password").fill("Alice-Passw0rd!");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByTestId("extension").filter({ hasText: "1001" }).waitFor();
  await until("stream from chrome", () => aliceStreams().length === 1 && aliceStreams()[0].client === "chrome");
  await popup.getByTestId("status-button").waitFor();
  await until("header shows Available", async () => (await popup.getByTestId("header-presence").textContent()) === "Available");
  assert.deepEqual(await popup.locator('[role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-tab"))), ["keypad", "people", "chats", "voicemail", "recent", "queue"]);
  const link = await sw.evaluate(() => chrome.storage.session.get("collabLink"));
  assert.equal(link.collabLink.state, "live");
  await fits("header");
});

await step("status menu: Do not disturb for an hour, a status message preset, then reset", async () => {
  await popup.getByTestId("status-button").click();
  await popup.getByTestId("status-menu").waitFor();
  await shot(popup, "1-status-menu");
  await popup.getByTestId("status-clear").selectOption("1h");
  await popup.locator('[data-status="dnd"]').click();
  await until("menu closed", async () => (await popup.getByTestId("status-menu").count()) === 0);
  const p = collab.profiles.get(ALICE);
  assert.equal(p.status, "dnd");
  const mins = (Date.parse(p.status_until) - Date.now()) / 60_000;
  assert.ok(mins > 55 && mins <= 60, `until in about an hour (${mins})`);
  await until("header DND", async () => (await popup.getByTestId("header-presence").textContent()) === "Do not disturb");
  assert.equal(await popup.locator('[data-testid="status-button"] .pdot').getAttribute("data-presence"), "dnd");

  await popup.getByTestId("status-button").click();
  await popup.getByTestId("edit-status-message").click();
  await popup.getByRole("button", { name: /In a meeting/ }).click();
  assert.equal(await popup.getByTestId("status-message-input").inputValue(), "In a meeting");
  assert.equal(await popup.getByTestId("message-clear").inputValue(), "1h");
  await shot(popup, "2-status-message");
  await popup.getByTestId("save-status-message").click();
  await until("message saved", () => collab.profiles.get(ALICE).message === "In a meeting");
  assert.equal(collab.profiles.get(ALICE).message_emoji, "📅");
  await popup.keyboard.press("Escape");
  await popup.getByTestId("header-status-message").filter({ hasText: "📅 In a meeting" }).waitFor();
  await fits("status");

  await popup.getByTestId("status-button").click();
  await popup.locator('[data-status="auto"]').click();
  await until("auto again", () => collab.profiles.get(ALICE).status === "auto");
  await until("header Available", async () => (await popup.getByTestId("header-presence").textContent()) === "Available");
});

await step("People: presence dots, call state, chat-only people, phone-only extension (BLF), live updates", async () => {
  await tab("people").click();
  await popup.getByTestId("people-list").waitFor();
  const row = (id) => popup.locator(`li[data-user="${id}"]`);
  await row(BOB).locator('.pdot[data-presence="available"]').waitFor();
  await row(CAROL).getByText("On a call").waitFor();
  assert.equal(await row(CAROL).locator(".pdot").getAttribute("data-presence"), "busy");
  await row(ERIN).getByText("🎧 Focus time").waitFor();
  assert.equal(await row(ERIN).locator(".pdot").getAttribute("data-presence"), "dnd");
  // Dan has no extension: in the list for chat, without a call button.
  await row(DAN).getByText("Offline").waitFor();
  assert.equal(await row(DAN).getByRole("button", { name: /^Call / }).count(), 0);
  assert.equal(await row(DAN).getByRole("button", { name: "Chat with Dan Remote" }).count(), 1);
  // The lobby phone has no person: its dot is the extension's call state.
  const lobby = popup.locator('li[data-ext="1099"]');
  await lobby.getByText("Ext 1099 · Free").waitFor();
  collab.setCall("1099", "ringing");
  await lobby.getByText("Ext 1099 · Ringing").waitFor();
  collab.setCall("1099", "idle");
  // Bob's phone rings: his row follows without a reload.
  collab.setCall("1002", "ringing");
  await row(BOB).getByText("Ringing").waitFor();
  collab.setCall("1002", "idle");
  await row(BOB).getByText("Available").waitFor();
  await fits("people");
  await shot(popup, "3-people");
  await popup.locator('[data-filter="available"]').click();
  await until("only available", async () => (await popup.locator("li[data-user]").count()) === 1);
  await popup.locator('[data-filter="all"]').click();
});

await step("People: profile card and favourites", async () => {
  await popup.locator(`li[data-user="${BOB}"] .row-main`).click();
  const card = popup.getByTestId("profile-card");
  await card.waitFor();
  await card.getByText("Sales agent · Sales").waitFor();
  await card.getByText("bob@acme.test").waitFor();
  await shot(popup, "4-profile");
  await card.getByTestId("profile-favorite").click();
  await until("favourite stored", async () => (await sw.evaluate(() => 1)) && (await card.getByTestId("profile-favorite").getAttribute("aria-pressed")) === "true");
  await popup.keyboard.press("Escape");
  await until("card closed", async () => (await card.count()) === 0);
  await popup.locator("li.section").filter({ hasText: "Favourites" }).waitFor();
  const first = await popup.locator("li[data-user]").first().getAttribute("data-user");
  assert.equal(first, BOB, "favourites come first");
  await popup.locator('[data-filter="favorites"]').click();
  await until("one favourite", async () => (await popup.locator("li[data-user]").count()) === 1);
  await popup.locator('[data-filter="all"]').click();
  await shot(popup, "5-people-favourites");
});

let bobConv;
await step("chat from People: send with bold text; Bob types, replies and reads it", async () => {
  await popup.locator(`li[data-user="${BOB}"]`).getByRole("button", { name: "Chat with Bob Builder" }).click();
  await popup.getByTestId("chat-view").waitFor();
  assert.equal(await popup.getByTestId("chat-title").textContent(), "Bob Builder");
  await popup.getByTestId("chat-sub").filter({ hasText: "Available" }).waitFor();
  bobConv = directWith(BOB);
  assert.ok(bobConv, "direct chat created");
  const box = popup.getByTestId("composer");
  await box.fill("Hello **Bob**, can you take the Contoso call?");
  await box.press("Enter");
  await until("message stored", () => lastMessage(bobConv.id)?.body === "Hello **Bob**, can you take the Contoso call?");
  await popup.locator(".msg.mine .bubble b").filter({ hasText: "Bob" }).waitFor();
  assert.equal(await box.inputValue(), "", "composer cleared");
  assert.ok(collab.log.typing.some((t) => t.user === ALICE && t.conv === bobConv.id), "typing sent while writing");
  collab.typing(BOB, bobConv.id);
  await popup.getByTestId("chat-sub").filter({ hasText: "Bob is typing…" }).waitFor();
  collab.post(BOB, bobConv.id, "Sure, sending it over now 👍");
  await popup.locator(".msg.theirs").filter({ hasText: "Sure, sending it over now" }).waitFor();
  await popup.getByTestId("chat-sub").filter({ hasText: "Available" }).waitFor();
  await until("read sent", () => collab.log.reads.some((r) => r.user === ALICE && r.conv === bobConv.id && r.seq === bobConv.last_seq));
  collab.read(BOB, bobConv.id);
  await popup.getByTestId("seen").filter({ hasText: "Seen" }).waitFor();
  await fits("chat");
  await shot(popup, "6-chat");
});

await step("reactions both ways; edit with the Up arrow; delete asks first", async () => {
  const theirs = popup.locator(".msg.theirs").last();
  await theirs.hover();
  await theirs.getByTestId("react").click();
  await popup.getByRole("button", { name: "React 🙏" }).click();
  const bobMsg = collab.messages.get(bobConv.id).find((m) => m.sender_id === BOB);
  await until("reaction stored", () => bobMsg.reactions.some((r) => r.emoji === "🙏" && r.user_ids.includes(ALICE)));
  await theirs.locator(".reaction.on").filter({ hasText: "🙏" }).waitFor();
  const mine = collab.messages.get(bobConv.id).find((m) => m.sender_id === ALICE);
  collab.react(BOB, bobConv.id, mine.id, "❤️");
  await popup.locator(".msg.mine .reaction").filter({ hasText: "❤️" }).waitFor();

  const box = popup.getByTestId("composer");
  await box.focus();
  await box.press("ArrowUp");
  assert.equal(await box.inputValue(), "Hello **Bob**, can you take the Contoso call?");
  await box.fill("Hello **Bob**, can you take the Contoso call at 3?");
  await box.press("Enter");
  await until("edited", () => mine.body.endsWith("at 3?") && mine.edited_at);
  await popup.locator(".msg.mine .meta").filter({ hasText: "edited" }).waitFor();

  await box.fill("oops, wrong chat");
  await box.press("Enter");
  await until("sent", () => lastMessage(bobConv.id).body === "oops, wrong chat");
  const last = popup.locator(".msg.mine").last();
  await last.hover();
  await last.getByTestId("delete").click();
  await last.getByTestId("confirm-delete").click();
  await until("deleted", () => !!lastMessage(bobConv.id).deleted_at);
  await last.getByText("This message was deleted").waitFor();
  await shot(popup, "7-chat-reactions");
});

await step("pictures: attach, upload, send and show inline", async () => {
  const file = join(profile, "screen.png");
  writeFileSync(file, png(64, 40, [79, 70, 229]));
  await popup.getByTestId("file-input").setInputFiles(file);
  await popup.locator(".pfile.ready").waitFor();
  await popup.getByTestId("composer").fill("Here is the screen");
  await popup.getByTestId("send").click();
  await until("file sent", () => lastMessage(bobConv.id).files.length === 1);
  const f = lastMessage(bobConv.id).files[0];
  assert.equal(f.filename, "screen.png");
  assert.equal(f.width, 64);
  const img = popup.locator(".msg.mine").last().locator('[data-testid="picture"] img');
  await img.waitFor();
  await until("picture decoded", () => img.evaluate((el) => el.complete && el.naturalWidth === 64));
  await img.click();
  await popup.locator(".lightbox img").waitFor();
  await shot(popup, "8-picture");
  await popup.keyboard.press("Escape");
  await until("lightbox closed", async () => (await popup.locator(".lightbox").count()) === 0);
});

let group;
await step("a group: create with two people, @mention with the keyboard", async () => {
  await popup.getByTestId("chat-back").click();
  await popup.getByTestId("conv-list").waitFor();
  await popup.getByTestId("new-chat").click();
  await popup.getByTestId("new-chat-view").waitFor();
  await popup.locator(`.pick[data-user="${BOB}"]`).click();
  await popup.locator(`.pick[data-user="${CAROL}"]`).click();
  await popup.getByTestId("group-title").fill("Contoso escalation");
  await shot(popup, "9-new-group");
  await popup.getByTestId("start-chat").click();
  await popup.getByTestId("chat-title").filter({ hasText: "Contoso escalation" }).waitFor();
  group = [...collab.convs.values()].find((c) => c.title === "Contoso escalation");
  assert.equal(group.members.length, 3);
  await popup.locator(".sys").filter({ hasText: 'You created the group "Contoso escalation"' }).waitFor();
  const box = popup.getByTestId("composer");
  await box.pressSequentially("Thanks @Ca");
  await popup.getByTestId("mention-list").waitFor();
  await box.press("Enter");
  assert.equal(await box.inputValue(), "Thanks @Carol Lead ");
  await box.pressSequentially("for the help");
  await box.press("Enter");
  await until("mention stored", () => {
    const b = lastMessage(group.id)?.body;
    if (b === `Thanks <@${CAROL}> for the help`) return true;
    throw new Error(`last message: ${b}`);
  });
  assert.deepEqual(lastMessage(group.id).mentions, [CAROL]);
  await popup.locator(".msg.mine .mention").filter({ hasText: "@Carol Lead" }).waitFor();
  collab.post(CAROL, group.id, `No problem <@${ALICE}>, I'll call them back.`);
  await popup.locator(".msg.theirs .mention.me").filter({ hasText: "@Alice Agent" }).waitFor();
  await popup.locator(".msg.theirs .sender").filter({ hasText: "Carol Lead" }).waitFor();
  await fits("group");
  await shot(popup, "10-group");
});

await step("unread counts on the list, the Chats tab and the toolbar badge; notification opens the chat", async () => {
  await popup.getByTestId("chat-back").click();
  await popup.getByTestId("conv-list").waitFor();
  const before = Object.keys(await notes()).length;
  collab.post(BOB, bobConv.id, "Customer is on hold, line 2");
  const row = popup.locator(`li[data-conv="${bobConv.id}"]`);
  await row.getByTestId("conv-unread").filter({ hasText: "1" }).waitFor();
  await tab("chats").locator(".badge").filter({ hasText: "1" }).waitFor();
  // (The toolbar badge shows "!" here because this test has no SIP server; see the last step.)
  await until("unread total in the background", async () => (await sw.evaluate(() => chrome.storage.session.get("chatSummary"))).chatSummary?.unread === 1);
  const n = await until("chat notification", async () => {
    const all = await notes();
    return Object.keys(all).length > before && all[`chat:${bobConv.id}`] !== undefined ? all : null;
  });
  assert.ok(n);
  await shot(popup, "11-unread");
  // Clicking the notification opens the popup on that conversation and reads it.
  await sw.evaluate((id) => globalThis.__zcNotificationClick(`chat:${id}`), bobConv.id);
  await popup.getByTestId("chat-view").and(popup.locator(`[data-conv="${bobConv.id}"]`)).waitFor();
  await until("read after opening", () => bobConv.members.find((m) => m.user_id === ALICE).last_read_seq === bobConv.last_seq);
  await until("unread cleared", async () => (await sw.evaluate(() => chrome.storage.session.get("chatSummary"))).chatSummary?.unread === 0);
  await until("tab badge cleared", async () => (await tab("chats").locator(".badge").count()) === 0);
});

await step("no notifications while viewing the chat, in Do not disturb, or for a muted chat (except mentions)", async () => {
  const count = async () => Object.keys(await notes()).filter((k) => k.startsWith("chat:")).length;
  await sw.evaluate(() => chrome.notifications.getAll().then((all) => Promise.all(Object.keys(all).map((id) => chrome.notifications.clear(id)))));
  // Viewing Bob's chat: his message shows, no notification.
  collab.post(BOB, bobConv.id, "Thanks!");
  await popup.locator(".msg.theirs").filter({ hasText: "Thanks!" }).waitFor();
  await sleep(600);
  assert.equal(await count(), 0, "no notification for the chat on screen");
  await popup.getByTestId("chat-back").click();
  // Do not disturb.
  collab.setStatus(ALICE, "dnd");
  await until("dnd", async () => (await popup.getByTestId("header-presence").textContent()) === "Do not disturb");
  collab.post(BOB, bobConv.id, "Are you there?");
  await popup.locator(`li[data-conv="${bobConv.id}"]`).getByTestId("conv-unread").waitFor();
  await sleep(600);
  assert.equal(await count(), 0, "quiet in DND");
  collab.setStatus(ALICE, "auto");
  // Muted group: quiet, but a mention still notifies.
  await popup.locator(`li[data-conv="${group.id}"] .conv`).click();
  await popup.getByTestId("chat-menu").click();
  await popup.getByTestId("mute-conv").click();
  await until("muted", () => group.members.find((m) => m.user_id === ALICE).muted);
  await popup.getByTestId("chat-back").click();
  collab.post(BOB, group.id, "lunch anyone?");
  await sleep(800);
  assert.equal(await count(), 0, "muted group is quiet");
  collab.post(BOB, group.id, `<@${ALICE}> can you check ticket 4411?`);
  await until("mention notifies", async () => (await notes())[`chat:${group.id}`]);
  const n = (await notes())[`chat:${group.id}`];
  assert.ok(n, "a notification for the mention");
  await popup.locator(`li[data-conv="${group.id}"] .mention-badge`).waitFor();
  await shot(popup, "12-list");
});

await step("announcement channel: members read and react but do not post", async () => {
  const ch = collab.group(CAROL, [ALICE, BOB], "Team news", "announcement");
  collab.post(CAROL, ch.id, "New queue hours from Monday: 8 to 6.");
  const row = popup.locator(`li[data-conv="${ch.id}"]`);
  await row.waitFor();
  await row.locator(".conv").click();
  await popup.getByTestId("read-only").waitFor();
  assert.equal(await popup.getByTestId("composer").count(), 0);
  const msg = popup.locator(".msg.theirs").last();
  await msg.hover();
  await msg.getByTestId("react").click();
  await popup.getByRole("button", { name: "React 👍" }).click();
  await until("reacted", () => lastMessage(ch.id).reactions.some((r) => r.emoji === "👍"));
  await popup.getByTestId("chat-back").click();
});

await step("idle after 5 minutes reports away; activity reports back", async () => {
  await sw.evaluate(() => globalThis.__zcIdle("idle"));
  await until("idle reported", () => collab.log.activity.some((a) => a.user === ALICE && a.idle === true && a.connection_id === aliceStreams()[0]?.id));
  await until("header Away", async () => (await popup.getByTestId("header-presence").textContent()) === "Away");
  await sw.evaluate(() => globalThis.__zcIdle("active"));
  await until("active reported", () => collab.log.activity.some((a) => a.user === ALICE && a.idle === false));
  await until("header Available", async () => (await popup.getByTestId("header-presence").textContent()) === "Available");
});

await step("a dropped stream reconnects and the open chat catches up", async () => {
  await popup.locator(`li[data-conv="${bobConv.id}"] .conv`).click();
  await popup.getByTestId("chat-view").waitFor();
  const streams = collab.log.streams;
  collab.dropStreams();
  await until("stream gone", () => aliceStreams().length === 0, 5000, 50);
  // Bob writes while Alice is disconnected.
  collab.post(BOB, bobConv.id, "Posted while you were offline");
  await until("reconnected", () => collab.log.streams > streams && aliceStreams().length === 1, 15_000);
  await popup.locator(".msg.theirs").filter({ hasText: "Posted while you were offline" }).waitFor({ timeout: 10_000 });
  await popup.getByTestId("chat-back").click();
});

await step("message search finds text in any chat", async () => {
  await popup.getByTestId("chat-search").fill("contoso");
  await popup.getByTestId("search-hits").waitFor();
  const hits = await popup.getByTestId("search-hits").locator("li").count();
  assert.ok(hits >= 1);
  await shot(popup, "13-search");
  await popup.getByTestId("search-hits").locator("li").first().locator("button").click();
  await popup.getByTestId("chat-view").waitFor();
  await popup.getByTestId("chat-back").click();
  await popup.getByTestId("chat-search").fill("");
});

await step("settings has chat notification and sound switches; signing out closes the stream", async () => {
  await tab("settings").click();
  await popup.getByTestId("chat-notifications").waitFor();
  assert.equal(await popup.getByTestId("chat-sound").isChecked(), true);
  await popup.getByTestId("chat-sound").click();
  await until("saved", async () => (await sw.evaluate(() => chrome.storage.local.get("settings"))).settings?.chatSound === false);
  await fits("settings");
  await popup.getByRole("button", { name: "Sign out" }).click();
  await popup.getByRole("button", { name: "Sign in" }).waitFor();
  await until("stream closed", () => aliceStreams().length === 0);
  const s = await sw.evaluate(() => chrome.storage.session.get(["chatSummary", "collabLink"]));
  assert.equal(s.chatSummary, undefined);
});

await step("chat-only account (no extension): unread messages show on the toolbar badge", async () => {
  await popup.getByLabel("E-mail").fill("dan@acme.test");
  await popup.getByLabel("Password").fill("x");
  await popup.getByRole("button", { name: "Sign in" }).click();
  await tab("chats").waitFor();
  await until("dan stream", () => collab.streamsOf(DAN).length === 1);
  assert.equal(await tab("voicemail").count(), 0);
  collab.directFrom(BOB, DAN, "Welcome to the team, Dan!");
  await until("toolbar badge 1", async () => (await badge()) === "1");
  assert.equal(await sw.evaluate(() => chrome.action.getTitle({})), "ZenConnect: 1 unread message");
  const color = await sw.evaluate(() => chrome.action.getBadgeBackgroundColor({}));
  assert.deepEqual(color.slice(0, 3), [79, 70, 229], "brand colour for ordinary messages");
  collab.directFrom(BOB, DAN, `<@${DAN}> please read the onboarding doc`);
  await until("toolbar badge 2", async () => (await badge()) === "2");
  const red = await sw.evaluate(() => chrome.action.getBadgeBackgroundColor({}));
  assert.deepEqual(red.slice(0, 3), [220, 38, 38], "red when someone mentions you");
  await tab("chats").click();
  await popup.locator(".conv").first().click();
  await popup.getByTestId("chat-view").waitFor();
  await until("badge cleared", async () => (await badge()) === "");
  await shot(popup, "14-chat-only");
});

const passed = results.filter((r) => r.status === "pass").length;
console.log(`\n${passed}/${results.length} chat and presence checks passed`);
if (failed) {
  console.log("\n--- browser console (last 40 lines) ---");
  console.log(consoleLines.slice(-40).join("\n"));
}
await ctx.close();
api.stop();
process.exit(failed ? 1 : 0);
