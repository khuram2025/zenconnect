/**
 * Coaching on the Quality page (build plan P2-17), against a stub server. Checks:
 *   - supervisors: flagged moments with reason and time; Make a clip opens prefilled around the moment (10 s before,
 *     20 s after) and posts call, moment, title and span; the clip appears and plays only when asked (its own audio
 *     URL); Share posts the people picked; New plan posts the agent, title, clip and practice steps; Complete closes it;
 *   - AI moments (ADR 0060): off until an administrator switches it on; each shows the words it is about; Write feedback
 *     drafts from the moments picked (this agent's only), keeps the supervisor's own text, and sends only on Send; the
 *     agent reads it with the quotes and answers;
 *   - agents: "My coaching" without moments, their clips marked as their call or shared, ticking a plan step posts it;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px for both views and with a dialog open; no page errors.
 *
 *   npm run build && npx tsx e2e/coaching.e2e.ts
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const SUP = "00000000-0000-4000-8000-0000000000aa";
const ALICE = "00000000-0000-4000-8000-000000000002";
const BOB = "00000000-0000-4000-8000-000000000003";
const CALL = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b12";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

function wav(secs: number): Buffer {
  const rate = 8000, data = Buffer.alloc(secs * rate * 2), h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii"); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8, "ascii"); h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36, "ascii"); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const AUDIO = wav(10);

let who: "sup" | "agent" | "admin" = "sup";
let aiOn = false;
let feedback: Array<Record<string, unknown>> = [];
const aiMoments = () => [
  { id: "a1", call_id: CALL, source: "ai", agent_extension: "1001", agent_user_id: ALICE, agent_name: "Alice Haddad", kind: "improve", title: "Sent the customer elsewhere", detail: "The customer was told to write.",
    quote: "you have to write an e-mail for that", suggestion: "Next time, open the case yourself while the customer is on the line", at_ms: 6000, score_pct: null, status: "open", occurred_at: ago(3_600_000), clip_id: null, recorded: true },
  { id: "a2", call_id: CALL, source: "ai", agent_extension: "1001", agent_user_id: ALICE, agent_name: "Alice Haddad", kind: "praise", title: "Gave a clear next step", detail: "You named a day and a time.",
    quote: "سأتصل بك غدا الساعة العاشرة", suggestion: "Keep giving the customer an exact time.", at_ms: 20_000, score_pct: null, status: "open", occurred_at: ago(3_600_000), clip_id: null, recorded: true },
];
let moments: Array<Record<string, unknown>> = [];
let clips: Array<Record<string, unknown>> = [];
let plans: Array<Record<string, unknown>> = [];
const posted: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
const audioHits: string[] = [];
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const clip = (id: string, title: string, agent: string | null, aboutMe: boolean, shared: Array<{ user_id: string; name: string }> = []) => ({
  id, call_id: CALL, moment_id: null, agent_extension: "1001", agent_user_id: agent, agent_name: agent === ALICE ? "Alice Haddad" : "Bob Khan", title,
  note: "Ask for the date of birth first", start_ms: 11_000, end_ms: 41_000, created_by_name: "Sara Lead", created_at: ago(3_600_000), about_me: aboutMe,
  shared_with: shared.map((s) => ({ ...s, shared_at: ago(1000) })),
});
const reset = () => {
  posted.length = 0; audioHits.length = 0;
  moments = [
    { id: "m1", call_id: CALL, agent_extension: "1001", agent_user_id: ALICE, agent_name: "Alice Haddad", kind: "missed", title: "Verified the caller's identity",
      detail: "The agent read the balance out before checking who was calling", at_ms: 21_000, score_pct: 55, status: "open", occurred_at: ago(7_200_000), clip_id: null, recorded: true },
    { id: "m2", call_id: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b13", agent_extension: "1002", agent_user_id: BOB, agent_name: "Bob Khan", kind: "auto_fail", title: "Auto-fail on the scorecard",
      detail: "Weakest part: Compliance 20%", at_ms: null, score_pct: 40, status: "open", occurred_at: ago(9_000_000), clip_id: null, recorded: false },
  ];
  clips = [clip("c1", "Greeting done well", BOB, false)];
  plans = []; feedback = []; aiOn = false;
};
const session = () => who !== "agent"
  ? { user: { id: SUP, tenant_id: TID, email: "sara@northwind.demo", display_name: "Sara Lead", roles: who === "admin" ? ["tenant_admin"] : ["supervisor"], sip_subscriber_id: null, extension: null, recording_playback_allowed: true } }
  : { user: { id: ALICE, tenant_id: TID, email: "alice@northwind.demo", display_name: "Alice Haddad", roles: ["agent"], sip_subscriber_id: null, extension: "1001", recording_playback_allowed: true } };
const PEOPLE = [
  { id: ALICE, name: "Alice Haddad", roles: ["agent"], extension: "1001" },
  { id: BOB, name: "Bob Khan", roles: ["agent"], extension: "1002" },
  { id: "00000000-0000-4000-8000-0000000000ab", name: "Omar Lead", roles: ["supervisor"], extension: null },
];

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
      const body = (f: (b: Record<string, unknown>) => void) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { const v = JSON.parse(b || "{}"); posted.push({ path, method: req.method ?? "", body: v }); f(v); }); };
      const cb = `/api/v1/tenants/${TID}/coaching`;
      if (path === "/api/v1/auth/session") return json(200, { ...session(), tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
        site: { deployment: "appliance", company_id: TID, setup_needed: false } });
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: true }] });
      if (path === `${cb}/moments`) return who !== "agent" ? json(200, { items: moments.filter((m) => m.status === "open"), days: 30 }) : json(403, { title: "Forbidden", status: 403 });
      if (path === `${cb}/settings`) return req.method === "PUT" ? body((b) => { aiOn = b.ai_moments === true; json(200, { ai_moments: aiOn, can_change: true }); }) : json(200, { ai_moments: aiOn, can_change: who === "admin" });
      if (path === `${cb}/feedback` && req.method === "POST") return body((b) => {
        const ids = b.moment_ids as string[];
        const f = { id: "f1", agent_name: "Alice Haddad", body: b.body, ai_drafted: b.ai_drafted, created_by_name: "Sara Lead", created_at: ago(0), read_at: null, reply: null, moments: moments.filter((m) => ids.includes(m.id as string)) };
        feedback.unshift(f); moments = moments.map((m) => (ids.includes(m.id as string) ? { ...m, status: "sent" } : m)); json(201, { ...f, about_me: false });
      });
      if (path === `${cb}/feedback`) return json(200, { items: feedback.map((f) => ({ ...f, about_me: who === "agent" })) });
      if (path === `${cb}/feedback/f1/read`) return body((b) => {
        feedback = feedback.map((f) => ({ ...f, read_at: ago(0), reply: b.reply ?? null, replied_at: b.reply ? ago(0) : null })); json(200, { ...feedback[0], about_me: true });
      });
      if (path === `${cb}/people`) return json(200, { items: PEOPLE });
      if (path === `${cb}/clips` && req.method === "POST") return body((b) => {
        const c = { ...clip("c2", String(b.title), ALICE, false), start_ms: b.start_ms, end_ms: b.end_ms, moment_id: b.moment_id };
        clips.unshift(c); moments = moments.map((m) => (m.id === b.moment_id ? { ...m, status: "clipped" } : m)); json(201, c);
      });
      if (path === `${cb}/clips`) return json(200, { items: who !== "agent" ? clips : [clip("c2", "Identity check", ALICE, true), clip("c1", "Greeting done well", BOB, false)] });
      const audio = /\/clips\/([^/]+)\/audio$/.exec(path);
      if (audio) {
        audioHits.push(audio[1]!);
        res.writeHead(200, { "content-type": "audio/wav", "content-length": String(AUDIO.length), "accept-ranges": "none" }).end(AUDIO);
        return;
      }
      const share = /\/clips\/([^/]+)\/shares$/.exec(path);
      if (share) return body((b) => {
        clips = clips.map((c) => (c.id === share[1] ? { ...c, shared_with: (b.user_ids as string[]).map((id) => ({ user_id: id, name: PEOPLE.find((p) => p.id === id)?.name, shared_at: ago(0) })) } : c));
        json(200, clips.find((c) => c.id === share[1]));
      });
      if (path === `${cb}/plans` && req.method === "POST") return body((b) => {
        const p = { id: "p1", agent_user_id: b.agent_user_id, agent_name: "Alice Haddad", title: b.title, goal: b.goal ?? null, status: "active", due_on: b.due_on ?? null,
          created_by_name: "Sara Lead", created_at: ago(0), items: (b.items as Array<Record<string, unknown>>).map((i, n) => ({ id: `i${n}`, position: n, done_at: null, clip_id: null, ...i })) };
        plans.unshift(p); json(201, p);
      });
      if (path === `${cb}/plans`) return json(200, { items: plans });
      const step = /\/plans\/([^/]+)\/items\/([^/]+)$/.exec(path);
      if (step) return body((b) => {
        plans = plans.map((p) => (p.id === step[1] ? { ...p, items: (p.items as Array<Record<string, unknown>>).map((i) => (i.id === step[2] ? { ...i, done_at: b.done ? ago(0) : null } : i)) } : p));
        json(200, plans.find((p) => p.id === step[1]));
      });
      const plan = /\/plans\/([^/]+)$/.exec(path);
      if (plan && req.method === "PATCH") return body((b) => {
        plans = plans.map((p) => (p.id === plan[1] ? { ...p, status: b.status } : p)); json(200, plans.find((p) => p.id === plan[1]));
      });
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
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
type Axe = { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
const axe = async (page: import("playwright").Page) => {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as Axe).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.html.slice(0, 120)).join(" | ")}`);
  });
};

const { url, close } = await serve();
const browser = await chromium.launch();
const open = async (width = 1440, theme: "light" | "dark" = "light") => {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
  await ctx.addInitScript(() => { try { localStorage.setItem("zc.softphone.enabled", "0"); } catch { /* */ } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
  const page = await ctx.newPage();
  await page.goto(url + "/quality?tab=coaching");
  await page.getByTestId("coaching").waitFor({ timeout: 8000 });
  return { ctx, page };
};

try {
  {
    reset(); who = "sup";
    const { ctx, page } = await open();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const ms = page.getByTestId("moment");
    await ms.first().waitFor({ timeout: 6000 });
    const first = (await ms.first().innerText()).replace(/\s+/g, " ");
    check(await ms.count() === 2 && first.includes("Verified the caller's identity") && first.includes("Missed") && first.includes("at 0:21")
      && first.includes("before checking who was calling"), "moments listed with reason and time", first);
    check(await ms.nth(1).getByRole("button", { name: /^Make a clip/ }).isDisabled(), "no clip for a call without a recording");

    await ms.first().getByRole("button", { name: /^Make a clip/ }).click();
    const dlg = page.getByRole("dialog");
    check(await dlg.locator("#clip-start").inputValue() === "11" && await dlg.locator("#clip-end").inputValue() === "41"
      && await dlg.locator("#clip-title").inputValue() === "Verified the caller's identity", "clip dialog prefilled around the moment");
    const v1 = await axe(page);
    check(v1.length === 0, "axe with the clip dialog open", v1);
    await dlg.locator("#clip-title").fill("Identity check");
    await dlg.getByTestId("clip-save").click();
    await dlg.waitFor({ state: "hidden", timeout: 4000 });
    const p0 = posted.find((p) => p.path.endsWith("/coaching/clips"));
    check(JSON.stringify(p0?.body) === JSON.stringify({ call_id: CALL, moment_id: "m1", title: "Identity check", start_ms: 11000, end_ms: 41000 }), "clip posted with call, moment and span", p0?.body);
    await page.getByTestId("clip").filter({ hasText: "Identity check" }).waitFor({ timeout: 4000 });
    check(await page.getByTestId("moment").count() === 1, "the clipped moment leaves the open list");
    check(audioHits.length === 0, "no audio fetched until Play");
    await page.getByRole("button", { name: "Play clip: Identity check" }).click();
    await page.getByTestId("clip-player").waitFor({ timeout: 4000 });
    await page.waitForTimeout(300);
    check(audioHits.includes("c2"), "Play loads the clip's own audio", audioHits);

    await page.getByRole("button", { name: "Share clip: Identity check" }).click();
    await page.getByRole("dialog").getByLabel("Omar Lead (team lead)").check();
    await page.getByTestId("share-save").click();
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 4000 });
    check(JSON.stringify(posted.at(-1)?.body) === JSON.stringify({ user_ids: ["00000000-0000-4000-8000-0000000000ab"] }), "share posts the people picked", posted.at(-1)?.body);
    await page.getByTestId("clip").filter({ hasText: "shared with Omar Lead" }).waitFor({ timeout: 4000 });
    check(true, "the clip shows who has it");

    await page.getByTestId("plan-new").click();
    const pd = page.getByRole("dialog");
    await pd.locator("#plan-agent").click();
    await page.getByRole("option", { name: "Alice Haddad (1001)" }).click();
    await pd.locator("#plan-title").fill("Check identity first");
    await pd.getByLabel(/^Identity check/).check();
    await pd.getByLabel("Step 1").fill("Practise the identity script twice");
    const v2 = await axe(page);
    check(v2.length === 0, "axe with the plan dialog open", v2);
    await page.getByTestId("plan-save").click();
    await pd.waitFor({ state: "hidden", timeout: 4000 });
    const pp = posted.find((p) => p.path.endsWith("/coaching/plans"));
    check(pp?.body.agent_user_id === ALICE && pp?.body.title === "Check identity first" && JSON.stringify(pp?.body.items) === JSON.stringify([
      { kind: "clip", clip_id: "c2", text: "Listen to “Identity check”" }, { kind: "task", text: "Practise the identity script twice" }]), "plan posted with agent, clip and step", pp?.body);
    await page.getByTestId("plan").first().waitFor({ timeout: 4000 });
    check((await page.getByTestId("plan").first().innerText()).includes("0 of 2 done"), "plan shows progress");
    await page.getByRole("button", { name: "Complete plan: Check identity first" }).click();
    await page.getByTestId("plan").first().getByText("Completed").waitFor({ timeout: 4000 });
    check(posted.at(-1)?.method === "PATCH" && posted.at(-1)?.body.status === "completed", "Complete closes the plan");
    check(errors.length === 0, "no page errors (supervisor)", errors);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
    await ctx.close();
  }
  {
    reset(); who = "agent";
    plans = [{ id: "p1", agent_user_id: ALICE, agent_name: "Alice Haddad", title: "Check identity first", goal: "Verify every caller before account details", status: "active",
      due_on: "2027-01-15", created_by_name: "Sara Lead", created_at: ago(1000),
      items: [{ id: "i0", position: 0, kind: "clip", clip_id: "c2", text: "Listen to “Identity check”", done_at: null }, { id: "i1", position: 1, kind: "task", clip_id: null, text: "Practise twice", done_at: null }] }];
    const { ctx, page } = await open();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.getByTestId("clip").first().waitFor({ timeout: 6000 });
    check(await page.getByRole("tab", { name: "My coaching" }).count() === 1 && await page.getByTestId("moments").count() === 0, "agents get My coaching without moments");
    const c = (await page.getByTestId("clips").innerText()).replace(/\s+/g, " ");
    check(c.includes("Your call") && c.includes("Shared with you"), "agent's clips marked as their call or shared", c);
    await page.getByTestId("plan-step").first().click();
    await page.waitForTimeout(300);
    check(posted.at(-1)?.path.endsWith("/plans/p1/items/i0") && posted.at(-1)?.body.done === true, "ticking a step posts it", posted.at(-1));
    await page.getByTestId("plan").getByText("1 of 2 done").waitFor({ timeout: 4000 });
    check(true, "progress updates");
    check(errors.length === 0, "no page errors (agent)", errors);
    await ctx.close();
  }
  {
    reset(); who = "sup"; moments = [...aiMoments(), ...moments];
    let { ctx, page } = await open();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const sw = () => page.getByLabel(/^Let the AI look for moments/);
    await sw().waitFor({ timeout: 6000 });
    check(await sw().isDisabled() && await sw().getAttribute("aria-checked") === "false", "a supervisor sees that the AI is off, and cannot switch it on");
    await ctx.close();
    who = "admin"; ({ ctx, page } = await open());
    page.on("pageerror", (e) => errors.push(e.message));
    await sw().click();
    await page.waitForFunction(() => document.querySelector("#coach-ai")?.getAttribute("aria-checked") === "true", undefined, { timeout: 4000 }).catch(() => {});
    check(JSON.stringify(posted.at(-1)?.body) === JSON.stringify({ ai_moments: true }) && await sw().getAttribute("aria-checked") === "true", "an administrator switches it on", posted.at(-1));
    const a1 = (await page.getByTestId("moment").first().innerText()).replace(/\s+/g, " ");
    check(a1.includes("To improve") && a1.includes("Found by AI") && a1.includes("you have to write an e-mail for that") && a1.includes("at 0:06"), "an AI moment shows the words it is about", a1);
    await page.getByRole("button", { name: /^Write feedback: Sent the customer elsewhere/ }).click();
    const dlg = page.getByRole("dialog");
    const area = dlg.getByLabel("Your message");
    check(await dlg.getByRole("checkbox").count() === 3 && !(await dlg.innerText()).includes("Auto-fail"), "only this agent's moments can be added");
    check(await area.inputValue() === "Hi Alice,\n\nHere is something to try next time:\n- Sent the customer elsewhere: Next time, open the case yourself while the customer is on the line.\n\nTell me if you see it differently.", "the draft says what to try", await area.inputValue());
    await dlg.getByLabel(/^Gave a clear next step/).check();
    check(/This went well:\n- Gave a clear next step: Keep giving/.test(await area.inputValue()), "and what went well, once picked", await area.inputValue());
    const v = await axe(page);
    check(v.length === 0, "axe with the feedback dialog open", v);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(".png", "-feedback.png") });
    await area.fill("Hi Alice, let us talk about this call tomorrow.");
    await dlg.getByLabel(/^Gave a clear next step/).uncheck();
    check(await area.inputValue() === "Hi Alice, let us talk about this call tomorrow.", "the supervisor's own text is never overwritten");
    check(!posted.some((p) => p.path.endsWith("/feedback")), "nothing is sent before Send");
    await dlg.getByTestId("feedback-send").click();
    await dlg.waitFor({ state: "hidden", timeout: 4000 });
    check(JSON.stringify(posted.at(-1)?.body) === JSON.stringify({ agent_user_id: ALICE, body: "Hi Alice, let us talk about this call tomorrow.", moment_ids: ["a1"], ai_drafted: true }), "Send posts the text and the moments", posted.at(-1)?.body);
    await page.getByTestId("feedback").getByText("Not read yet").waitFor({ timeout: 4000 }).catch(() => {});
    check(!(await page.getByTestId("moments").innerText()).includes("Sent the customer elsewhere"), "the moment leaves the open list");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(".png", "-moments.png"), fullPage: true });
    await ctx.close();
    who = "agent"; ({ ctx, page } = await open());
    page.on("pageerror", (e) => errors.push(e.message));
    const mine = page.getByTestId("feedback");
    await mine.waitFor({ timeout: 6000 });
    const t = (await mine.innerText()).replace(/\s+/g, " ");
    check(t.includes("From Sara Lead") && t.includes("let us talk about this call") && t.includes("you have to write an e-mail for that") && !(await page.getByLabel(/^Let the AI/).count()), "the agent reads it with the words it is about", t);
    await mine.getByLabel("Your answer (optional)").fill("The case system was down.");
    await mine.getByRole("button", { name: "Send answer" }).click();
    await mine.getByText("Your answer", { exact: true }).waitFor({ timeout: 4000 }).catch(() => {});
    check(JSON.stringify(posted.at(-1)?.body) === JSON.stringify({ reply: "The case system was down." }) && !(await mine.getByRole("button").count()), "and answers once", posted.at(-1));
    check(errors.length === 0, "no page errors (feedback)", errors);
    await ctx.close();
  }
  for (const role of ["sup", "agent"] as const) {
    for (const theme of ["light", "dark"] as const) {
      for (const width of [320, 768, 1440]) {
        reset(); who = role; moments = [...aiMoments(), ...moments];
        feedback = [{ id: "f1", agent_name: "Alice Haddad", body: "Hi Alice,\nplease read this.", ai_drafted: true, created_by_name: "Sara Lead", created_at: ago(0), read_at: null, reply: null, moments: aiMoments() }];
        plans = [{ id: "p1", agent_user_id: ALICE, agent_name: "Alice Haddad", title: "Check identity first", goal: null, status: "active", due_on: null, created_by_name: "Sara Lead",
          created_at: ago(1000), items: [{ id: "i0", position: 0, kind: "task", clip_id: null, text: "Practise twice", done_at: ago(500) }] }];
        const { ctx, page } = await open(width, theme);
        await page.getByTestId("plan").first().waitFor({ timeout: 6000 });
        await page.waitForTimeout(300);
        const v = await axe(page);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        check(v.length === 0 && !wide, `axe ${role} ${theme} ${width}px (no sideways scroll)`, { v, wide });
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
  close();
}
console.log(failures.length ? `\nFAILED ${failures.length}: ${failures.join("; ")}` : "\nALL PASS");
process.exit(failures.length ? 1 : 0);
