/**
 * AI agents page on the agent registry (build plan P2-03). Serves dist/web with an in-memory stand-in for
 * the registry API (server/src/routes/ai-agent-registry.ts: same routes, same publish rules) and checks:
 *   - the table joins registry agents with the voice agent's built-in ones and their live calls;
 *   - an admin creates an agent with the builder (id from the name), is told to choose a handover queue before publishing,
 *     saves the draft with a queue, publishes, rolls an older agent back and archives it;
 *   - a supervisor sees the same screen read-only (no create, no publish, no rollback, disabled fields);
 *   - axe (WCAG 2.1 A/AA) on the page and on the open agent, light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/ai-agents.e2e.ts
 */
import { createServer, type IncomingMessage } from "node:http";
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
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const me = (roles: string[], name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "ai@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});
const QUEUES = [{ name: "support", display_name: "Support", number: "8001" }, { name: "billing", display_name: "Billing", number: "8002" }];

// ---- in-memory registry (mirrors the server's rules that the page shows) ----
interface Ver { version: number; definition: Record<string, unknown> & { name: string; handoff?: { queue?: string } }; note: string | null; created_at: string; updated_at: string; published_at: string | null }
interface Agent { agent_id: string; name: string; status: "draft" | "published" | "archived"; draft_version: number | null; published_version: number | null; updated_at: string; versions: Ver[] }
const now = () => new Date().toISOString();
const def = (name: string, queue?: string) => ({ name, profile: "appliance", instructions: "Help with orders.", languages: ["en"], default_language: "en", ...(queue ? { handoff: { queue } } : {}), tools: [{ name: "get_record", description: "Look up an order", parameters: { type: "object" } }] });
let agents: Agent[] = [];
const publishes: unknown[] = [];
function reset() {
  const t = new Date(Date.now() - 86_400_000).toISOString();
  agents = [{
    agent_id: "order-help", name: "Order help", status: "published", draft_version: 3, published_version: 2, updated_at: t,
    versions: [
      { version: 1, definition: def("Order help", "support"), note: "First", created_at: t, updated_at: t, published_at: t },
      { version: 2, definition: def("Order help", "support"), note: "Shorter greeting", created_at: t, updated_at: t, published_at: t },
      { version: 3, definition: def("Order help", "support"), note: "Adds refunds", created_at: t, updated_at: t, published_at: null },
    ],
  }];
  publishes.length = 0;
}
const listRow = (a: Agent) => {
  const v = a.versions.find((x) => x.version === (a.draft_version ?? a.published_version));
  return { agent_id: a.agent_id, name: a.name, status: a.status, draft_version: a.draft_version, published_version: a.published_version, updated_at: a.updated_at,
    languages: v?.definition.languages ?? null, profile: v?.definition.profile ?? null, handoff_queue: v?.definition.handoff?.queue ?? null, tools: (v?.definition.tools as unknown[] | undefined)?.length ?? 0 };
};
const doc = (a: Agent, n: number | null) => { const v = a.versions.find((x) => x.version === n); return v ? { version: v.version, definition: v.definition, note: v.note, published_at: v.published_at } : null; };

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    const problem = (status: number, code: string, title: string, detail: string, errors: unknown[] = []) =>
      json(status, { type: `https://zenconnect.dev/errors/${code}`, title, status, detail, errors });
    if (path.startsWith("/api/")) {
      const base = `/api/v1/tenants/${TID}/ai-agents`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === `${base}/live`) {
        const live = new Map([["order-help", 3]]);
        const reg = agents.filter((a) => a.status === "published").map((a) => ({ id: a.agent_id, name: a.name, languages: ["en"], live: live.get(a.agent_id) ?? 0 }));
        return json(200, { live: 5, source: "voice-agent", agents: [...reg, { id: "noor", name: "Noor", languages: ["ar", "en"], live: 2 }] });
      }
      if (path === `/api/v1/svc/acd/tenants/${TID}/queues`) return json(200, { items: QUEUES });
      // Evaluations (P2-18): no cases here, so publishing needs none (e2e/ai-platform.e2e.ts covers them).
      if (/\/ai-agents\/[^/]+\/eval-cases(\/starter)?$/.test(path)) return json(req.method === "POST" ? 201 : 200, { items: [], suite_hash: "0".repeat(32), max: 50 });
      if (/\/ai-agents\/[^/]+\/eval-runs$/.test(path)) return json(200, { items: [], suite_hash: "0".repeat(32), cases: 0, draft_version: null, published_version: null, available: true, regression_points: 5 });
      if (path === base && req.method === "GET") return json(200, { items: agents.map(listRow) });
      if (path === base && req.method === "POST") {
        const b = await body(req) as { agent_id: string; definition: Ver["definition"]; note?: string };
        if (agents.some((a) => a.agent_id === b.agent_id)) return problem(409, "agent_exists", "Conflict", `An AI agent with id ${b.agent_id} already exists`);
        agents.push({ agent_id: b.agent_id, name: b.definition.name, status: "draft", draft_version: 1, published_version: null, updated_at: now(),
          versions: [{ version: 1, definition: b.definition, note: b.note ?? null, created_at: now(), updated_at: now(), published_at: null }] });
        return json(201, { agent_id: b.agent_id, status: "draft", draft_version: 1, published_version: null });
      }
      const m = path.slice(base.length + 1).split("/");
      const a = agents.find((x) => x.agent_id === m[0]);
      if (path.startsWith(base + "/") && !a) return problem(404, "not_found", "Not found", "No such AI agent");
      if (a && m.length === 1) return json(200, { ...listRow(a), draft: doc(a, a.draft_version), published: doc(a, a.published_version) });
      if (a && m[1] === "versions") {
        return json(200, { items: [...a.versions].reverse().map(({ definition: _d, ...v }) => ({ ...v, is_draft: v.version === a.draft_version, is_published: v.version === a.published_version })) });
      }
      if (a && m[1] === "draft" && req.method === "PUT") {
        const b = await body(req) as { definition: Ver["definition"] };
        let v = a.versions.find((x) => x.version === a.draft_version);
        if (v) { v.definition = b.definition; v.updated_at = now(); } else {
          v = { version: a.versions.length + 1, definition: b.definition, note: null, created_at: now(), updated_at: now(), published_at: null };
          a.versions.push(v); a.draft_version = v.version;
        }
        if (a.status !== "published") a.name = b.definition.name;
        if (a.status === "archived") a.status = "draft";
        a.updated_at = now();
        return json(200, { agent_id: a.agent_id, draft_version: a.draft_version, published_version: a.published_version });
      }
      if (a && m[1] === "publish" && req.method === "POST") {
        const b = await body(req) as { version?: number };
        publishes.push({ agent: a.agent_id, ...b });
        const version = b.version ?? a.draft_version;
        if (!version) return problem(409, "nothing_to_publish", "Conflict", "There is no draft to publish");
        const v = a.versions.find((x) => x.version === version)!;
        const q = v.definition.handoff?.queue;
        if (!q) return problem(422, "handover_queue_required", "Choose a handover queue", "An AI agent needs a queue of people to hand callers to before it can take calls", [{ field: "handoff.queue", message: "Required to publish" }]);
        if (!QUEUES.some((x) => x.name === q)) return problem(422, "unknown_queue", "Choose a handover queue", `There is no queue named ${q}`, [{ field: "handoff.queue", message: "No such queue" }]);
        v.published_at ??= now();
        a.status = "published"; a.published_version = version; a.name = v.definition.name; a.updated_at = now();
        if (a.draft_version === version) a.draft_version = null;
        return json(200, { agent_id: a.agent_id, status: "published", published_version: version, synced: true });
      }
      if (a && m[1] === "archive" && req.method === "POST") {
        a.status = "archived"; a.published_version = null; a.updated_at = now();
        return json(200, { agent_id: a.agent_id, status: "archived", synced: true });
      }
      return problem(404, "not_found", "Not found", "No such route");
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
const rowText = async (page: Page, name: string) => (await page.locator("tr", { hasText: name }).first().innerText().catch(() => "")).replace(/\s+/g, " ");
const pick = async (page: Page, trigger: string, option: string) => {
  await page.locator(trigger).click();
  await page.getByRole("option", { name: option }).click();
};
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
reset();
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  // ---- admin ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/ai-agents");
    await page.getByRole("button", { name: "Open Order help" }).waitFor();
    const order = await rowText(page, "Order help");
    check(order.includes("Live, version 2") && order.includes("Unpublished changes") && order.includes("support") && order.includes("3 live"), "registry agent row: live version, pending changes, queue, live calls", order);
    const noor = await rowText(page, "Noor");
    check(noor.includes("Built in") && noor.includes("2 live"), "built-in agent from the voice agent listed read-only", noor);

    // Create with the builder (P2-02): id from the name, English only, no queue yet.
    await page.getByRole("button", { name: "New AI agent" }).click();
    await page.locator("#na-name").fill("Billing help (EN)");
    check((await page.locator("#na-id").inputValue()) === "billing-help-en", "agent id is made from the name", await page.locator("#na-id").inputValue());
    await page.locator("#na-role").fill("Answer billing questions.");
    await page.locator("#na-lang-ar").click();
    for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Next" }).click();
    await page.locator("#na-survey").click(); // the builder asks by default; switched on again below
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: "Create and evaluate" }).click();
    await page.getByRole("button", { name: "Open the agent" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByText("Draft, version 1").waitFor();
    check((await dlg.innerText()).includes("Draft, not taking calls"), "new agent opens as a draft");
    // Publishing without a queue is refused and says why, next to the field.
    await dlg.getByRole("button", { name: "Publish draft" }).click();
    await dlg.getByRole("alert").waitFor();
    const alert = await dlg.getByRole("alert").innerText();
    check(alert.includes("Choose a handover queue") && (await dlg.innerText()).includes("Required to publish"), "publish without a queue shows the server's rule at the field", alert);
    // Choose a queue, save, publish.
    await pick(page, "#ag-queue", "Billing (8002)");
    // Topics that always go to a person (P2-05): one per line; blanks and repeats are dropped.
    await dlg.locator("#ag-topics").fill("legal advice\n\n استشارة قانونية \nLegal advice\n");
    // End-of-call satisfaction question (P1-03).
    await dlg.locator("#ag-survey").click();
    check(await dlg.getByRole("button", { name: "Publish draft" }).isDisabled(), "publish waits until the changed draft is saved");
    await dlg.getByRole("button", { name: "Save draft" }).click();
    await page.waitForFunction(() => !document.querySelector("[role=dialog] button[disabled]")?.textContent?.includes("Publish draft"), null, { timeout: 5000 }).catch(() => {});
    await dlg.getByRole("button", { name: "Publish draft" }).click();
    await dlg.getByText("Live, version 1").first().waitFor({ timeout: 5000 }).catch(() => {});
    const billing = agents.find((a) => a.agent_id === "billing-help-en");
    check(billing?.status === "published" && billing.published_version === 1 && billing.versions[0]!.definition.handoff?.queue === "billing", "saved with the queue and published", billing && listRow(billing));
    check(JSON.stringify(billing?.versions[0]!.definition.handoff?.topics) === JSON.stringify(["legal advice", "استشارة قانونية"]), "saved the agent's always-a-person topics, cleaned", billing?.versions[0]!.definition.handoff);
    check(JSON.stringify(billing?.versions[0]!.definition.survey) === JSON.stringify({ enabled: true }), "saved the satisfaction question switch", billing?.versions[0]!.definition.survey);
    await page.keyboard.press("Escape");
    check((await rowText(page, "Billing help (EN)")).includes("Live, version 1"), "table shows the new agent live", await rowText(page, "Billing help (EN)"));

    // Roll back Order help to version 1, from the versions list.
    await page.getByRole("button", { name: "Open Order help" }).click();
    await dlg.getByText("Version 1").first().waitFor();
    const rollbacks = dlg.getByRole("button", { name: "Roll back to this" });
    check((await rollbacks.count()) === 1, "only an earlier published version offers a rollback (not the live one, not the draft)", await rollbacks.count());
    await rollbacks.first().click();
    await page.waitForFunction(() => document.querySelector("[role=dialog]")?.textContent?.includes("Live, version 1"), null, { timeout: 5000 }).catch(() => {});
    const o = agents.find((a) => a.agent_id === "order-help")!;
    check(o.published_version === 1 && o.draft_version === 3 && JSON.stringify(publishes.at(-1)) === JSON.stringify({ agent: "order-help", version: 1 }), "rollback published version 1 and kept the draft", { pub: o.published_version, draft: o.draft_version, last: publishes.at(-1) });

    // axe on the open agent (admin, light, 1440) before archiving it.
    const v = await axe(page);
    check(v.length === 0, "axe: open agent dialog (admin) has no violations", v);

    // Archive asks once more.
    await dlg.getByRole("button", { name: "Archive" }).click();
    await dlg.getByRole("button", { name: "Archive: stop taking calls" }).click();
    await page.waitForFunction(() => !document.querySelector("[role=dialog]"), null, { timeout: 5000 }).catch(() => {});
    check(agents.find((a) => a.agent_id === "order-help")?.status === "archived", "archive after the second click");
    await page.locator("tr", { hasText: "Order help" }).getByText("Archived").waitFor({ timeout: 5000 }).catch(() => {});
    check((await rowText(page, "Order help")).includes("Archived"), "table shows it archived", await rowText(page, "Order help"));
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- supervisor: read-only ----
  reset();
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/ai-agents");
    await page.getByRole("button", { name: "Open Order help" }).waitFor();
    check(!(await page.getByRole("button", { name: "New AI agent" }).count()), "supervisor cannot create");
    await page.getByRole("button", { name: "Open Order help" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByText("Version 1").first().waitFor();
    const buttons = await dlg.getByRole("button").allInnerTexts();
    check(!buttons.some((b) => /Publish|Roll back|Archive|Save draft|Edit as JSON/.test(b)), "supervisor sees no publish, rollback, archive or save", buttons);
    check(await page.locator("#ag-name").isDisabled(), "supervisor's fields are read-only");
    await ctx.close();
  }

  // ---- axe: page and open agent, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  reset();
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/ai-agents");
      await page.getByRole("button", { name: "Open Order help" }).waitFor();
      await page.waitForTimeout(300);
      let v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px page: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      await page.getByRole("button", { name: "Open Order help" }).click();
      await page.getByRole("dialog").getByText("Version 1").first().waitFor();
      await page.waitForTimeout(200);
      v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px agent dialog: no violations`, v);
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
console.log("\nALL PASS");
