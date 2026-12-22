/**
 * Workforce management (ADR 0163). Serves dist/web with a stubbed session and an in-memory schedule, at a fixed
 * moment (Wednesday 6 January 2027, 12:10 in Riyadh), and checks:
 *   - supervisor: the week with its published, changed, new and removed shifts, time off, and per day whether the
 *     plan covers the forecast; adding shifts from a template; changing and deleting one; copying last week;
 *     templates; publishing; the forecast with its accuracy and a changed day; adherence now and by week;
 *     requests with their count, approving, and declining with a reason; the rules, read-only for a supervisor;
 *   - agent: no access to Workforce; own week, breaks and adherence, an offer to accept, offering a shift in
 *     exchange for another, asking for time off and withdrawing it; the message for someone without a queue;
 *   - days and times are the company's, not the browser's;
 *   - no page scrolls sideways, and axe (WCAG 2.1 A/AA) in light and dark at 320/768/1440 px.
 *
 *   npm run build && npx tsx e2e/workforce.e2e.ts        (SHOTS=<folder> also saves screenshots)
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const NOW = new Date("2027-01-06T09:10:00Z"); // 12:10 in Riyadh
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };
const id = (n: number) => `0193a1f2-0000-7000-8000-${String(n).padStart(12, "0")}`;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`).toISOString();

const session = (roles: string[], name: string) => ({
  user: { id: id(roles.includes("agent") ? 902 : 901), tenant_id: TID, email: "person@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2101" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true, time_zone: "Asia/Riyadh" }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
let who: unknown = session(["supervisor"], "Sara Supervisor");

// ---------------------------------------------------------------------------------------------- the stub's data
const SUPPORT = id(1), BILLING = id(2);
const NAMES = ["Aisha Rahman", "Omar Khalid", "Priya Menon", "Daniel Ross", "Leila Haddad", "Tomas Vega"];
const agents = NAMES.map((name, i) => ({ id: id(100 + i), name, extension: String(2001 + i), enabled: true, queue_ids: i < 4 ? [SUPPORT] : i === 4 ? [SUPPORT, BILLING] : [BILLING] }));
const [aisha, omar, priya, daniel, leila] = agents as [typeof agents[0], typeof agents[0], typeof agents[0], typeof agents[0], typeof agents[0]];
const queues = [{ id: SUPPORT, name: "Support", number: "8001" }, { id: BILLING, name: "Billing", number: "8002" }];
type Shift = { id: string; agent_id: string; starts_at: string; ends_at: string; activities: Array<{ kind: string; offset: number; minutes: number }>; note: string | null; state: string };
const BREAKS = [{ kind: "break", offset: 120, minutes: 15 }, { kind: "lunch", offset: 240, minutes: 30 }];
let seq = 1000;
const mk = (agent: { id: string }, day: string, start: string, minutes: number, state: string, activities = BREAKS): Shift => {
  const s = at(day, start);
  return { id: id(seq++), agent_id: agent.id, starts_at: s, ends_at: new Date(Date.parse(s) + minutes * 60_000).toISOString(), activities, note: null, state };
};
const SUN = "2027-01-03";
const DAYS = Array.from({ length: 7 }, (_, i) => addDays(SUN, i));
let shifts: Shift[] = [];
let removed: Shift[] = [];
const seed = () => {
  shifts = DAYS.slice(0, 5).flatMap((d) => [mk(aisha, d, "08:00", 480, "published"), mk(omar, d, "08:00", 480, "published"), mk(daniel, d, "12:00", 480, "published"), mk(leila, d, "09:00", 480, "published")]);
  shifts.push(...DAYS.slice(0, 3).map((d) => mk(priya, d, "10:00", 480, "published")), mk(priya, DAYS[3]!, "10:00", 480, "changed"), mk(priya, DAYS[5]!, "22:00", 480, "new"));
  removed = [mk(omar, DAYS[6]!, "08:00", 240, "removed")];
};
seed();
const off = (agent: { id: string }, n: number, kind: string, from: string, to: string, status: string, note: string | null = null) => ({
  id: id(n), agent_id: agent.id, kind, starts_at: at(from, "00:00"), ends_at: at(addDays(to, 1), "00:00"), all_day: true, note, status, decision_note: null as string | null, created_at: at(SUN, "10:00"), decided_at: status === "approved" ? at(SUN, "11:00") : null, shifts: 1,
});
let timeOff = [off(priya, 301, "vacation", DAYS[4]!, DAYS[4]!, "approved"), off(aisha, 302, "vacation", DAYS[4]!, DAYS[4]!, "pending", "زيارة عائلية")];
const trade = (n: number, from: { id: string }, to: { id: string } | null, day: string, status: string, back: string | null = null) => ({
  id: id(n), kind: back ? "swap" : "give", from_agent: from.id, to_agent: to?.id ?? null, shift_id: id(n + 500), shift_starts_at: at(day, "12:00"), shift_ends_at: at(day, "20:00"),
  return_shift_id: back ? id(n + 600) : null, return_starts_at: back ? at(back, "08:00") : null, return_ends_at: back ? at(back, "16:00") : null, note: null as string | null, status,
  created_at: at(SUN, "10:00"), accepted_at: null, closed_at: null as string | null, closed_note: null as string | null, can_decide: status === "accepted",
});
let trades = [trade(401, daniel, omar, DAYS[4]!, "accepted", DAYS[5]!), trade(402, leila, null, DAYS[4]!, "offered")];
const names = Object.fromEntries(agents.map((a) => [a.id, a.name]));
let templates = [{ id: id(501), name: "Early", start: "08:00", minutes: 480, activities: BREAKS }];
let settings = { sla_target_pct: 80, max_occupancy_pct: 85, shrinkage_pct: 10, adherence_grace_minutes: 5, trades_need_approval: true };

let adjust: Record<string, number> = {};
const forecast = (from: string) => {
  const q = (qid: string, name: string, k: number) => ({
    id: qid, name, sla_seconds: 20, available: true, weeks_used: 8, aht_measured: true,
    accuracy: { days_tested: 28, from: "2026-12-09", to: "2027-01-05", wape_pct: 21.4, daily_error_pct: 9.6, bias_pct: 1.2 },
    days: Array.from({ length: 7 }, (_, d) => {
      const date = addDays(from, d), quiet = d >= 5 ? 0.25 : 1, pct = adjust[`${qid}/${date}`] ?? 0;
      const slots = Array.from({ length: 48 }, (_, i) => {
        const h = i / 2, shape = h >= 8 && h < 20 ? 6 + 8 * Math.exp(-((h - 11) ** 2) / 5) : 0;
        const calls = Math.round(shape * k * quiet * (1 + pct / 100) * 10) / 10;
        const start = new Date(Date.parse(at(date, "00:00")) + i * 1_800_000);
        const need = calls ? Math.max(1, Math.ceil(calls / 7)) : 0;
        return { start: start.toISOString().replace(".000Z", "Z"), calls, low: calls * 0.8, high: calls * 1.2, aht_seconds: 215, agents_answering: need, agents_scheduled: calls ? need + 1 : 0, actual: start.getTime() + 1_800_000 <= NOW.getTime() ? Math.round(calls * (i % 2 ? 1.1 : 0.9)) : null };
      });
      return { date, adjustment_pct: pct, calls: Math.round(slots.reduce((n, s) => n + s.calls, 0) * 10) / 10, slots };
    }),
  });
  return { from, days: 7, time_zone: "Asia/Riyadh", settings, queues: [q(SUPPORT, "Support", 1), { id: BILLING, name: "Billing", sla_seconds: 30, available: false, reason: "A forecast needs 4 weeks of calls in this queue; there are 2.", weeks_used: 2, aht_measured: false, days: [], accuracy: null }] };
};
const sa = (planned: number, kept: number, deviations: unknown[] = []) => ({ planned_minutes: planned, kept_minutes: kept, adherence_pct: Math.round((1000 * kept) / planned) / 10, worked_minutes: kept, work_planned_minutes: planned, deviations });
const live = () => {
  const row = (a: { id: string; name: string; extension: string; queue_ids: string[] }, status: string, expected: string, actual: string, state: string, reason: string | null, since: string | null, today: number | null) => ({
    agent_id: a.id, name: a.name, extension: a.extension, queue_ids: a.queue_ids, status, expected, actual, off_since: since, next: { at: at(DAYS[3]!, "12:30"), expected: "work" }, state, reason, state_since: since,
    shift: status === "not_scheduled" ? null : { starts_at: at(DAYS[3]!, "08:00"), ends_at: at(DAYS[3]!, "16:00") }, today: today === null ? null : { ...sa(250, today * 2.5), adherence_pct: today },
  });
  return { at: NOW.toISOString(), time_zone: "Asia/Riyadh", grace_minutes: 5, items: [
    row(aisha, "on_schedule", "lunch", "on_call", "on_call", null, null, 97), row(omar, "off_schedule", "work", "break", "away", "break", at(DAYS[3]!, "11:52"), 88),
    row(priya, "on_schedule", "work", "working", "available", null, null, 100), row(daniel, "grace", "work", "signed_out", "logged_out", null, at(DAYS[3]!, "12:07"), 100),
    row(leila, "on_schedule", "work", "working", "available", null, null, 95), row(agents[5]!, "not_scheduled", "off", "signed_out", "logged_out", null, null, null),
  ] };
};
const historyRows = () => [
  { agent_id: aisha.id, name: aisha.name, extension: "2001", planned_minutes: 1690, kept_minutes: 1656, adherence_pct: 98, conformance_pct: 101.2, shifts: [{ shift_id: "x", starts_at: at(DAYS[0]!, "08:00"), ends_at: at(DAYS[0]!, "16:00"), ...sa(480, 480) }] },
  { agent_id: omar.id, name: omar.name, extension: "2002", planned_minutes: 1690, kept_minutes: 1403, adherence_pct: 83, conformance_pct: 84.1, shifts: [{ shift_id: "y", starts_at: at(DAYS[1]!, "08:00"), ends_at: at(DAYS[1]!, "16:00"), ...sa(480, 420, [{ from: at(DAYS[1]!, "08:00"), to: at(DAYS[1]!, "08:40"), expected: "work", actual: "signed_out", minutes: 40 }, { from: at(DAYS[1]!, "14:00"), to: at(DAYS[1]!, "14:20"), expected: "work", actual: "break", minutes: 20 }]) }] },
];
let myOff = [off(omar, 601, "vacation", "2027-01-20", "2027-01-22", "approved")];
let myTrades = [{ ...trade(402, leila, null, DAYS[4]!, "offered"), can_decide: undefined }];
let noQueue = false;

const calls: Array<{ method: string; path: string; body: any }> = [];
const last = (method: string, path: RegExp) => calls.findLast((c) => c.method === method && path.test(c.path))?.body;
const zones = new Set<string | null>();

function answer(method: string, path: string, q: URLSearchParams, b: any): [number, unknown] {
  const w = path.replace(`/api/v1/tenants/${TID}/workforce/`, "");
  const from = q.get("from") ?? SUN;
  const week = (s: { starts_at: string }) => s.starts_at >= at(from, "00:00") && s.starts_at < at(addDays(from, 7), "00:00");
  const key = `${method} ${w}`;
  if (key === "GET schedule") {
    const list = shifts.filter(week), gone = removed.filter(week);
    return [200, { time_zone: "Asia/Riyadh", from, days: 7, week_start: 0, agents, queues, shifts: list, removed: gone, time_off: timeOff.filter((t) => ["approved", "pending"].includes(t.status)), unpublished: list.filter((s) => s.state !== "published").length + gone.length }];
  }
  if (key === "POST shifts") {
    for (const d of b.dates) for (const a of b.agent_ids) shifts.push({ ...mk({ id: a }, d, b.start, b.minutes, "new", b.activities), note: b.note });
    return [201, { created: b.dates.length * b.agent_ids.length, skipped: [] }];
  }
  const one = /^(PATCH|DELETE) shifts\/(.+)$/.exec(key);
  if (one) {
    const s = shifts.find((x) => x.id === one[2])!;
    if (one[1] === "DELETE") { shifts = shifts.filter((x) => x !== s); return [204, null]; }
    Object.assign(s, mk({ id: b.agent_id }, b.date, b.start, b.minutes, "changed", b.activities), { id: s.id });
    return [200, s];
  }
  if (key === "POST schedule/copy") return [200, { created: 4, skipped: [{}] }];
  if (key === "POST schedule/publish") { shifts.forEach((s) => (s.state = "published")); removed = []; return [200, { published: 3, removed: 1, trades_cancelled: 0 }]; }
  if (key === "GET templates") return [200, { items: templates }];
  if (key === "POST templates") {
    if (b.name === "Early") return [409, { title: "A shift template with this name already exists", detail: "A shift template with this name already exists", status: 409, code: "template_exists" }];
    templates = [...templates, { id: id(502), ...b }]; return [201, templates.at(-1)];
  }
  if (key === "PUT forecast-adjustments") { adjust[`${b.queue_id}/${b.day}`] = b.percent; return [200, b]; }
  if (key === "GET adherence") return [200, live()];
  if (key === "GET adherence/history") return [200, { items: historyRows() }];
  if (key === "GET requests") return [200, { time_off: timeOff, trades, names, waiting: timeOff.filter((t) => t.status === "pending").length + trades.filter((t) => t.status === "accepted").length }];
  const dec = /^POST (time-off|trades)\/(.+)\/decision$/.exec(key);
  if (dec) {
    const list: Array<{ id: string; status: string }> = dec[1] === "trades" ? trades : timeOff;
    const r = list.find((x) => x.id === dec[2])!;
    Object.assign(r, { status: b.approve ? "approved" : "declined", closed_at: NOW.toISOString(), decided_at: NOW.toISOString(), decision_note: b.note, closed_note: b.note });
    return [200, r];
  }
  if (key === "POST time-off") { timeOff.push(off({ id: b.agent_id }, 303, b.kind, b.from, b.to, "approved")); return [201, timeOff.at(-1)]; }
  if (key === "GET settings") return [200, settings];
  if (key === "PUT settings") { settings = b; return [200, b]; }
  if (key === "GET me") {
    const base = { time_zone: "Asia/Riyadh", week_start: 0, from, days: 7, names, trades_need_approval: true };
    if (noQueue) return [200, { ...base, agent: null, shifts: [], time_off: [], trades: [], adherence: null }];
    const mine = shifts.filter((s) => s.agent_id === omar.id && s.state === "published" && week(s));
    return [200, { ...base, agent: { id: omar.id, name: omar.name, extension: "2002" }, shifts: mine, time_off: myOff, trades: myTrades,
      adherence: { adherence_pct: 91.5, planned_minutes: 1690, kept_minutes: 1546, shifts: mine.slice(0, 2).map((s) => ({ shift_id: s.id, starts_at: s.starts_at, ends_at: s.ends_at, ...sa(480, 440) })) } }];
  }
  if (key === "GET me/trade-options") return [200, { colleagues: [
    { id: aisha.id, name: aisha.name, free: false, shifts: [] },
    { id: priya.id, name: priya.name, free: true, shifts: [{ id: id(701), starts_at: at(DAYS[5]!, "10:00"), ends_at: at(DAYS[5]!, "18:00") }] },
    { id: daniel.id, name: daniel.name, free: false, shifts: [{ id: id(702), starts_at: at(DAYS[6]!, "12:00"), ends_at: at(DAYS[6]!, "20:00") }] }] }];
  if (key === "POST me/trades") { myTrades.push({ ...trade(403, omar, { id: b.to_agent_id }, DAYS[4]!, "offered"), shift_id: b.shift_id, can_decide: undefined }); return [201, myTrades.at(-1)]; }
  const mine = /^POST me\/trades\/(.+)\/(accept|close)$/.exec(key);
  if (mine) { const t = myTrades.find((x) => x.id === mine[1])!; Object.assign(t, mine[2] === "accept" ? { status: "accepted", to_agent: omar.id } : { status: "cancelled", closed_at: NOW.toISOString() }); return [200, t]; }
  if (key === "POST me/time-off") { myOff.push(off(omar, 602, b.kind, b.from, b.to, "pending")); return [201, myOff.at(-1)]; }
  if (/^POST me\/time-off\/.+\/cancel$/.test(key)) { const t = myOff.find((x) => key.includes(x.id))!; t.status = "cancelled"; return [200, t]; }
  return [404, { title: "Not found", status: 404 }];
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      let raw = "";
      req.on("data", (c) => (raw += c)).on("end", () => {
        const json = (status: number, body: unknown) => (status === 204 ? res.writeHead(204).end() : res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));
        const body = raw ? JSON.parse(raw) : null;
        if (path === "/api/v1/auth/session") return json(200, who);
        if (path === "/api/v1/services") return json(200, { items: [{ name: "reporting", available: true }] });
        if (path === `/api/v1/svc/reporting/tenants/${TID}/reporting/forecast/workload`) { zones.add(u.searchParams.get("time_zone")); return json(200, forecast(u.searchParams.get("from")!)); }
        if (path.startsWith(`/api/v1/tenants/${TID}/workforce/`)) {
          calls.push({ method: req.method!, path, body });
          zones.add(u.searchParams.get("time_zone"));
          return json(...answer(req.method!, path, u.searchParams, body));
        }
        return json(404, { title: "Not found", status: 404 });
      });
      return;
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
const seen = async (page: Page, text: string | RegExp, what: string) => check(await page.getByText(text).first().waitFor({ timeout: 5000 }).then(() => true, () => false), what);
async function axe(page: Page, where: string) {
  await page.evaluate(AXE);
  const bad = await page.evaluate(async () => {
    const r = await (window as any).axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
    return r.violations.map((v: any) => ({ id: v.id, nodes: v.nodes.slice(0, 3).map((n: any) => n.html.slice(0, 160)) }));
  });
  check(bad.length === 0, `axe: ${where}`, bad);
}
const wide = (page: Page) => page.evaluate(() => {
  const m = document.querySelector("main.zc-main") ?? document.documentElement;
  return Math.max(m.scrollWidth - m.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth);
});

const { url, close } = await serve();
const browser = await chromium.launch();
const open = async (path: string, o: { width?: number; scheme?: "light" | "dark"; scale?: number } = {}) => {
  // The browser is in another zone than the company on purpose.
  const ctx = await browser.newContext({ viewport: { width: o.width ?? 1440, height: 900 }, deviceScaleFactor: o.scale ?? (SHOTS ? 2 : 1), reducedMotion: "reduce", bypassCSP: true, colorScheme: o.scheme ?? "light", timezoneId: "America/New_York" });
  if (o.scheme === "dark") await ctx.addInitScript(() => localStorage.setItem("zc.theme", "dark"));
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + path);
  return { page, errors, done: () => ctx.close() };
};
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };

try {
  // ---- supervisor: the week ----
  {
    const { page, errors, done } = await open("/workforce");
    const row = (name: string) => page.locator(`tr[data-agent="${name}"]`);
    await row("Aisha Rahman").waitFor();
    await page.getByText("3 – 9 Jan 2027").or(page.getByText("3 Jan – 9 Jan 2027")).first().waitFor();
    check((await page.locator('aside.zc-sidebar a[aria-current="page"]').innerText()).includes("Workforce"), "menu marks Workforce as the current page");
    check((await row("Aisha Rahman").locator("button[data-state]").first().innerText()).endsWith("08:00–16:00"), "shift times are the company's, not the browser's", await row("Aisha Rahman").locator("button[data-state]").first().innerText());
    check(zones.size === 1 && zones.has("Asia/Riyadh"), "every request names the company's zone", [...zones]);
    check(await row("Priya Menon").locator('[data-state="changed"]').count() === 1 && await row("Priya Menon").locator('[data-state="new"] >> text=22:00–06:00').count() === 1, "changed and unpublished shifts are marked, one over midnight");
    check((await row("Omar Khalid").innerText()).includes("removed"), "a shift agents still see but the plan dropped is shown as removed");
    check((await row("Priya Menon").innerText()).includes("Vacation") && (await row("Aisha Rahman").innerText()).includes("Vacation (asked)"), "approved time off and requests are in the week");
    const heads = await page.locator('table thead th[scope="col"]').allInnerTexts();
    check(heads.some((h) => /short at \d\d:\d\d/.test(h)), "a day with too few agents says how many and when", heads);
    await page.locator("[data-ghost]").first().waitFor();
    check(true, "the chart draws the need behind the plan");
    await seen(page, /Not enough call history yet to forecast Billing/, "a queue without a forecast is named");
    await shot(page, "schedule");

    await page.getByRole("button", { name: "Add shifts" }).click();
    let dlg = page.getByRole("dialog");
    check(await dlg.getByLabel("Start", { exact: true }).inputValue() === "08:00" && await dlg.getByLabel("End", { exact: true }).inputValue() === "16:00", "the first template fills the times");
    await dlg.getByRole("button", { name: "Fri 8 Jan" }).click();
    await dlg.getByRole("button", { name: "Sat 9 Jan" }).click();
    await dlg.getByRole("button", { name: "Omar Khalid" }).click();
    await dlg.getByRole("button", { name: "Leila Haddad" }).click();
    await dlg.getByLabel("End", { exact: true }).fill("14:00");
    await shot(page, "add-shifts");
    await dlg.getByRole("button", { name: "Add 4 shifts" }).click();
    await dlg.waitFor({ state: "hidden" });
    const added = last("POST", /\/shifts$/);
    check(JSON.stringify(added) === JSON.stringify({ start: "08:00", minutes: 360, activities: BREAKS, note: null, agent_ids: [omar.id, leila.id], dates: [DAYS[5], DAYS[6]] }), "adding sends the agents, days, times and breaks", added);
    await page.getByRole("button", { name: "Publish 7 changes" }).waitFor();
    check(true, "new shifts count as unpublished changes");

    await row("Leila Haddad").locator('[data-state="new"]').first().click();
    dlg = page.getByRole("dialog", { name: "Change shift" });
    await dlg.getByLabel("Start", { exact: true }).fill("09:00");
    check(await dlg.getByLabel("Break starts at").inputValue() === "11:00", "breaks move along with the start");
    await dlg.getByLabel("Break minutes").fill("20");
    await dlg.getByRole("button", { name: "Save" }).click();
    await dlg.waitFor({ state: "hidden" });
    const edited = last("PATCH", /\/shifts\//);
    check(edited.start === "09:00" && edited.minutes === 300 && edited.date === DAYS[5] && edited.agent_id === leila.id && edited.activities[0].minutes === 20, "changing a shift sends the new times", edited);
    await row("Priya Menon").locator('[data-state="new"]').click();
    await page.getByRole("button", { name: "Delete shift" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    check(calls.some((c) => c.method === "DELETE"), "a shift can be deleted");

    await page.getByRole("button", { name: "Copy last week" }).click();
    await seen(page, "4 shifts copied from last week, 1 left out", "copying says what was left out");
    check(JSON.stringify(last("POST", /copy$/)) === JSON.stringify({ from: "2026-12-27", to: SUN, days: 7 }), "copy asks for the week before", last("POST", /copy$/));

    await page.getByRole("button", { name: "Templates" }).click();
    await page.getByRole("button", { name: "New template" }).click();
    dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name").fill("Early");
    await dlg.getByRole("button", { name: "Save template" }).click();
    await seen(page, "A shift template with this name already exists", "a taken template name is refused in words");
    await dlg.getByLabel("Name").fill("Late");
    await dlg.getByLabel("Start", { exact: true }).fill("14:00");
    await dlg.getByLabel("End", { exact: true }).fill("22:00");
    await dlg.getByRole("button", { name: "Save template" }).click();
    await dlg.getByText("14:00–22:00").waitFor();
    check(true, "a new template is in the list");
    await dlg.getByRole("button", { name: "Close" }).last().click();

    await page.getByRole("button", { name: /^Publish \d+ changes$/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Publish" }).click();
    await page.getByRole("button", { name: "Published", exact: true }).waitFor();
    check(JSON.stringify(last("POST", /publish$/)) === JSON.stringify({ from: SUN, days: 7 }) && (await page.locator('[data-state="new"], [data-state="changed"]').count()) === 0, "publishing the week clears the marks");

    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: "Billing" }).click();
    check(await page.locator("tr[data-agent]").count() === 2, "the queue filter keeps its agents", await page.locator("tr[data-agent]").count());
    check((await page.locator('table thead th[scope="col"]').allInnerTexts()).some((h) => h.includes("No forecast")), "without a forecast a day does not claim to be covered");
    await page.getByRole("button", { name: "Next week" }).click();
    await page.waitForURL(/week=2027-01-10/);
    check(true, "the week is in the address, starting on the company's Sunday");

    // ---- forecast ----
    await page.getByRole("button", { name: "This week" }).click();
    await page.getByRole("tab", { name: "Forecast" }).click();
    await seen(page, "Calls into Support, Wed 6 Jan", "the forecast opens on today");
    await seen(page, "Tested on the last 28 days, each forecast a week ahead", "the forecast says how far off it usually is");
    await seen(page, "Calls so far", "today shows calls so far over the forecast");
    await shot(page, "forecast");
    await page.getByRole("button", { name: "Change the forecast for Thu 7 Jan" }).click();
    dlg = page.getByRole("dialog");
    await dlg.getByLabel("More or fewer calls, in percent").fill("-50");
    await dlg.getByLabel("Why (optional)").fill("National holiday");
    await dlg.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Change the forecast for Thu 7 Jan" }).getByText("−50%").waitFor();
    check(JSON.stringify(last("PUT", /adjustments$/)) === JSON.stringify({ queue_id: SUPPORT, day: DAYS[4], percent: -50, note: "National holiday" }), "a changed day is saved with its reason");
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: "Billing" }).click();
    await seen(page, /A forecast needs 4 weeks of calls in this queue; there are 2\./, "a queue with too little history says why");

    // ---- adherence ----
    await page.getByRole("tab", { name: "Adherence" }).click();
    await page.locator("tr[data-status]").first().waitFor();
    check((await page.locator("tr[data-status]").evaluateAll((r) => r.map((x) => (x as HTMLElement).dataset.agent))).slice(0, 2).join() === "Omar Khalid,Daniel Ross", "agents off schedule come first");
    const omarNow = await row("Omar Khalid").innerText();
    check(/Off schedule/.test(omarNow) && /for 18 min/.test(omarNow) && /On queue/.test(omarNow) && /11:52|08:00–16:00/.test(omarNow), "the row says what should be, what is, and for how long", omarNow);
    check((await row("Aisha Rahman").innerText()).includes("On schedule"), "a call during lunch is on schedule");
    await shot(page, "adherence");
    await page.getByRole("radio", { name: "By week" }).click();
    await page.getByRole("button", { name: /^2 times/ }).click();
    await seen(page, /Mon 4 Jan, 08:00–08:40/, "a week's deviations open with day and time");
    check((await page.locator("tr[data-agent]").first().getAttribute("data-agent")) === "Omar Khalid", "the lowest adherence comes first");

    // ---- requests ----
    check((await page.getByRole("tab", { name: /^Requests/ }).innerText()).includes("2"), "the tab counts waiting requests");
    await page.getByRole("tab", { name: /^Requests/ }).click();
    await seen(page, /Daniel Ross gives Omar Khalid the shift on Thu 7 Jan, 12:00–20:00 and takes Fri 8 Jan, 08:00–16:00/, "a swap says who gives and takes what");
    await shot(page, "requests");
    await page.getByRole("button", { name: /^Approve: Aisha Rahman, vacation/ }).click();
    await seen(page, "No request is waiting.", "approved time off leaves the list");
    await page.getByRole("button", { name: /^Decline: Daniel Ross gives/ }).click();
    await page.getByLabel("Reason, shown to the agent (optional)").fill("Too few on Friday");
    await page.getByRole("dialog").getByRole("button", { name: "Decline" }).click();
    await seen(page, "Too few on Friday", "a declined trade keeps its reason");
    check(last("POST", /trades\/.*decision$/).approve === false && last("POST", /time-off\/.*decision$/).approve === true, "decisions reach the server");
    await page.getByRole("button", { name: "Add time off" }).click();
    dlg = page.getByRole("dialog");
    await dlg.getByRole("combobox", { name: "Agent" }).click();
    await page.getByRole("option", { name: "Leila Haddad" }).click();
    await dlg.getByRole("button", { name: "Add time off" }).click();
    await dlg.waitFor({ state: "hidden" });
    const sick = last("POST", /workforce\/time-off$/);
    check(sick.agent_id === leila.id && sick.kind === "sick" && sick.from === DAYS[3] && sick.to === DAYS[3], "a supervisor enters a sick day, today by the company's clock", sick);

    // ---- rules ----
    await page.getByRole("tab", { name: "Rules" }).click();
    check(await page.getByLabel("Calls to answer in time (%)").isDisabled() && (await page.getByRole("button", { name: "Save rules" }).count()) === 0, "a supervisor reads the rules");
    check(errors.length === 0, "no page errors (supervisor)", errors);
    await done();
  }
  who = session(["tenant_admin"], "Nadia Admin");
  {
    const { page, done } = await open("/workforce?tab=rules");
    await page.getByLabel("Extra agents for absence (%)").fill("15");
    await page.getByRole("button", { name: "Save rules" }).click();
    await seen(page, "Rules saved", "an administrator changes the rules");
    check(last("PUT", /settings$/).shrinkage_pct === 15, "the rules reach the server", last("PUT", /settings$/));
    await done();
  }

  // ---- agent ----
  who = session(["agent"], "Omar Khalid");
  seed();
  {
    const { page, errors, done } = await open("/workforce");
    await seen(page, "Supervisor access required", "an agent cannot open Workforce");
    await page.locator("aside.zc-sidebar").getByRole("link", { name: "My schedule" }).click();
    const day = (d: number) => page.locator(`[data-day="${DAYS[d]}"]`);
    await day(4).waitFor();
    check(/08:00–16:00/.test(await day(4).innerText()) && /Break 10:00–10:15 · Lunch 12:00–12:30/.test(await day(4).innerText()), "the agent sees shifts with their breaks", await day(4).innerText());
    check(/92% on schedule/.test(await day(0).innerText()) && /Today/.test(await day(3).innerText()) && /No shift/.test(await day(5).innerText()), "past days show adherence, today is marked");
    check((await day(3).getByRole("button", { name: /^Offer/ }).count()) === 0, "a shift that has started cannot be offered");
    await shot(page, "my-schedule");
    await page.getByRole("button", { name: "Accept" }).click();
    await seen(page, "Waiting for approval", "an accepted offer waits for the supervisor");
    await day(4).getByRole("button", { name: /^Offer the shift/ }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByRole("combobox", { name: "Offer it to" }).click();
    check((await page.getByRole("option").allInnerTexts()).join() === "Anyone on my queues,Priya Menon,Daniel Ross", "colleagues who cannot take it are left out", await page.getByRole("option").allInnerTexts());
    await page.getByRole("option", { name: "Daniel Ross" }).click();
    check((await dlg.getByRole("combobox", { name: "In exchange for" }).innerText()).includes("Sat 9 Jan, 12:00–20:00"), "a colleague who works then can only swap");
    await dlg.getByRole("button", { name: "Send offer" }).click();
    await dlg.waitFor({ state: "hidden" });
    const offered = last("POST", /me\/trades$/);
    check(offered.to_agent_id === daniel.id && offered.return_shift_id === id(702), "the offer names the colleague and the shift in exchange", offered);
    await day(4).getByText("In a trade").waitFor();
    await page.getByRole("button", { name: "Ask for time off" }).click();
    await dlg.getByLabel("First day").fill("2027-01-27");
    await dlg.getByLabel("Last day").fill("2027-01-28");
    await dlg.getByRole("button", { name: "Send request" }).click();
    await page.getByRole("button", { name: "Withdraw time off, Wed 27 Jan – Thu 28 Jan" }).click();
    await seen(page, "Withdrawn", "a request can be withdrawn");
    check(last("POST", /me\/time-off$/).kind === "vacation", "the request reaches the server");
    noQueue = true;
    await page.reload();
    await seen(page, "You do not answer any queue", "someone without a queue is told why there are no shifts");
    noQueue = false;
    check(errors.length === 0, "no page errors (agent)", errors);
    await done();
  }

  // ---- layout and accessibility ----
  for (const scheme of ["light", "dark"] as const) for (const width of [320, 768, 1440]) {
    who = session(["supervisor"], "Sara Supervisor");
    seed();
    for (const tab of ["schedule", "forecast", "adherence", "requests", "rules"]) {
      const { page, done } = await open(`/workforce?tab=${tab}`, { width, scheme, scale: 1 });
      await page.locator({ schedule: "tr[data-agent]", forecast: "[data-ghost]", adherence: "tr[data-agent]", requests: "text=Shift trades", rules: "text=Planning rules" }[tab]!).first().waitFor();
      check((await wide(page)) <= 1, `${tab} fits ${width} px (${scheme})`, await wide(page));
      await axe(page, `${tab}, ${scheme}, ${width} px`);
      if (tab === "schedule") { await page.getByRole("button", { name: "Add shifts" }).click(); await page.getByRole("dialog").waitFor(); await axe(page, `add shifts, ${scheme}, ${width} px`); }
      if (SHOTS && (scheme === "dark" ? width === 1440 : width === 320) && tab !== "schedule") await shot(page, `${tab}-${scheme}-${width}`);
      await done();
    }
    who = session(["agent"], "Omar Khalid");
    const { page, done } = await open("/schedule", { width, scheme, scale: 1 });
    await page.locator("[data-day]").first().waitFor();
    check((await wide(page)) <= 1, `my schedule fits ${width} px (${scheme})`, await wide(page));
    await axe(page, `my schedule, ${scheme}, ${width} px`);
    if (SHOTS) await shot(page, `my-schedule-${scheme}-${width}`);
    await done();
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) { console.error(`\n${failures.length} failed:\n- ${failures.join("\n- ")}`); process.exit(1); }
console.log("\nAll Workforce checks passed");
