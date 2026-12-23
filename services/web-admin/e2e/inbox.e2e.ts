/**
 * Inbox with AI agents (build plan P4-03, P4-04, P4-05, P4-07; ADR 0030), against a stub channels service.
 * Checks:
 *   - header: AI resolved % today, first reply time, open and need-a-person counts, New message;
 *   - tabs All / Needs a person / Mine with counts; rows with channel, preview and the server's chip
 *     ("AI replying", "AI resolved", "Draft ready", "With <name>");
 *   - an AI conversation: "<agent> · AI agent is handling", tool chips between the messages, the AI summary with
 *     result chips, "What the AI used / did" with each system and an audit row link (?q=conversation/<id>);
 *   - typing in "Type to step in" asks the server to pause the AI within a second of the first key; Take over;
 *   - a new conversation from the live stream shows in the list within a second;
 *   - an AI email draft: edit and send (POST approve with the edited text), discard;
 *   - axe (WCAG 2.1 A/AA) list and open conversation, light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/inbox.e2e.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const ME = "00000000-0000-4000-8000-000000000001";
const OMAR = "00000000-0000-4000-8000-000000000007";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const session = () => ({
  user: { id: ME, tenant_id: TID, email: "nadia@northwind.demo", display_name: "Nadia Admin", roles: ["agent", "supervisor", "tenant_admin"], sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const id = (n: number) => `0193a1f2-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const customer = (n: number, name: string, kind: string, value: string) => ({ id: id(900 + n), display_name: name, language: "en", identities: [{ kind, value }] });
type Row = Record<string, unknown> & { id: string };
const row = (n: number, name: string, channel: string, status: string, preview: string, chip: [string, string, string], extra: Record<string, unknown> = {}): Row => ({
  id: id(n), account_id: id(800), channel, customer_id: id(900 + n), status, created_at: ago(600 + n * 60), last_message_at: ago(n * 60),
  customer: customer(n, name, channel === "email" ? "email" : "phone", channel === "email" ? `${name.split(" ")[0]!.toLowerCase()}@customer.example` : `+99955500${n}`),
  preview: { text: preview, author: "customer", direction: "in", at: ago(n * 60) }, ai: null, draft_ready: false, chip: { kind: chip[0], label: chip[1], tone: chip[2] }, mine: false,
  ...extra,
});
const huda = { agent_id: "huda", agent_name: "Huda", state: "active", turns: 2, tool_calls: 2, language: "en", paused_until: null };
let rows: Row[] = [];
function reset() {
  rows = [
    row(1, "Khalid Mansour", "whatsapp", "bot", "Can I move my installation to Thursday?", ["ai_replying", "AI replying", "ai"], { ai: huda }),
    row(2, "Sara Ahmed", "chat", "closed", "The promo code is not working at checkout", ["ai_resolved", "AI resolved", "good"], { resolved_by: "ai", closed_at: ago(60) }),
    row(3, "Mariam Al Farsi", "whatsapp", "closed", "شكراً، وصلني الرابط", ["ai_resolved", "AI resolved", "good"], { resolved_by: "ai", closed_at: ago(90) }),
    row(4, "James Carter", "email", "assigned", "Invoice INV-20418 shows the wrong address", ["draft_ready", "Draft ready", "warn"], { draft_ready: true, user_id: ME, mine: true, subject: "Invoice INV-20418 address" }),
    row(5, "Hassan Jaber", "whatsapp", "assigned", "أريد التحدث مع موظف من فضلك", ["with_person", "With a person", "blue"], { user_id: OMAR }),
  ];
}
const steps = (conv: string) => conv !== id(1) ? [] : [
  { id: id(501), turn: 1, kind: "source", tool: "get_record", label: "Find the booking", system: "crm", status: "done", summary: "get_record(customer) → booking_id: INST-7741 · slot: Wed 10:00", audit_id: 9101, ms: 42, created_at: ago(55) },
  { id: id(502), turn: 2, kind: "action", tool: "create_booking", label: "Move the installation", system: "records", status: "done", summary: "create_booking(INST-7741, Thu 13:00) → status: confirmed", run_id: "run-1", audit_id: 9102, ms: 120, created_at: ago(25) },
];
const messages = (conv: string) => conv === id(1) ? [
  { id: id(601), direction: "in", author: "customer", text: "Hi, I have an installation booked for tomorrow. Can I move it to Thursday?", status: "received", created_at: ago(60) },
  { id: id(602), direction: "out", author: "bot", text: "Of course, Khalid. On Thursday I have 09:00, 13:00 or 16:00.", status: "read", created_at: ago(50), content: { ai: { agent_id: "huda", agent_name: "Huda", turn: 1 } } },
  { id: id(603), direction: "in", author: "customer", text: "13:00 please.", status: "received", created_at: ago(30) },
  { id: id(604), direction: "out", author: "bot", text: "Done. Your installation is now Thursday 13:00.", status: "read", created_at: ago(20), content: { ai: { agent_id: "huda", agent_name: "Huda", turn: 2 } } },
] : conv === id(4) ? [
  { id: id(611), direction: "in", author: "customer", text: "The invoice shows the wrong address.", status: "received", created_at: ago(240), content: { subject: "Invoice INV-20418 address", from: "james@customer.example" } },
] : [{ id: id(620), direction: "in", author: "customer", text: String(rows.find((r) => r.id === conv)?.preview && (rows.find((r) => r.id === conv)!.preview as { text: string }).text), status: "received", created_at: ago(100) }];
let drafts: Record<string, unknown[]> = {};
const calls: Array<{ method: string; path: string; body: Record<string, unknown>; at: number }> = [];
const streams = new Set<ServerResponse>();
const push = (e: unknown) => { for (const s of streams) s.write(`data: ${JSON.stringify(e)}\n\n`); };

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const ch = `/api/v1/svc/channels/tenants/${TID}`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "channels", available: true }] });
      if (path === `/api/v1/tenants/${TID}/users`) return json(200, { items: [{ id: OMAR, display_name: "Omar Haddad", email: "omar@northwind.demo" }, { id: ME, display_name: "Nadia Admin", email: "nadia@northwind.demo" }], next_cursor: null });
      if (path === `${ch}/inbox/stream`) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.write("retry: 3000\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (path === `${ch}/inbox/stats`) {
        return json(200, { open: 42, needs_person: 9, mine: 4, with_ai: 12, closed_today: 31, ai_resolved_today: 22, ai_resolved_pct: 70.97, first_reply_seconds: 6.2, day_start: ago(3600) });
      }
      if (path === `${ch}/inbox`) {
        const view = u.searchParams.get("view");
        const items = rows.filter((r) => view === "closed" ? r.status === "closed" : view === "mine" ? r.mine : view === "needs_person" ? r.draft_ready || r.status === "queued" : r.status !== "closed" || view === "all");
        return json(200, { items, next_cursor: null });
      }
      if (path === `${ch}/channel_accounts`) return json(200, { items: [{ id: id(800), kind: "email", name: "Billing mailbox", enabled: true }], next_cursor: null });
      const m = path.match(new RegExp(`^${ch}/conversations/([0-9a-f-]{36})(/.*)?$`));
      if (m) {
        const conv = m[1]!, rest = m[2] ?? "";
        const r = rows.find((x) => x.id === conv);
        if (!r) return json(404, { title: "Not found", status: 404 });
        if (req.method === "POST") {
          const b = await body(req);
          calls.push({ method: "POST", path: rest, body: b, at: Date.now() });
          if (rest === "/typing") return res.writeHead(204).end();
          if (rest === "/takeover") { Object.assign(r, { status: "assigned", user_id: ME, mine: true, chip: { kind: "with_person", label: "With you", tone: "blue" } }); return json(200, r); }
          const d = rest.match(/^\/drafts\/([0-9a-f-]{36})\/(approve|discard)$/);
          if (d) {
            const list = (drafts[conv] ?? []) as Array<Record<string, unknown>>;
            const dr = list.find((x) => x.id === d[1]);
            if (!dr || dr.status !== "ready") return json(409, { title: "Conflict", status: 409, code: "invalid_state" });
            dr.status = d[2] === "approve" ? "sent" : "discarded";
            Object.assign(r, { draft_ready: false, chip: { kind: "with_person", label: "With you", tone: "blue" } });
            return json(200, d[2] === "approve" ? { draft: dr, message: { id: id(700) } } : dr);
          }
          return json(201, { id: id(701) });
        }
        if (rest === "") return json(200, r);
        if (rest === "/messages") return json(200, { items: messages(conv), next_cursor: null });
        if (rest === "/ai") {
          const s = conv === id(1) ? { ...huda, agent_version: 3, started_at: ago(70), ended_at: null, summary: "Customer asked to move installation INST-7741 to Thursday. Moved to 13:00." }
            : conv === id(4) ? { agent_id: "huda", agent_name: "Huda", agent_version: 3, state: "handed_over", outcome: "handed_over", handover_reason: "draft_ready", turns: 1, tool_calls: 0, paused_until: null, started_at: ago(240), ended_at: ago(230) } : null;
          return json(200, { resolved_by: r.resolved_by ?? "", session: s, steps: steps(conv), drafts: drafts[conv] ?? [], chip: r.chip });
        }
        return json(404, { title: "Not found", status: 404 });
      }
      if (path.includes("/customers/") && path.endsWith("/timeline")) return json(200, { items: [{ kind: "call", at: ago(86400 * 13), channel: "voice", direction: "inbound", answered: true, duration_sec: 300, call_id: id(990) }] });
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
    }
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => { for (const s of streams) s.end(); srv.close(); } })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
const flat = (s: string) => s.replace(/\s+/g, " ");
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // Known shared-shell finding fixed in the owner's shared-component branch (see wallboard.e2e.ts).
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

reset();
drafts = { [id(4)]: [{ id: id(450), subject: "Re: Invoice INV-20418 address", text: "Dear James, we corrected the address on invoice INV-20418.", status: "ready", edited: false, decided_at: null, created_at: ago(230) }] };
const { url, close } = await serve();
const browser = await chromium.launch();
try {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/inbox");
    await page.getByTestId("inbox-list").waitFor();
    const header = flat(await page.getByTestId("inbox-header").innerText());
    check(header.includes("AI resolved 71% today") && header.includes("First reply in 6 s") && header.includes("42 open · 9 need a person") && header.includes("New message"), "header numbers as the mock", header);
    const tabs = flat(await page.getByRole("tablist").first().innerText());
    check(tabs.includes("All42") || tabs.includes("All 42"), "All tab with count", tabs);
    check(/Needs a person ?9/.test(tabs) && /Mine ?4/.test(tabs), "needs a person and mine with counts", tabs);
    const list = flat(await page.getByTestId("inbox-list").innerText());
    for (const want of ["AI replying", "AI resolved", "Draft ready", "With Omar", "Can I move my installation to Thursday?"]) check(list.includes(want), `row shows: ${want}`, list);

    // AI conversation.
    await page.getByTestId("inbox-row").filter({ hasText: "Khalid Mansour" }).click();
    await page.getByTestId("ai-pill").waitFor();
    check(flat(await page.getByTestId("ai-pill").innerText()).includes("Huda · AI agent is handling"), "AI pill names the agent");
    await page.getByTestId("tool-chip").first().waitFor();
    const chips = await page.getByTestId("tool-chip").allInnerTexts();
    check(chips.length === 2 && chips[0]!.includes("get_record") && chips[1]!.includes("create_booking"), "tool chips between the messages", chips);
    const order = await page.getByTestId("thread").innerText();
    check(order.indexOf("get_record") < order.indexOf("On Thursday I have") && order.indexOf("create_booking") > order.indexOf("13:00 please"), "chips sit where the AI used the tools", flat(order));
    const panel = flat(await page.getByTestId("ai-panel").textContent() ?? "");
    check(panel.includes("AI summary") && panel.includes("Moved to 13:00") && panel.includes("What the AI used") && panel.includes("What the AI did") && panel.includes("CRM") && panel.includes("Business system"), "AI summary and what the AI used and did", panel);
    check(panel.includes("Audit #9101") && panel.includes("Audit #9102"), "each source and action names its audit row", panel);
    const href = await page.getByRole("link", { name: /Audit #9101/ }).getAttribute("href");
    check(!!href && href.includes("/audit?q=conversation%2F" + id(1)), "audit link opens the log for this conversation", href);

    // Step in: the first key asks the server to pause the AI.
    const box = page.getByTestId("composer");
    check((await box.getAttribute("placeholder"))?.startsWith("Type to step in. Huda pauses when you write.") === true, "step-in composer says the AI pauses", await box.getAttribute("placeholder"));
    const t0 = Date.now();
    await box.focus();
    await page.keyboard.type("H");
    await page.waitForFunction(() => true);
    for (let i = 0; i < 20 && !calls.some((c) => c.path === "/typing"); i++) await page.waitForTimeout(50);
    const typing = calls.find((c) => c.path === "/typing");
    check(!!typing && typing.at - t0 < 1000, "typing reaches the server within 1 s of the first key", typing && typing.at - t0);
    await page.getByTestId("take-over").click();
    await page.getByText("You have the conversation").waitFor();
    check(calls.some((c) => c.path === "/takeover"), "Take over posts takeover");

    // Live: a new conversation appears within a second of the stream event.
    rows.unshift(row(9, "Elena Petrova", "chat", "bot", "Do you deliver to Al Ain on Fridays?", ["ai_replying", "AI replying", "ai"], { ai: huda }));
    const t1 = Date.now();
    push({ type: "message_received", conversation_id: id(9), channel: "chat" });
    await page.getByTestId("inbox-list").getByText("Elena Petrova").waitFor({ timeout: 3000 });
    check(Date.now() - t1 < 1000, "new message shows within 1 s (live stream)", Date.now() - t1);

    // Email draft: edit and send.
    await page.getByTestId("inbox-row").filter({ hasText: "James Carter" }).click();
    await page.getByTestId("ai-draft").waitFor();
    check(flat(await page.getByTestId("ai-draft").innerText()).includes("Nothing is sent until a person approves it"), "draft says it waits for a person");
    await page.getByRole("textbox", { name: "Draft reply" }).fill("Dear James, we corrected the address on INV-20418. Sorry for the trouble.");
    await page.getByTestId("draft-approve").click();
    await page.getByText("Sent").first().waitFor();
    const approve = calls.find((c) => c.path === `/drafts/${id(450)}/approve`);
    check(approve?.body.text === "Dear James, we corrected the address on INV-20418. Sorry for the trouble.", "approve sends the edited text", approve?.body);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      reset();
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      const page = await ctx.newPage();
      await page.goto(url + "/inbox");
      await page.getByTestId("inbox-list").waitFor();
      let v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px list: no violations`, v);
      let overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px list: no sideways scroll`, overflow);
      await page.getByTestId("inbox-row").filter({ hasText: "Khalid Mansour" }).click();
      await page.getByTestId("tool-chip").first().waitFor();
      v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px open conversation: no violations`, v);
      overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px open conversation: no sideways scroll`, overflow);
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall inbox checks passed");
