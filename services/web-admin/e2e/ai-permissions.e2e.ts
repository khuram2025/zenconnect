/**
 * AI permissions tab on the Integrations page (build plan P3-03, ADR 0023 section 8). Serves dist/web with
 * an in-memory stand-in for the ai-gateway permissions API (services/ai-gateway/internal/server/permissions.go:
 * same routes, same field errors) and checks:
 *   - each AI action shows its shipped policy and "Policy only" until the company adds rules;
 *   - an admin adds rules (AI agents need approval up to an amount, supervisors allowed), sees a field error
 *     from the server next to the field, fixes it and saves; the saved rules come back from the API;
 *   - removing every rule hands the action back to the policy, and the export link points at the CSV report;
 *   - a supervisor sees the rules read-only;
 *   - axe (WCAG 2.1 A/AA), light and dark, 320/768/1440 px, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/ai-permissions.e2e.ts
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
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "perm@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

interface Row { tool: string; actor: string; effect: string; max_amount: number | null; approver_roles: string[]; note: string; updated_by?: string; updated_at?: string }
const TOOLS = [
  { name: "crm_lookup_contact", effect: "allow", rules: [] },
  { name: "issue_refund", effect: "approve", rules: [{ name: "refund-over-100", effect: "approve", approver_roles: ["supervisor"], reason: "Refunds over 100 need a supervisor" }] },
  { name: "update_record", effect: "confirm", rules: [] },
];
const ACTORS = [["*", "everyone"], ["ai_agent", "AI agents"], ["copilot", "the copilot"], ["chat_bot", "the chat bot"], ["role:tenant_admin", "tenant admins"], ["role:supervisor", "supervisors"], ["role:agent", "agents"]]
  .map(([id, label]) => ({ id, label }));
let rows: Row[] = [];
let canEdit = true;
const puts: Array<{ tool: string; rules: Row[] }> = [];
const bodyOf = () => ({ tools: TOOLS, items: rows, actors: ACTORS, effects: ["allow", "confirm", "approve", "deny"], can_edit: canEdit, applies_within_seconds: 60 });
const ACTOR_RE = /^(\*|ai_agent|copilot|chat_bot|agent:[a-z0-9][a-z0-9_-]{0,62}|role:[a-z_]{1,40})$/;

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const base = `/api/v1/svc/ai-gateway/tenants/${TID}/ai/permissions`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "integrations", available: true }, { name: "ai-gateway", available: true }, { name: "voice-agent", available: true }] });
      if (path === `/api/v1/svc/voice-agent/tenants/${TID}/voice/sessions`) return json(200, { items: [], next_cursor: null });
      if (path === "/api/v1/svc/integrations/integrations/connectors") return json(200, { items: [] });
      if (path.startsWith("/api/v1/svc/integrations/")) return json(200, { items: [], next_cursor: null });
      if (path === base && req.method === "GET") return json(200, bodyOf());
      if (path.startsWith(base + "/") && req.method === "PUT") {
        if (!canEdit) return json(403, { title: "Forbidden", status: 403, detail: "Only company admins change AI permissions" });
        const tool = path.slice(base.length + 1);
        const b = await readBody(req) as { rules: Row[] };
        const errors: Array<{ field: string; message: string }> = [];
        b.rules.forEach((r, i) => {
          if (!ACTOR_RE.test(r.actor)) errors.push({ field: `rules[${i}].actor`, message: "one of *, ai_agent, copilot, chat_bot, agent:<id>, role:<role>" });
          if (r.max_amount != null && !(r.max_amount > 0)) errors.push({ field: `rules[${i}].max_amount`, message: "must be more than 0" });
        });
        if (errors.length) return json(422, { type: "https://zenconnect.dev/errors/validation_failed", title: "Some rules need attention", status: 422, errors });
        puts.push({ tool, rules: b.rules });
        rows = [...rows.filter((r) => r.tool !== tool), ...b.rules.map((r) => ({ ...r, tool, updated_by: "nadia", updated_at: new Date().toISOString() }))];
        return json(200, bodyOf());
      }
      return json(404, { title: "Not found", status: 404, detail: "No such route" });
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
const pick = async (page: Page, trigger: string, option: string) => {
  await page.locator(trigger).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};
const card = (page: Page, tool: string) => page.locator("[data-testid=ai-permissions] > div", { has: page.locator(`h3#perm-${tool}`) });
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}
async function open(page: Page, url: string) {
  await page.goto(url + "/integrations");
  await page.getByRole("tab", { name: "AI permissions" }).click();
  await page.locator("[data-testid=ai-permissions]").waitFor();
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  // ---- admin ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await open(page, url);
    const refund = card(page, "issue_refund");
    const text = (await refund.innerText()).replace(/\s+/g, " ");
    check(text.includes("Policy: Needs approval") && text.includes("Policy only") && text.includes("Refunds over 100 need a supervisor (approved by supervisor)"), "action shows its shipped policy and no company rules yet", text);
    const href = await page.getByRole("link", { name: "Export report" }).getAttribute("href");
    check(href === `/api/v1/svc/ai-gateway/tenants/${TID}/ai/permissions/report.csv`, "export link points at the CSV report", href);

    // Two rules: AI agents need approval with an amount limit; supervisors allowed.
    await refund.getByRole("button", { name: "Add rule" }).click();
    await pick(page, "#perm-issue_refund-0-actor", "AI agents");
    await pick(page, "#perm-issue_refund-0-effect", "Needs approval");
    await page.locator("#perm-issue_refund-0-amount").fill("0");
    await refund.getByRole("button", { name: "Add rule" }).click();
    await pick(page, "#perm-issue_refund-1-actor", "Supervisors");
    await pick(page, "#perm-issue_refund-1-effect", "Allowed");
    check(await page.locator("#perm-issue_refund-1-roles").isDisabled(), "approved-by only applies to rules that need approval");
    // The server refuses a zero limit and the message shows at the field.
    await refund.getByRole("button", { name: "Save issue refund" }).click();
    await refund.getByText("must be more than 0").waitFor({ timeout: 5000 }).catch(() => {});
    check(await refund.getByText("must be more than 0").isVisible(), "server field error shown next to the amount");
    check(puts.length === 0, "nothing saved while a field is wrong", puts.length);
    await page.locator("#perm-issue_refund-0-amount").fill("250");
    await refund.getByRole("button", { name: "Save issue refund" }).click();
    await refund.getByText("Company rules: anyone not listed is refused").waitFor({ timeout: 5000 }).catch(() => {});
    const sent = puts.at(-1);
    check(sent?.tool === "issue_refund" && JSON.stringify(sent.rules.map((r) => [r.actor, r.effect, r.max_amount, r.approver_roles])) === JSON.stringify([["ai_agent", "approve", 250, ["supervisor"]], ["role:supervisor", "allow", null, []]]),
      "saved rules: AI agents need a supervisor up to 250, supervisors allowed", sent);
    check(await refund.getByText("Company rules: anyone not listed is refused").isVisible(), "card says anyone not listed is refused once managed");
    check(!(await refund.getByRole("button", { name: "Save issue refund" }).count()), "save button goes away once saved");
    check(await page.locator("#perm-issue_refund-0-amount").inputValue() === "250", "saved amount comes back from the API");

    // Remove both rules: the action goes back to the policy.
    await refund.getByRole("button", { name: /Remove the rule for Supervisors/ }).click();
    await refund.getByRole("button", { name: /Remove the rule for AI agents/ }).click();
    check(await refund.getByText("Saving with no rules hands this action back to the shipped policy.").isVisible(), "explains that no rules means the shipped policy");
    await refund.getByRole("button", { name: "Save issue refund" }).click();
    await refund.getByText("Policy only").waitFor({ timeout: 5000 }).catch(() => {});
    check(puts.at(-1)?.rules.length === 0 && rows.length === 0, "cleared rules saved", puts.at(-1));
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- supervisor: read-only ----
  rows = [{ tool: "issue_refund", actor: "ai_agent", effect: "approve", max_amount: 250, approver_roles: ["supervisor"], note: "" }];
  canEdit = false;
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await open(page, url);
    const refund = card(page, "issue_refund");
    check(!(await page.getByRole("button", { name: "Add rule" }).count()), "supervisor cannot add rules");
    check(!(await refund.getByRole("button", { name: /Remove the rule/ }).count()), "supervisor cannot remove rules");
    check(await page.locator("#perm-issue_refund-0-amount").isDisabled() && await page.locator("#perm-issue_refund-0-actor").isDisabled(), "supervisor's fields are read-only");
    check((await page.locator("#perm-issue_refund-0-actor").inputValue()) === "AI agents", "rule shows who it is for", await page.locator("#perm-issue_refund-0-actor").inputValue());
    await ctx.close();
  }

  // ---- axe, light and dark, three widths (admin with one managed action) ----
  canEdit = true;
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await open(page, url);
      await page.waitForTimeout(300);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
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
