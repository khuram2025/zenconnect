/**
 * Team page, Teams-style (chats, teams and channels, threaded posts, Activity), end to end: the real console
 * (API + built web app) and the real collab service (Go, built from services/collab) on a fresh database with
 * every migration. People, teams, channels and posts are made through the API as four colleagues; Sara uses
 * the page in Chromium. Checks:
 *   - the rail: Chats, Teams and channels (General first, private teams with a lock), filters, search;
 *   - a channel at /team/<team>/<channel>: posts with subject and importance, the thread under a post (latest
 *     replies, "more replies"), replying inline and in the thread panel (?thread=), live posts from others;
 *   - Start a post with a subject and Important, sent with Ctrl+Enter;
 *   - Activity: a mention and a reply from colleagues arrive live, open the channel at the thread; Saved;
 *   - a chat: bubbles (mine on the right), Video / Call / Meet buttons, sending, a meeting card with Join;
 *   - Create a team (General made for it), Add a channel, Manage team (members, owner);
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px on the channel with its thread, and on a chat.
 *
 *   npm run build && TEST_PG_ADMIN_URL=... npx tsx e2e/team.e2e.ts
 *
 * COLLAB_BIN=<path> uses a built collab binary (else `go build` makes one). SHOTS=<dir> saves screenshots.
 */
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const APP_PORT = Number(process.env.E2E_PORT ?? 8097);
const COLLAB_PORT = Number(process.env.E2E_COLLAB_PORT ?? 8117);
const SHOTS = process.env.SHOTS ?? "";
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const PASS = "Team-Passw0rd!";
const REPO = resolve(import.meta.dirname, "../../..");

let step = 0;
function ok(cond: unknown, what: string, detail?: unknown): asserts cond {
  step++;
  if (!cond) throw new Error(`check ${step} failed: ${what}${detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2).slice(0, 3000)}`}`);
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
    p.on("console", (m) => {
      if (m.type() === "error" && !/Failed to load resource|\/sip\/ws/.test(m.text())) console.log(`  [${who} console] ${m.text().slice(0, 300)}`);
    });
  });
  return ctx;
}

/** A colleague using the API through the console (cookie session, the console signs the service token). */
async function signIn(email: string) {
  const r = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "zenconnect" }, body: JSON.stringify({ email, password: PASS }) });
  if (!r.ok) throw new Error(`login ${email}: ${r.status} ${await r.text()}`);
  const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
  return async <T = Record<string, any>>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${ORIGIN}/api/v1${path}`, {
      method, headers: { cookie, "x-requested-with": "zenconnect", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (res.status === 204 ? null : await res.json()) as T;
  };
}

function collabBinary(): string {
  if (process.env.COLLAB_BIN) return process.env.COLLAB_BIN;
  const out = join(mkdtempSync(join(tmpdir(), "zc-collab-")), "collab");
  execFileSync("go", ["build", "-o", out, "./cmd/collab"], { cwd: resolve(REPO, "services/collab"), stdio: "inherit" });
  return out;
}

async function axe(page: Page) {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; help: string; nodes: Array<{ target: unknown; failureSummary?: string }> }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
    return r.violations.map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.slice(0, 3).map((n) => ({ target: n.target, why: (n.failureSummary ?? "").split("\n").slice(0, 3).join(" ") })) }));
  });
}

async function main() {
  const dbi = await freshDatabase();
  const pgHost = process.env.TEST_PGHOST ?? dbi.host;
  process.env.COLLAB_URL = `http://127.0.0.1:${COLLAB_PORT}`;
  const cfg = loadConfig({
    NODE_ENV: "test", PGHOST: pgHost, PGPORT: String(dbi.port), POSTGRES_DB: dbi.name,
    ZC_DEPLOYMENT: "multi", APP_DB_USER: "zen_app", APP_DB_PASSWORD: "test-app-pass", WEB_ROOT: resolve(import.meta.dirname, "../dist/web"),
  });
  const db = new Db(cfg.db);
  const { issuer } = await TokenIssuer.create(null);
  const bus = await Bus.create(null);
  const live = new LiveHub(bus, db, { simulate: false });
  const app = await buildApp({ cfg, db, sessions: new MemorySessions(3600), issuer, bus, live });
  app.log.level = "warn";
  await app.listen({ port: APP_PORT, host: "127.0.0.1" });

  const dsn = `postgres://zen_app:test-app-pass@/${dbi.name}?host=${encodeURIComponent(pgHost)}&port=${dbi.port}&sslmode=disable`;
  let collab: ChildProcess | null = spawn(collabBinary(), [], {
    env: { ...process.env, COLLAB_ADDR: `127.0.0.1:${COLLAB_PORT}`, COLLAB_DATABASE_URL: dsn, AUTH_JWKS_URL: `${ORIGIN}/api/v1/auth/jwks.json`, AUTH_JWKS_FILE: "", NATS_URL: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let collabLog = "";
  collab.stderr!.on("data", (d: Buffer) => { collabLog = (collabLog + d.toString()).slice(-4000); });
  collab.on("exit", (code) => { if (code) console.log(`collab exited ${code}\n${collabLog}`); collab = null; });

  let browser: Browser | null = null;
  try {
    await waitHttp(`http://127.0.0.1:${COLLAB_PORT}/healthz`);
    const root = await (async () => {
      const creds = await bootstrapAdmin(db);
      const r = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "zenconnect" }, body: JSON.stringify(creds) });
      const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
      return async (path: string, body: unknown) => {
        const res = await fetch(`${ORIGIN}/api/v1${path}`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-requested-with": "zenconnect" }, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
        return res.json() as Promise<Record<string, any>>;
      };
    })();
    const tid = (await root("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).id as string;
    const person = async (ext: string, email: string, name: string, roles: string[]) => {
      const e = (await root(`/tenants/${tid}/extensions`, { extension: ext, display_name: name })).id;
      return (await root(`/tenants/${tid}/users`, { email, display_name: name, roles, password: PASS, sip_subscriber_id: e })).id as string;
    };
    const sara = await person("2101", "sara@acme.test", "Sara Malik", ["agent", "supervisor", "tenant_admin"]);
    const omar = await person("2002", "omar@acme.test", "Omar Khalid", ["agent"]);
    const priya = await person("2003", "priya@acme.test", "Priya Menon", ["agent"]);
    const daniel = await person("2004", "daniel@acme.test", "Daniel Ross", ["agent"]);
    const C = `/svc/collab/tenants/${tid}`;
    const asSara = await signIn("sara@acme.test");
    const asOmar = await signIn("omar@acme.test");
    const asPriya = await signIn("priya@acme.test");
    const asDaniel = await signIn("daniel@acme.test");

    // ---- seed: two teams, a channel, posts with threads, a direct chat ----
    const care = await asSara("POST", `${C}/teams`, { name: "Customer care", description: "Front line for calls, chat and WhatsApp.", visibility: "public", color: "teal", user_ids: [omar, priya, daniel] });
    ok(typeof care.id === "string", "Sara made the Customer care team", care);
    const chans = (await asSara<{ items: Array<Record<string, any>> }>("GET", `${C}/conversations?include_channels=true`)).items;
    const general = chans.find((x) => x.kind === "channel" && x.team_id === care.id && x.is_general)!;
    ok(general && general.title === "General", "the team has its General channel", chans);
    const esc = await asSara("POST", `${C}/teams/${care.id}/channels`, { name: "Escalations", description: "Calls and chats that need a supervisor." });
    const vip = await asOmar("POST", `${C}/teams`, { name: "VIP desk", visibility: "private", color: "violet", user_ids: [sara] });
    const post = (who: typeof asSara, conv: string, body: Record<string, unknown>) => who("POST", `${C}/conversations/${conv}/messages`, body);
    const handover = await post(asOmar, general.id, { subject: "Morning shift handover", body: "Three things for the next shift:\n- Billing queue is still above 2 minutes\n- **WhatsApp** templates were approved\n- Callback list is in the CRM" });
    await post(asPriya, general.id, { thread_root: handover.id, body: "Thanks Omar, I'll take the callbacks." });
    await post(asDaniel, general.id, { thread_root: handover.id, body: "Billing should calm down after 11." });
    await asSara("PUT", `${C}/conversations/${general.id}/messages/${handover.id}/reactions/${encodeURIComponent("👍")}`);
    await post(asPriya, general.id, { body: "New refund script is live. Read it before your next call, please." });
    const dm = await asOmar("POST", `${C}/conversations`, { kind: "direct", user_ids: [sara] });
    await post(asOmar, dm.id, { body: "Hi Sara, can you join a customer call on 2002 in five minutes?" });
    await post(asSara, dm.id, { body: "Yes, ping me when you're ready." });
    await post(asOmar, dm.id, { kind: "meeting", meta: { code: "abc-defg-hij", title: "Customer call prep" } });

    browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
    const ctx = watch(await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone", "camera"], bypassCSP: true, reducedMotion: "reduce" }), "sara");
    const login = await ctx.request.post(`${ORIGIN}/api/v1/auth/login`, { data: { email: "sara@acme.test", password: PASS }, headers: { "x-requested-with": "zenconnect" } });
    ok(login.ok(), "Sara signs in");
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/acme/team`);

    // ---- the rail ----
    const rail = page.getByTestId("team-rail");
    await rail.waitFor();
    await eventually("the rail lists both teams", async () => (await rail.getByTestId("rail-team").allInnerTexts()).join("|").includes("VIP desk") && (await rail.getByTestId("rail-team").allInnerTexts()).join("|").includes("Customer care"));
    const careChannels = await rail.getByTestId("rail-channel").allInnerTexts();
    ok(careChannels[0]?.includes("General") && careChannels.some((t) => t.includes("Escalations")), "channels under the team, General first", careChannels);
    ok(await rail.getByTestId("rail-team").filter({ hasText: "VIP desk" }).getByLabel("Private").isVisible(), "the private team shows a lock");
    ok((await rail.getByTestId("rail-chat").allInnerTexts()).some((t) => t.includes("Omar Khalid")), "the chat with Omar is under Chats");
    await page.getByRole("button", { name: "Channels", exact: true }).click();
    ok((await rail.getByTestId("rail-chat").count()) === 0 && (await rail.getByTestId("rail-channel").count()) >= 3, "the Channels filter hides chats");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await shot(page, "01-team-home");

    // ---- a channel with a threaded post ----
    await rail.getByTestId("rail-channel").filter({ hasText: "General" }).first().click();
    await page.waitForURL(/\/acme\/team\/customer-care\/general$/);
    ok(true, "the channel opens at /team/customer-care/general");
    const card = page.getByTestId("channel-post").filter({ hasText: "Morning shift handover" });
    await card.waitFor();
    const cardText = await card.innerText();
    ok(cardText.includes("Billing should calm down") && cardText.includes("I'll take the callbacks"), "the post shows its latest replies", cardText);
    ok(await card.getByRole("button", { name: /👍 1/ }).isVisible(), "Sara's reaction shows on the post");
    ok((await page.getByTestId("channel-post").last().innerText()).includes("refund script"), "newest post is at the bottom");
    await shot(page, "02-channel-posts");

    // reply inline under the post
    await card.getByTestId("post-reply").click();
    const inline = card.getByRole("textbox", { name: "Reply" });
    await inline.fill("Great work, both of you.");
    await inline.press("Enter");
    await eventually("an inline reply joins the post's thread", async () => (await card.innerText()).includes("Great work, both of you."));
    await eventually("the post now says 1 more reply", async () => /1 more repl/i.test(await card.innerText()));

    // the thread panel
    await card.getByTestId("open-thread").click();
    await page.waitForURL(/\?thread=/);
    const panel = page.getByTestId("thread-panel");
    await panel.waitFor();
    await eventually("the thread panel lists the post and all three replies", async () => {
      const t = await panel.innerText();
      return t.includes("Morning shift handover") && t.includes("I'll take the callbacks") && t.includes("calm down after 11") && t.includes("Great work");
    });
    const threadBox = panel.getByRole("textbox", { name: "Reply in thread" });
    await threadBox.fill("Handover noted. Thanks all.");
    await threadBox.press("Enter");
    await eventually("a reply in the panel shows in the panel", async () => (await panel.innerText()).includes("Handover noted."));
    // a colleague replies live
    await post(asOmar, general.id, { thread_root: handover.id, body: `Thanks <@${sara}>, one more: the CRM export runs at noon.` });
    await eventually("a colleague's reply arrives live in the open thread", async () => (await panel.innerText()).includes("CRM export runs at noon"));
    await shot(page, "03-thread-panel");
    await page.reload();
    await panel.waitFor();
    ok(page.url().includes("?thread="), "the thread stays open after a reload (it is in the address)");
    await panel.getByRole("button", { name: "Close thread" }).click();
    await eventually("closing the thread drops it from the address", async () => !page.url().includes("thread="));

    // ---- Start a post: subject + Important, Ctrl+Enter ----
    await page.getByTestId("start-post").click();
    await page.getByRole("textbox", { name: "Subject" }).fill("Holiday rota");
    await page.getByRole("button", { name: "Set importance" }).click();
    await page.getByRole("button", { name: /^Important/ }).click();
    const postBox = page.getByRole("textbox", { name: /^Post in General/ });
    await postBox.fill("Please add your days off to the rota by Friday.");
    await postBox.press("Control+Enter");
    const rota = page.getByTestId("channel-post").filter({ hasText: "Holiday rota" });
    await rota.waitFor();
    ok((await rota.innerText()).includes("IMPORTANT") || (await rota.innerText()).toLowerCase().includes("important"), "the new post has its subject and the Important flag", await rota.innerText());
    // The page shows the post at once ("Posting…"); the server has it a moment later.
    const rotaMsg = await eventually("the server stored the post with its subject", async () =>
      (await asSara<{ items: Array<Record<string, any>> }>("GET", `${C}/conversations/${general.id}/messages?posts=true&limit=10`)).items.find((m) => m.subject === "Holiday rota"));
    ok(rotaMsg?.priority === "important" && rotaMsg.thread_root === null, "the stored post is important and starts a thread", rotaMsg);

    // ---- live posts in another channel and Activity ----
    await post(asDaniel, esc.id, { body: `<@${sara}> a caller on 2004 is asking for a manager about order 5521.`, priority: "urgent" });
    await eventually("the Escalations channel marks new activity in the rail", async () => {
      const row = rail.getByTestId("rail-channel").filter({ hasText: "Escalations" });
      return (await row.getByLabel("You were mentioned").count()) > 0 || (await row.getByLabel("New posts").count()) > 0;
    });
    await page.getByRole("tab", { name: /Activity/ }).click();
    const acts = page.getByTestId("activity-item");
    await eventually("Activity lists the mention and the thread reply", async () => {
      const all = (await acts.allInnerTexts()).join("\n");
      return all.includes("order 5521") && all.includes("CRM export");
    });
    await shot(page, "04-activity");
    await acts.filter({ hasText: "order 5521" }).first().click();
    await page.waitForURL(/\/acme\/team\/customer-care\/escalations/);
    ok(true, "a mention opens its channel");
    ok(await page.getByTestId("channel-meet").isVisible(), "a channel has Meet now");
    const urgent = page.getByTestId("channel-post").filter({ hasText: "order 5521" });
    await urgent.waitFor();
    ok((await urgent.innerText()).toLowerCase().includes("urgent"), "the urgent post shows its flag");

    // save a post, then find it in Activity > Saved
    await urgent.hover();
    await urgent.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Save this message" }).click();
    await page.getByRole("tab", { name: /Activity/ }).click();
    await page.getByTestId("activity-list").getByRole("button", { name: "Saved", exact: true }).click();
    await eventually("the post is under Activity > Saved", async () => (await page.getByTestId("activity-list").innerText()).includes("order 5521"));
    await page.getByRole("tab", { name: /^Chat/ }).click();

    // ---- a chat ----
    await rail.getByTestId("rail-chat").filter({ hasText: "Omar Khalid" }).click();
    await page.waitForURL(/\/acme\/team\/[a-z-]+$/);
    await page.getByTestId("chat-title").waitFor();
    ok(await page.getByTestId("chat-video").isVisible() && await page.getByTestId("chat-call").isVisible(), "a one-to-one chat has Video and Call (Omar's extension)");
    ok((await page.getByTestId("chat-call").getAttribute("aria-label")) === "Call Omar Khalid", "Call names the colleague");
    // The messages arrive after the chat's title.
    const join = page.getByTestId("meeting-card").getByRole("link", { name: /Join Customer call prep/ }).or(page.getByTestId("meeting-card").getByRole("button", { name: /Join Customer call prep/ }));
    await eventually("a meeting started in the chat shows as a card with Join", () => join.isVisible());
    const msgs = page.getByTestId("chat-message");
    const mineBefore = await msgs.filter({ hasText: "ping me when you're ready" }).getAttribute("data-mine");
    ok(mineBefore === "true", "my messages are marked as mine (right side)", mineBefore);
    const box = page.getByRole("textbox", { name: /^Message Omar/ });
    await box.fill("On my way.");
    await box.press("Enter");
    await eventually("a sent message shows in the chat", async () => (await msgs.filter({ hasText: "On my way." }).count()) === 1);
    await post(asOmar, dm.id, { body: "Thanks!" });
    await eventually("Omar's reply arrives live", async () => (await msgs.filter({ hasText: "Thanks!" }).count()) === 1);
    await shot(page, "05-chat");

    // ---- create a team, add a channel, manage it ----
    await page.getByTestId("team-new").click();
    await page.getByRole("menuitem", { name: "Create a team" }).click();
    await page.getByLabel("Team name").fill("Night shift");
    await page.getByRole("dialog").getByRole("button", { name: /Priya Menon/ }).click();
    await page.getByTestId("create-team-submit").click();
    await eventually("the new team shows in the rail with its General channel", async () => (await rail.getByTestId("rail-team").allInnerTexts()).join("|").includes("Night shift"));
    const night = rail.getByTestId("rail-team").filter({ hasText: "Night shift" });
    await night.getByRole("button", { name: "Night shift options" }).click();
    await page.getByRole("menuitem", { name: "Add a channel" }).click();
    await page.getByLabel("Channel name").fill("Handover notes");
    await page.getByTestId("add-channel-submit").click();
    await page.waitForURL(/\/acme\/team\/night-shift\/handover-notes$/);
    ok(true, "a new channel opens at /team/night-shift/handover-notes");
    const priyaTeams = (await asPriya<{ items: Array<Record<string, any>> }>("GET", `${C}/teams`)).items;
    ok(priyaTeams.some((t) => t.name === "Night shift") && !priyaTeams.some((t) => t.name === "VIP desk"), "Priya sees Night shift but not the private VIP desk", priyaTeams.map((t) => t.name));
    const priyaConvs = (await asPriya<{ items: Array<Record<string, any>> }>("GET", `${C}/conversations?include_channels=true`)).items;
    ok(priyaConvs.some((c) => c.title === "Handover notes"), "a new channel includes the team's members");
    const plain = (await asPriya<{ items: Array<Record<string, any>> }>("GET", `${C}/conversations`)).items;
    ok(!plain.some((c) => c.kind === "channel"), "older apps (no include_channels) still get chats only");

    await rail.getByTestId("rail-team").filter({ hasText: "Customer care" }).getByRole("button", { name: "Customer care options" }).click();
    await page.getByRole("menuitem", { name: /Add people and manage|Manage team/ }).first().click();
    const manage = page.getByRole("dialog");
    await eventually("Manage team lists members with Sara as owner", async () => {
      const t = await manage.innerText();
      return t.includes("Omar Khalid") && t.includes("Priya Menon") && t.includes("Daniel Ross") && /Owner/.test(t);
    });
    await shot(page, "06-manage-team");
    await page.keyboard.press("Escape");

    // ---- axe: channel + thread, and a chat, light and dark, 320/768/1440 ----
    // Sara's session is reused (sign-in allows 10 tries a minute from one address).
    const signedIn = await ctx.storageState();
    for (const theme of ["light", "dark"] as const) {
      for (const width of [320, 768, 1440]) {
        const c2 = watch(await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true, storageState: signedIn }), `axe-${theme}-${width}`);
        await c2.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
        const p = await c2.newPage();
        await p.goto(`${ORIGIN}/acme/team/customer-care/general?thread=${handover.id}`);
        await p.getByTestId("thread-panel").getByText("calm down after 11").waitFor();
        const v1 = await axe(p);
        ok(v1.length === 0, `axe ${theme} ${width}px: channel with its thread`, v1);
        if (width === 1440) await shot(p, `07-channel-thread-${theme}`);
        await p.goto(`${ORIGIN}/acme/team/${dm.id}`);
        await p.getByTestId("chat-message").first().waitFor();
        const v2 = await axe(p);
        ok(v2.length === 0, `axe ${theme} ${width}px: chat`, v2);
        if (width === 320) await shot(p, `08-chat-phone-${theme}`);
        if (width === 1440) {
          await p.goto(`${ORIGIN}/acme/team`);
          await p.getByTestId("team-rail").waitFor();
          await p.getByRole("tab", { name: /Activity/ }).click();
          await p.getByTestId("activity-item").first().waitFor();
          const v3 = await axe(p);
          ok(v3.length === 0, `axe ${theme} ${width}px: Activity`, v3);
        }
        await c2.close();
      }
    }
    void vip;
    console.log(`team e2e: ${step} checks passed`);
  } finally {
    await browser?.close();
    collab?.kill();
    await app.close();
    await db.close?.();
    await dbi.drop().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
