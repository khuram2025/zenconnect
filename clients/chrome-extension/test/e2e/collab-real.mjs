// The extension against the REAL collab service (services/collab), not the stand-in: starts a
// throw-away PostgreSQL with the repository's schema and migrations, seeds a tenant with people,
// builds and runs collab with a test key set, and puts the console API stand-in in front of it as
// web-admin's proxy does (/api/v1/svc/collab/... with a minted EdDSA service token, the live
// stream piped). Bob acts through collab's API directly. Needs Go and the PostgreSQL server
// binaries (GitHub's Ubuntu runners have both); skips without them.
//
//   npm run e2e:collab-real
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startApi } from "./fake-api.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");
const extDir = join(here, "..", "..", "dist-test");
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
const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
function bin(name) {
  try {
    return execFileSync("which", [name], { encoding: "utf8" }).trim();
  } catch {
    const base = "/usr/lib/postgresql";
    if (!existsSync(base)) return null;
    const v = readdirSync(base).sort().at(-1);
    const p = v && join(base, v, "bin", name);
    return p && existsSync(p) ? p : null;
  }
}

const [initdb, pgctl, psql, go] = ["initdb", "pg_ctl", "psql", "go"].map(bin);
if (!initdb || !pgctl || !psql || (!go && !process.env.COLLAB_BIN)) {
  console.log("::warning::collab-real: needs Go and the PostgreSQL server binaries; skipped");
  process.exit(0);
}

// ---- PostgreSQL ------------------------------------------------------------------------------
const work = mkdtempSync(join(tmpdir(), "zc-real-"));
chmodSync(work, 0o755);
const asPg = process.getuid?.() === 0 ? ["runuser", "-u", "postgres", "--"] : [];
const sh = (args, opts = {}) => execFileSync(asPg.length ? asPg[0] : args[0], asPg.length ? [...asPg.slice(1), ...args] : args.slice(1), { encoding: "utf8", ...opts });
const pgdir = join(work, "pg");
if (asPg.length) {
  execFileSync("mkdir", ["-p", pgdir]);
  const ids = execFileSync("id", ["-u", "postgres"], { encoding: "utf8" }).trim();
  const gid = execFileSync("id", ["-g", "postgres"], { encoding: "utf8" }).trim();
  chownSync(pgdir, Number(ids), Number(gid));
}
const pgPort = await freePort();
sh([initdb, "-D", join(pgdir, "data"), "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-instructions"]);
sh([pgctl, "-D", join(pgdir, "data"), "-l", join(pgdir, "log"), "-o", `-p ${pgPort} -k ${pgdir} -c listen_addresses=127.0.0.1`, "-w", "start"]);
const admin = `postgres://postgres@127.0.0.1:${pgPort}/zc`;
const q = (url, ...args) => execFileSync(psql, [url, "-v", "ON_ERROR_STOP=1", "-qAtX", ...args], { encoding: "utf8", env: { ...process.env, PGOPTIONS: "-c client_min_messages=warning" } }).trim();
q(`postgres://postgres@127.0.0.1:${pgPort}/postgres`, "-c", "CREATE DATABASE zc");
q(admin, "-v", "app_user=zen_app", "-v", "app_pass=test-only", "-v", "db_name=zc", "-f", join(root, "deploy/compose/initdb/sql/001_schema.sql"));
q(admin, "-c", "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
for (const f of readdirSync(join(root, "deploy/compose/migrations")).filter((x) => x.endsWith(".sql")).sort()) q(admin, "-1", "-f", join(root, "deploy/compose/migrations", f));

const TENANT = { slug: "acme", name: "Acme", domain: "acme.test" };
TENANT.id = q(admin, "-c", `INSERT INTO tenants (slug, name, sip_domain) VALUES ('acme', 'Acme', 'acme.test') RETURNING id`).split("\n")[0];
const seed = [
  { key: "alice", name: "Alice Agent", ext: "1001", role: "agent", password: "Alice-Passw0rd!" },
  { key: "bob", name: "Bob Builder", ext: "1002", role: "agent", password: "x" },
  { key: "carol", name: "Carol Lead", ext: "1003", role: "supervisor", password: "x" },
];
const users = seed.map((p) => {
  const sub = q(admin, "-c", `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES ('${TENANT.id}', '${p.ext}', 'acme.test', repeat('0', 32), repeat('0', 32), '${p.name}') RETURNING id`).split("\n")[0];
  const id = q(admin, "-c", `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id) VALUES ('${TENANT.id}', '${p.key}@acme.test', '${p.name}', '$argon2id$dummy', ARRAY['${p.role}'], ${sub}) RETURNING id`).split("\n")[0];
  return { id, email: `${p.key}@acme.test`, password: p.password, display_name: p.name, roles: [p.role], extension: p.ext };
});
const [ALICE, BOB] = users;

// ---- collab ----------------------------------------------------------------------------------
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const jwk = publicKey.export({ format: "jwk" });
writeFileSync(join(work, "jwks.json"), JSON.stringify({ keys: [{ ...jwk, kid: "e2e", use: "sig", alg: "EdDSA" }] }));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function mint(u) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "EdDSA", typ: "JWT", kid: "e2e" });
  const body = b64({ iss: "zenconnect", sub: u.id, aud: "collab", tid: TENANT.id, roles: u.roles, iat: now, exp: now + 120, jti: randomUUID() });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }))).toString("base64url")}`;
}
let collabBin = process.env.COLLAB_BIN;
if (!collabBin) {
  collabBin = join(work, "collab");
  execFileSync(go, ["build", "-o", collabBin, "./cmd/collab"], { cwd: join(root, "services/collab"), stdio: "inherit" });
}
const collabPort = await freePort();
const collabUrl = `http://127.0.0.1:${collabPort}`;
const collabLog = [];
const proc = spawn(collabBin, [], {
  env: { ...process.env, COLLAB_ADDR: `127.0.0.1:${collabPort}`, COLLAB_DATABASE_URL: `postgres://zen_app:test-only@127.0.0.1:${pgPort}/zc`, AUTH_JWKS_FILE: join(work, "jwks.json"), AUTH_ISSUER: "zenconnect", AUTH_AUDIENCE: "collab", NATS_URL: "" },
});
proc.stdout.on("data", (d) => collabLog.push(String(d)));
proc.stderr.on("data", (d) => collabLog.push(String(d)));
await until("collab ready", async () => (await fetch(`${collabUrl}/readyz`)).ok, 20_000);

/** Bob (and others) use collab's API directly, as their own apps would. */
async function as(u, method, path, body) {
  const r = await fetch(`${collabUrl}/api/v1/tenants/${TENANT.id}/${path}`, { method, headers: { authorization: `Bearer ${mint(u)}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

// ---- the extension ---------------------------------------------------------------------------
const deadPort = await freePort();
const api = await startApi({ tenant: TENANT, users, wssUrl: `wss://127.0.0.1:${deadPort}`, collabProxy: { url: collabUrl, mint } });
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "zc-real-chrome-")), {
  channel: process.env.CHROMIUM_PATH ? undefined : "chromium",
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: process.env.E2E_HEADED !== "1",
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  viewport: { width: 360, height: 600 },
});
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 15_000 }));
const extId = new URL(sw.url()).host;
const popup = await ctx.newPage();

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
const aliceSeenByBob = () => as(BOB, "GET", `people/${ALICE.id}`).then((p) => p.presence);
console.log(`extension ${extId}, collab ${collabUrl}, PostgreSQL :${pgPort}\n`);

await step("sign-in opens the live stream: Bob sees Alice online in Chrome", async () => {
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.getByLabel("Server").fill(api.url);
  await popup.getByLabel("E-mail").fill(ALICE.email);
  await popup.getByLabel("Password").fill(ALICE.password);
  await popup.getByRole("button", { name: "Sign in" }).click();
  await popup.getByTestId("status-button").waitFor();
  await until("alice online in chrome", async () => (await aliceSeenByBob()).clients.includes("chrome"));
  assert.equal((await aliceSeenByBob()).availability, "available");
});

await step("status menu: Do not disturb and a status message reach collab", async () => {
  await popup.getByTestId("status-button").click();
  await popup.locator('[data-status="dnd"]').click();
  await until("bob sees dnd", async () => (await aliceSeenByBob()).availability === "dnd");
  await popup.getByTestId("status-button").click();
  await popup.getByTestId("edit-status-message").click();
  await popup.getByTestId("status-message-input").fill("Back at 3");
  await popup.getByTestId("save-status-message").click();
  await until("bob sees the message", async () => (await aliceSeenByBob()).message === "Back at 3");
  await popup.locator('[data-status="auto"]').click();
  await until("auto", async () => (await aliceSeenByBob()).availability === "available");
});

await step("People shows Bob's presence live; favourites are stored", async () => {
  await as(BOB, "PUT", "me/status", { status: "busy" });
  await popup.locator('[data-tab="people"]').click();
  const bob = popup.locator(`li[data-user="${BOB.id}"]`);
  await bob.locator('.pdot[data-presence="busy"]').waitFor();
  await as(BOB, "PUT", "me/status", { status: "available" });
  await bob.locator('.pdot[data-presence="available"]').waitFor();
  await bob.locator(".row-main").click();
  await popup.getByTestId("profile-favorite").click();
  await until("favourite", async () => (await as(ALICE, "GET", `people/${BOB.id}`)).favorite === true);
  await popup.keyboard.press("Escape");
});

let conv;
await step("a direct chat both ways, with typing, a mention and Seen", async () => {
  await popup.locator(`li[data-user="${BOB.id}"]`).getByRole("button", { name: `Chat with ${BOB.display_name}` }).click();
  await popup.getByTestId("chat-view").waitFor();
  await popup.getByTestId("composer").fill("Hi **Bob**, can you take line 2?");
  await popup.getByTestId("composer").press("Enter");
  conv = await until("conversation", async () => (await as(BOB, "GET", "conversations")).items.find((c) => c.kind === "direct"));
  const mine = await until("bob gets it", async () => (await as(BOB, "GET", `conversations/${conv.id}/messages`)).items.find((m) => m.body === "Hi **Bob**, can you take line 2?"));
  assert.equal(mine.sender_id, ALICE.id);
  await as(BOB, "POST", `conversations/${conv.id}/typing`);
  await popup.getByTestId("chat-sub").filter({ hasText: "Bob is typing…" }).waitFor();
  await as(BOB, "POST", `conversations/${conv.id}/messages`, { body: `On it <@${ALICE.id}>`, client_id: "bob-1" });
  await popup.locator(".msg.theirs .mention.me").filter({ hasText: "@Alice Agent" }).waitFor();
  const c = await as(BOB, "GET", `conversations/${conv.id}`);
  await as(BOB, "POST", `conversations/${conv.id}/read`, { seq: c.last_seq });
  await popup.getByTestId("seen").waitFor();
  await until("alice read it", async () => (await as(ALICE, "GET", `conversations/${conv.id}`)).me.unread === 0);
});

await step("a picture upload reaches Bob byte for byte", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNk+M8ABUwMDAwMDAwMDAAkJwEDRVLDcQAAAABJRU5ErkJggg==", "base64");
  const file = join(work, "tiny.png");
  writeFileSync(file, png);
  await popup.getByTestId("file-input").setInputFiles(file);
  await popup.locator(".pfile.ready").waitFor();
  await popup.getByTestId("send").click();
  const m = await until("message with file", async () => (await as(BOB, "GET", `conversations/${conv.id}/messages`)).items.find((x) => x.files.length));
  const r = await fetch(`${collabUrl}/api/v1/tenants/${TENANT.id}/conversations/${conv.id}/files/${m.files[0].id}`, { headers: { authorization: `Bearer ${mint(BOB)}` } });
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  await until("picture shown", () => popup.locator('.msg.mine [data-testid="picture"] img').evaluate((el) => el.complete && el.naturalWidth === 2));
});

await step("unread, notification and badge from a message while on the list; reaction and idle", async () => {
  await popup.getByTestId("chat-back").click();
  await as(BOB, "POST", `conversations/${conv.id}/messages`, { body: "Customer is waiting", client_id: "bob-2" });
  await popup.locator(`li[data-conv="${conv.id}"]`).getByTestId("conv-unread").filter({ hasText: "1" }).waitFor();
  await until("notification", async () => (await sw.evaluate(() => chrome.notifications.getAll()))[`chat:${conv.id}`]);
  await popup.locator(`li[data-conv="${conv.id}"] .conv`).click();
  const msg = popup.locator(".msg.theirs").last();
  await msg.hover();
  await msg.getByTestId("react").click();
  await popup.getByRole("button", { name: "React 👍" }).click();
  await until("reaction stored", async () => (await as(BOB, "GET", `conversations/${conv.id}/messages`)).items.at(-1).reactions.some((r) => r.emoji === "👍" && r.user_ids.includes(ALICE.id)));
  await sw.evaluate(() => globalThis.__zcIdle("idle"));
  await until("bob sees alice away (idle)", async () => (await aliceSeenByBob()).activity === "idle");
  await sw.evaluate(() => globalThis.__zcIdle("active"));
  await until("active again", async () => (await aliceSeenByBob()).availability === "available");
});

const passed = results.filter((r) => r.status === "pass").length;
console.log(`\n${passed}/${results.length} checks against the real collab service passed`);
if (failed) console.log(`--- collab log ---\n${collabLog.join("").split("\n").slice(-30).join("\n")}`);
await ctx.close();
api.stop();
proc.kill();
try { sh([pgctl, "-D", join(pgdir, "data"), "-m", "immediate", "stop"]); } catch { /* already down */ }
process.exit(failed ? 1 : 0);
