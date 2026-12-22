/**
 * Screen recording from end to end (docs/adr/0169), with nothing stood in for but the phone system: a real database,
 * NATS, the recordings service, this console's server and a browser that captures a real (virtual) screen.
 *
 *   - an administrator turns it on; an agent sees the notice, agrees and shares their screen;
 *   - the screen is recorded during a call and not between calls;
 *   - what is on the screen during a payment, a pause and after the call was passed on is in no stored frame:
 *     the page turns magenta, cyan and yellow then, and every frame of every part is looked at;
 *   - nothing on the disk is readable, and the call recording is encrypted as well;
 *   - a reviewer sees the picture next to the sound, in step with it, with the reason where there is none;
 *   - an agent who withdraws is no longer recorded.
 *
 *   npm run build
 *   TEST_PG_ADMIN_URL=postgres://postgres@127.0.0.1:5433/postgres xvfb-run -s "-screen 0 1440x900x24" npx tsx e2e/screen-recording.e2e.ts
 *
 * Needs Go (it builds the recordings service and a NATS server) and Xvfb. SHOTS=<folder> keeps pictures of the screens.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, StringCodec } from "nats";
import { bootstrapAdmin, client, freshDatabase, makeApp } from "../server/test/helpers.js";
import { parseKeyRing } from "../server/src/lib/at-rest.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;

const ROOT = resolve(import.meta.dirname, "..");
const REC = resolve(ROOT, "../recordings");
const work = mkdtempSync(join(tmpdir(), "zc-screen-"));
const files = join(work, "recordings");
mkdirSync(files);
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (s: string) => console.log(`- ${s}`);
async function until<T>(what: string, fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
  }
}
const port = () => 20_000 + Math.floor(Math.random() * 20_000);

let dbi: Awaited<ReturnType<typeof freshDatabase>> | undefined;
let h: Awaited<ReturnType<typeof makeApp>> | undefined;
let browser: import("playwright").Browser | undefined;
let failed = false;
try {
  // ---- the services
  for (const [name, pkg] of [["nats", "github.com/nats-io/nats-server/v2"], ["recordings", "./cmd/recordings"]] as const) {
    execFileSync("go", ["build", "-o", join(work, `${name}-server`), pkg], { cwd: REC, stdio: "inherit" });
  }
  const natsPort = port();
  children.push(spawn(join(work, "nats-server"), ["-a", "127.0.0.1", "-p", String(natsPort), "-js", "-sd", join(work, "js")], { stdio: "ignore" }));
  const nc = await until("NATS", () => connect({ servers: `127.0.0.1:${natsPort}` }).catch(() => null));
  await (await nc.jetstreamManager()).streams.add({ name: "ZC_CALL", subjects: ["zc.*.call.*"] });

  dbi = await freshDatabase();
  h = await makeApp(dbi, { webRoot: join(ROOT, "dist/web"), deployment: "appliance" });
  writeFileSync(join(work, "jwks.json"), JSON.stringify(h.issuer.jwks()));
  const key = `k1:${randomBytes(32).toString("base64")}`;
  h.cfg.recordingsDir = files;
  h.cfg.recordingKeys = parseKeyRing(key, "RECORDING_KEYS");
  const recPort = port();
  const pgHost = process.env.TEST_PGHOST ?? dbi.host; // a socket folder in ci.sh
  children.push(spawn(join(work, "recordings-server"), [], {
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      PATH: process.env.PATH, RECORDINGS_ADDR: `127.0.0.1:${recPort}`, RECORDINGS_DIR: files, RECORDING_KEYS: key, RECORDING_ENCRYPTION: "on",
      DATABASE_URL: `postgres://zen_app:test-app-pass@/${dbi.name}?host=${encodeURIComponent(pgHost)}&port=${dbi.port}&sslmode=disable`, NATS_URL: `nats://127.0.0.1:${natsPort}`,
      AUTH_JWKS_FILE: join(work, "jwks.json"), LOG_LEVEL: "warn",
    },
  }));
  process.env.RECORDINGS_URL = `http://127.0.0.1:${recPort}`;
  await until("recordings service", () => fetch(`${process.env.RECORDINGS_URL}/healthz`).then((r) => r.ok).catch(() => false));
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  const origin = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;

  // ---- the company: an administrator and an agent
  const root = client(h.app);
  const boot = await bootstrapAdmin(h.db);
  assert.equal((await root.login(boot.email, boot.password)).status, 200);
  const tid = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id as string;
  const PW = "Test-Passw0rd!";
  await root.post(`/tenants/${tid}/extensions`, { extension: "1001", display_name: "Alice Example" });
  const sip = (await dbi.admin.query("SELECT id FROM sip_subscribers WHERE username = '1001'")).rows[0].id;
  for (const [email, name, roles, ext] of [["boss@acme.test", "Bo Admin", ["tenant_admin"], null], ["alice@acme.test", "Alice Example", ["agent"], sip]] as const) {
    const r = await root.post(`/tenants/${tid}/users`, { email, display_name: name, roles, password: PW, ...(ext ? { sip_subscriber_id: ext } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }

  // ---- the phone system
  const sc = StringCodec();
  const say = (m: { respond: (b: Uint8Array) => boolean }, v: unknown) => m.respond(sc.encode(JSON.stringify(v)));
  let onCall: string[] = [];
  let callId = "";
  let began = 0;
  nc.subscribe("zc.*.call.cmd.parties", { callback: (_e, m) => { say(m, { ok: true, extensions: onCall, pci: false }); } });
  nc.subscribe("zc.*.call.cmd.recording", { callback: (_e, m) => {
    const d = JSON.parse(sc.decode(m.data)).data as { call_id: string; action: string };
    if (d.action === "start") began = Date.now();
    say(m, { ok: true, path: `acme.test/20261222/${d.call_id}.wav`, state: d.action === "pause" ? "paused" : d.action === "stop" ? "stopped" : "recording", already: false, channel_roles: ["customer", "agent"] });
  } });
  const js = nc.jetstream();
  const event = (kind: string, data: Record<string, unknown>) => js.publish(`zc.${tid}.call.${kind}`, sc.encode(JSON.stringify({
    specversion: "1.0", id: randomUUID(), type: `zc.call.${kind}`, source: "e2e", time: new Date().toISOString(), tenantid: tid, correlationid: callId,
    subject: `call/${callId}`, datacontenttype: "application/json", dataschema: `zc.call.${kind}/v1`, data: { call_id: callId, ...data },
  })));

  // ---- the browser
  browser = await chromium.launch({
    headless: false, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ["--auto-select-desktop-capture-source=Entire screen", "--window-size=1440,900", "--window-position=0,0", "--autoplay-policy=no-user-gesture-required", "--disable-background-networking"],
  });
  const errors: string[] = [];
  const signIn = async (email: string): Promise<Page> => {
    const page = await (await browser!.newContext({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: shots ? 2 : 1, serviceWorkers: "block" })).newPage();
    page.on("pageerror", (e) => errors.push(`${email}: ${e.message}`));
    await page.goto(`${origin}/login`);
    await page.fill("#email", email);
    await page.fill("#password", PW);
    await page.click("button[type=submit]");
    await page.waitForURL((u) => u.pathname !== "/login");
    return page;
  };
  const shot = async (page: Page, name: string) => {
    if (!shots) return;
    await sleep(500); // dialogs fade in
    await page.screenshot({ path: join(shots, `${name}.png`) });
  };

  step("an administrator turns screen recording on");
  const admin = await signIn("boss@acme.test");
  await admin.goto(`${origin}/recording`);
  const card = admin.getByTestId("screen-policy-card");
  await card.getByRole("combobox").first().click();
  await admin.getByRole("option", { name: /Everybody's/ }).click();
  await card.getByLabel("Notice").scrollIntoViewIfNeeded().catch(() => undefined);
  await card.getByRole("button", { name: "Save" }).click();
  await admin.getByText("Screen recording saved.").waitFor();
  await admin.getByTestId("encryption-card").getByText(/recordings are encrypted/).waitFor();

  step("the agent reads the notice, agrees and shares their screen");
  const agent = await signIn("alice@acme.test");
  await agent.bringToFront();
  const sign = agent.getByTestId("screen-sign");
  await sign.click();
  assert.match(await agent.getByTestId("screen-notice").innerText(), /Your screen is recorded while you are on a recorded call/);
  await shot(agent, "2-agent-notice");
  await agent.getByRole("button", { name: "I agree" }).click();
  await agent.getByRole("button", { name: "Share my screen" }).click();
  await agent.locator('[data-testid=screen-sign][data-state=ok]').waitFor();
  const parts = async () => (await dbi!.admin.query("SELECT id, started_at, ended_at, status FROM rec_screen_parts WHERE status = 'ready' ORDER BY started_at")).rows as Array<{ id: string; started_at: Date; ended_at: Date }>;
  await sleep(4000);
  assert.equal((await parts()).length, 0, "recorded without a call");

  // The whole page in one colour: what must not be seen later.
  const paint = (color: string | null) => agent.evaluate((c) => {
    document.getElementById("e2e-paint")?.remove();
    if (!c) return;
    const d = document.createElement("div");
    d.id = "e2e-paint";
    d.style.cssText = `position:fixed;inset:0;z-index:99999;background:${c}`;
    document.body.append(d);
  }, color);
  const recording = agent.locator('[data-testid=screen-sign][data-state=recording]');
  const recorded = async (ms: number) => { await recording.waitFor({ timeout: 8000 }); await sleep(ms); };

  step("a call: the screen is recorded");
  callId = randomUUID();
  onCall = ["1001"];
  const started = new Date();
  await event("answered", { direction: "inbound", answered_by_extension: "1001", extensions: ["1001"] });
  await recorded(6000);
  await shot(agent, "3-agent-recording");

  step("a payment: nothing of it is kept");
  const paid = Date.now();
  await event("payment_pause", { paused: true, at: new Date(paid).toISOString() });
  await paint("#ff00ff");
  await agent.getByText("Screen paused: payment").waitFor();
  await sleep(4000);
  await paint(null);
  await event("payment_pause", { paused: false, at: new Date().toISOString() });
  const paidUntil = Date.now();
  await recorded(6000);

  step("the agent pauses the recording");
  const act = (action: string) => agent.evaluate(async ([url, a]) => (await fetch(url!, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "zenconnect" }, body: JSON.stringify({ action: a }) })).status,
    [`/api/v1/svc/recordings/tenants/${tid}/calls/${callId}/recording`, action]);
  const paused = Date.now();
  assert.equal(await act("pause"), 200);
  await paint("#00ffff");
  await sleep(4000);
  await paint(null);
  assert.equal(await act("resume"), 200);
  const resumed = Date.now();
  await recorded(18_000); // long enough for a second part without a pause

  step("the call goes on with somebody else");
  onCall = ["1002"];
  await paint("#ffff00");
  await agent.locator('[data-testid=screen-sign][data-state=ok]').waitFor();
  await sleep(2500);
  onCall = [];
  const ended = new Date();
  await event("ended", { ended_at: ended.toISOString() });
  await sleep(2500);
  await paint(null);

  step("the recording is finished and encrypted");
  const rel = `acme.test/20261222/${callId}.wav`;
  const seconds = Math.round((ended.getTime() - began) / 1000);
  mkdirSync(join(files, "acme.test/20261222"), { recursive: true });
  writeFileSync(join(files, rel), tone(seconds));
  await event("recording_ready", { path: rel, duration_sec: seconds, channels: 2, started_at: new Date(began).toISOString() });
  await until("encrypted call recording", () => !readFileSync(join(files, rel)).includes("WAVE"));
  const stored = await parts();
  const has = (from: number, to: number) => stored.some((p) => p.started_at.getTime() >= from && p.ended_at.getTime() <= to);
  assert.ok(has(began, paid) && has(paidUntil, paused) && has(resumed, ended.getTime()), "a stretch of the call has no picture");
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
  const videos = walk(files).filter((f) => f.endsWith(".webm"));
  assert.equal(videos.length, stored.length);
  for (const f of videos) assert.ok(!readFileSync(f).includes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])), `${f} can be read`);
  for (const [from, to] of [[paid, paidUntil], [paused, resumed]] as const) {
    for (const p of stored) assert.ok(p.ended_at.getTime() <= from || p.started_at.getTime() >= to, "a part overlaps a pause");
  }

  step("no stored frame shows what was hidden");
  await dbi.admin.query(
    `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause, recording_path)
     VALUES ($1, $2, '+15550100', '+15550199', 'public', $3, $3, $4, $5, $5, 'NORMAL_CLEARING', $6)`, [tid, callId, started, ended, seconds, `${h.cfg.fsRecordingsDir}/${rel}`]);
  await dbi.admin.query(
    `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, destination_number, extensions, answered_by_extension, started_at, answered_at, ended_at, billsec)
     VALUES ($1, $2, 'inbound', '+15550100', '+15550199', '{1001}', '1001', $3, $3, $4, $5)`, [tid, callId, started, ended, seconds]);
  await admin.bringToFront();
  const base = `/api/v1/svc/recordings/tenants/${tid}/screen-recordings/${callId}`;
  // A string, so the test runner's compiler adds nothing to it.
  const frames = await admin.evaluate(`(async () => {
    const out = [];
    for (const id of ${JSON.stringify(stored.map((p) => p.id))}) {
      const v = document.createElement("video");
      v.muted = true;
      v.src = URL.createObjectURL(await (await fetch("${base}/parts/" + id)).blob());
      await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error("part does not play")); });
      const c = document.createElement("canvas"); c.width = 40; c.height = 24;
      const g = c.getContext("2d", { willReadFrequently: true });
      let last = -1;
      for (let t = 0; t < 40; t += 0.2) {
        v.currentTime = t;
        await new Promise((ok) => { v.onseeked = ok; setTimeout(ok, 1000); });
        if (v.currentTime === last || v.ended) break;
        last = v.currentTime;
        g.drawImage(v, 0, 0, 40, 24);
        const d = g.getImageData(20, 12, 1, 1).data;
        out.push([id, last, d[0], d[1], d[2]]);
      }
    }
    return out;
  })()`) as Array<[string, number, number, number, number]>;
  assert.ok(frames.length > 100, `frames looked at: ${frames.length}`);
  const hidden = frames.filter(([, , r, g, b]) => [r > 200 && g < 90 && b > 200, r < 90 && g > 200 && b > 200, r > 200 && g > 200 && b < 90].some(Boolean));
  assert.deepEqual(hidden, [], "hidden moments were stored");

  step("a reviewer sees it next to the call, in step with the sound");
  await admin.goto(`${origin}/intelligence/calls/${callId}`);
  await admin.getByTestId("screen-playback").waitFor();
  await admin.getByTestId("ci-play").click();
  const video = admin.getByTestId("screen-video");
  await video.waitFor();
  await video.evaluate((v) => v.scrollIntoView({ block: "end" }));
  await sleep(2500);
  const lag = async () => {
    const [clock, t, part] = await Promise.all([admin.getByTestId("ci-timeline").getAttribute("aria-valuenow"), video.evaluate((v: HTMLVideoElement) => v.currentTime), video.getAttribute("data-part")]);
    const p = stored.find((x) => x.id === part)!;
    return Math.abs((p.started_at.getTime() - began) / 1000 + t - Number(clock));
  };
  assert.ok((await lag()) < 1.3, `picture and sound are ${await lag()} s apart`); // the clock shows whole seconds
  await shot(admin, "4-playback");
  const goto = async (wall: number) => {
    const box = (await admin.getByTestId("ci-timeline").boundingBox())!;
    const total = Number(await admin.getByTestId("ci-timeline").getAttribute("aria-valuemax"));
    await admin.mouse.click(box.x + ((wall - began) / 1000 / total) * box.width, box.y + 25);
  };
  await admin.getByTestId("ci-play").click(); // pause
  await goto(paid + 2500);
  await admin.getByTestId("screen-gap").getByText("Not recorded: the caller was paying.").waitFor();
  await shot(admin, "5-playback-payment");
  const longest = stored.reduce((a, b) => (b.ended_at.getTime() - b.started_at.getTime() > a.ended_at.getTime() - a.started_at.getTime() ? b : a));
  await goto((longest.started_at.getTime() + longest.ended_at.getTime()) / 2);
  await video.waitFor();
  await until("the picture follows a jump", async () => (await lag()) < 1.3);
  const audit = await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'recording.screen_played'");
  assert.equal(audit.rows[0].n, 1, "one viewing is one line in the audit log");

  step("the settings page shows who agreed");
  await admin.goto(`${origin}/recording`);
  await admin.getByTestId("screen-consents").getByText("Alice Example").waitFor();
  if (shots) {
    await admin.getByTestId("screen-policy-card").screenshot({ path: join(shots, "1-settings.png") });
    await admin.getByTestId("encryption-card").screenshot({ path: join(shots, "6-encryption.png") });
  }

  step("an agent who withdraws is no longer recorded");
  await agent.bringToFront();
  await sign.click();
  await agent.getByRole("button", { name: "Turn off screen recording" }).click();
  await agent.getByText("Screen not recorded").waitFor();
  callId = randomUUID();
  onCall = ["1001"];
  await event("answered", { direction: "inbound", answered_by_extension: "1001", extensions: ["1001"] });
  await sleep(5000);
  assert.equal(await recording.count(), 0);
  assert.equal((await parts()).length, stored.length);
  assert.deepEqual(errors, []);
  await nc.close();
  console.log(`PASS screen recording: ${stored.length} parts, ${frames.length} frames looked at`);
} catch (e) {
  failed = true;
  console.error(e);
  if (shots) for (const c of browser?.contexts() ?? []) for (const p of c.pages()) await p.screenshot({ path: join(shots, `failed-${Date.now()}.png`) }).catch(() => undefined);
} finally {
  await browser?.close();
  for (const c of children) c.kill();
  await h?.close();
  await dbi?.drop();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

/** A quiet stereo tone as a WAV file. */
function tone(seconds: number): Buffer {
  const n = seconds * 8000;
  const b = Buffer.alloc(44 + n * 4);
  b.write("RIFF"); b.writeUInt32LE(36 + n * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(32_000, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { const v = Math.round(3000 * Math.sin(i / 6)); b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v >> 1, 46 + i * 4); }
  return b;
}
