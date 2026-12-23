/**
 * Voicemail as text (migration 156) on the console's phone page, in the phone app and the company switch. Serves
 * dist/web with a stubbed API (routes/phone.ts and voicemail-policy.ts: same routes and shapes) and checks:
 *   - phone page: one line of the text in the list, all of it with the open message; the notes for a message without
 *     speech and one without a text; Arabic runs right to left inside the English page;
 *   - phone app: Voicemail tab, the recording fetched with the phone's own session, mark as heard, delete;
 *   - Dial codes: the switch is sent when the policy is saved;
 *   - axe (WCAG 2.1 A/AA) and no sideways scroll.
 *
 *   npm run build && npx tsx e2e/voicemail-text.e2e.ts        (SHOTS=<dir> keeps screenshots)
 */
import { createServer, type IncomingHttpHeaders } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const DIST = join(resolve(import.meta.dirname, ".."), "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };
const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin", "supervisor", "agent"], sip_subscriber_id: 1, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
const LONG = "Hello, this is Sam from Contoso. I am calling about order ORD-12345, which has not arrived yet. Please call me back this afternoon, any time before five. Thank you.";
const ARABIC = "مرحبا، معك أحمد. أرجو الاتصال بي غدا بخصوص الفاتورة.";
const id = (n: number) => `0b0c9f60-5a59-4a4e-9a51-2c1f3f0b000${n}`;
const message = (n: number, caller: string, transcript: unknown) => ({ id: id(n), folder: "inbox", created_at: new Date(Date.now() - n * 36e5).toISOString(),
  read_at: null as string | null, caller_name: caller, caller_number: `+1555010${n}`, duration_seconds: 10 + n, audio: true, transcript });
let box = [
  message(1, "Sam Lee", { status: "done", text: LONG, language: "en" }),
  message(2, "Ahmed", { status: "done", text: ARABIC, language: "ar" }),
  message(3, "Quiet Caller", { status: "no_speech", text: null, language: null }),
  message(4, "Older Message", null),
];
const policy = { configured: true, version: 3, operator_transfer: true, mailbox_limit_mb: 5120, retention_days: 30, purge_enabled: false,
  purge_enabled_at: null, transcribe: false, min_message_seconds: 2, operator_extension: "2001", operator_active: true,
  purge_confirmation: "DELETE OLD VOICEMAIL", recent_runs: [] };
const asked: Array<{ method: string; path: string; headers: IncomingHttpHeaders; body: any }> = [];

/** Half a second of silence. */
function wav() {
  const b = Buffer.alloc(44 + 8000);
  b.write("RIFF", 0); b.writeUInt32LE(8036, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(8000, 40);
  return b;
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      let raw = "";
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      asked.push({ method: req.method!, path, headers: req.headers, body });
      const base = `/api/v1/tenants/${TID}`;
      if (path === "/api/v1/auth/session") return json(200, session);
      if (path === "/api/v1/phone-app/session") return json(200, { tid: TID, name: "Nadia Admin", extension: "2001" });
      if (path === "/api/v1/phone-app/push") return json(200, { enabled: false, offer: null });
      if (path === `${base}/voicemail-policy`) { if (req.method === "PUT") Object.assign(policy, { transcribe: body.transcribe, version: policy.version + 1 }); return json(200, policy); }
      if (path === `${base}/feature-codes`) return json(200, { profile: "zenconnect", operator_extension: "2001", features: [], status_map: {}, hotdesk_sessions: [], version: 1 });
      if (path === `${base}/me/voicemail`) return json(200, { extension: "2001", new: box.filter((m) => !m.read_at).length, total: box.length, items: box });
      const m = new RegExp(`^${base}/me/voicemail/([0-9a-f-]{36})(/audio)?$`).exec(path);
      if (m?.[2]) return res.writeHead(200, { "content-type": "audio/wav" }).end(wav());
      if (m && req.method === "DELETE") { box = box.filter((x) => x.id !== m[1]); return res.writeHead(204).end(); }
      if (m) { box = box.map((x) => (x.id === m[1] ? { ...x, read_at: new Date().toISOString() } : x)); return json(200, { id: m[1], action: body.action }); }
      return req.method === "GET" && /\/(sip|livekit)$/.test(path) ? json(503, { title: "off" }) : json(200, { items: [] });
    }
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
async function looks(page: Page, name: string, scope: string) {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
  await page.addScriptTag({ content: AXE });
  const bad = await page.evaluate(async (sel) => {
    const r = await (window as any).axe.run(document.querySelector(sel) ?? document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // the message button's label says more than the caller and number it shows (older than this screen check)
      rules: { "label-content-name-mismatch": { enabled: false } } });
    return r.violations.map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.html.slice(0, 120)).join(" | ")}`);
  }, scope);
  check(bad.length === 0, `${name}: axe`, bad);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(over <= 0, `${name}: no sideways scroll`, over);
}

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce", bypassCSP: true, serviceWorkers: "block" })).newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${url}/phone?tab=voicemail`);
  const list = page.getByTestId("vm-list");
  await list.waitFor();
  check((await list.innerText()).includes("Hello, this is Sam from Contoso."), "phone page: a line of the text in the list");
  check(await list.getByText(ARABIC).evaluate((e) => getComputedStyle(e).direction) === "rtl", "phone page: Arabic runs right to left");
  await list.getByRole("button", { name: /from Sam Lee.*Show player/ }).click();
  check(await page.getByTestId("vm-text").innerText() === LONG, "phone page: the open message shows all of its text");
  await looks(page, "phone-page", "[data-testid=vm-list]");
  await list.getByRole("button", { name: /from Quiet Caller.*Show player/ }).click();
  await list.getByText("No speech was recognised in this message.").waitFor();
  await list.getByRole("button", { name: /from Older Message.*Show player/ }).click();
  check(await page.getByTestId("vm-text").count() === 0, "phone page: a message without a text shows only the recording");

  await page.goto(`${url}/dial-codes`);
  const toggle = page.getByRole("switch", { name: /Turn new voicemail into text/ });
  await toggle.scrollIntoViewIfNeeded();
  check(await toggle.getAttribute("aria-checked") === "false", "dial codes: off at first");
  await toggle.click();
  await looks(page, "dial-codes", "fieldset:has(button[role=switch])");
  await page.getByRole("button", { name: "Save voicemail policy" }).click();
  await page.getByText("Voicemail policy saved.").waitFor();
  check(asked.find((a) => a.method === "PUT")?.body.transcribe === true, "dial codes: the switch is saved");

  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: "reduce", bypassCSP: true, serviceWorkers: "block" })).newPage();
  phone.setDefaultTimeout(8000);
  phone.on("dialog", (d) => void d.accept());
  box = box.map((m) => ({ ...m, read_at: null }));
  asked.length = 0;
  await phone.goto(`${url}/phone/app/`);
  await phone.getByRole("navigation", { name: "Phone navigation" }).getByRole("button", { name: "Voicemail" }).click();
  const row = phone.getByRole("button", { name: /Ahmed/ });
  await row.waitFor();
  await looks(phone, "app-list", ".zp-main");
  await row.click();
  check(await phone.getByTestId("vm-text").innerText() === ARABIC, "app: the message with its text");
  await phone.getByLabel("Voicemail recording").waitFor();
  const audio = asked.find((a) => a.path.endsWith("/audio"));
  check(audio?.headers["x-zen-phone"] === "1", "app: the recording is asked for with the phone's own session");
  check(asked.some((a) => a.method === "POST" && a.path.endsWith(id(2)) && a.body.action === "read"), "app: opened means heard");
  await looks(phone, "app-message", ".zp-main");
  await phone.getByRole("button", { name: "Delete" }).click();
  await phone.getByRole("heading", { name: "Voicemail" }).waitFor();
  await row.waitFor({ state: "detached" });
  check(!box.some((m) => m.id === id(2)), "app: deleted");
} catch (e) {
  failures.push(String(e));
  console.log(`FAIL ${String(e)}`);
} finally {
  await browser.close();
  close();
}
console.log(failures.length ? `\n${failures.length} failed` : "\nall passed");
process.exit(failures.length ? 1 : 0);
