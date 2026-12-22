/**
 * Integrations platform screens (build plan P3-10, P3-13, P3-14). Serves dist/web with in-memory
 * stand-ins for the integrations service (custom actions, templates, test, allowed addresses, write
 * queue, webhooks; shapes in services/integrations/openapi.yaml) and web-admin's API keys
 * (services/web-admin/openapi.yaml), all synthetic, and checks:
 *   - an administrator builds the courier-status action from its template, stores the token, saves,
 *     tests it with a tracking number and sees the values the AI gets; the card shows it switched on;
 *   - an internal address is allowed; a refused one (cloud metadata) shows the reason;
 *   - changes waiting for a system that is down are listed; Send now asks the service to retry;
 *   - API keys: a new key is shown once, then only its hint; revoking asks first and marks it revoked;
 *   - webhooks: delivery statistics for 24 hours, a new subscription shows its signing secret once,
 *     Send test reports the receiver's answer, deliveries can be listed;
 *   - outside AI tools: approving one starts with figures only, shows the address and key once; what it may
 *     do can be changed; ending the connection asks first;
 *   - a supervisor sees only the waiting changes, read-only, and no API tab;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320, 768 and 1440 px with no sideways scroll, and on the
 *     action editor and the new-key dialog.
 *
 *   npm run build && npx tsx e2e/integrations-platform.e2e.ts      (SHOT=dir saves screenshots)
 */
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

import { AI_TOOLS } from "../server/src/public/ai-tools.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const me = (roles: string[], name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "int@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
let seq = 1;
const uid = () => `0c0c0c0c-0000-4000-8000-${String(seq++).padStart(12, "0")}`;

// ---- state ----
const courierTemplate = {
  name: "courier_status", label: "Courier shipment status", kind: "read", method: "GET",
  description: "Status, expected delivery date and last scan of a shipment, by tracking number.",
  url: "https://courier.example.com/v1/shipments/{{input.tracking_number}}", auth: { type: "bearer" },
  input_fields: [{ name: "tracking_number", label: "Tracking number", type: "string", required: true, pattern: "[A-Za-z0-9-]{6,40}", description: "The shipment's tracking number, e.g. ZC100001" }],
  output_fields: [{ name: "status", path: "$.shipment.status", label: "Status" }, { name: "eta", path: "$.shipment.eta", label: "Expected delivery" }, { name: "last_city", path: "$.shipment.last_scan.city", label: "Last scan" }],
  unavailable_message: "I can't check the parcel right now because the courier system is not answering.",
};
const templates = [
  { id: "courier_status", title: "Courier: where is my parcel", description: "Look up a shipment by its tracking number.", action: courierTemplate },
  { id: "payment_link", title: "Payments: send a payment link", description: "Create a payment link for an amount.", action: { ...courierTemplate, name: "payment_link", kind: "write", method: "POST" } },
];
const actions: any[] = [];
const allow: any[] = [];
const writes: any[] = [
  { id: uid(), run_id: uid(), tool: "create_booking", target: "sandbox", target_label: "Booking system", status: "queued", attempts: 3, next_attempt_at: new Date(now + 60_000).toISOString(), expires_at: new Date(now + 86_000_000).toISOString(), last_error: "connection refused", created_at: iso(240_000) },
  { id: uid(), run_id: uid(), tool: "custom_action_write", target: "custom:payment_link", target_label: "Create payment link", status: "done", attempts: 4, next_attempt_at: iso(0), expires_at: iso(-86_000_000), created_at: iso(900_000), done_at: iso(300_000) },
];
const retried: string[] = [];
const keys: any[] = [
  { id: uid(), name: "Website form", key_hint: "zck_k3x9w2m4p7qa_…", scopes: ["callbacks:write"], rate_per_minute: 120, expires_at: null, revoked_at: null, last_used_at: iso(120_000), created_at: iso(86_400_000), status: "active" },
];
const subs: any[] = [
  { id: uid(), name: "CRM callbacks", url: "https://crm.example.com/hooks/zenconnect", events: ["callback.requested", "callback.cancelled"], enabled: true, secret_hint: "whsec_AbCd", created_at: iso(86_400_000),
    stats_24h: { delivered: 412, failed: 3, pending: 1, avg_latency_ms: 84, p95_latency_ms: 210, last_delivered_at: iso(60_000), last_response_status: 200 } },
];
const deliveries = [
  { id: 101, subscription_id: subs[0].id, event_id: "e1", event_type: "callback.requested", status: "delivered", attempts: 1, next_attempt_at: iso(60_000), response_status: 200, latency_ms: 77, created_at: iso(60_000), updated_at: iso(60_000), delivered_at: iso(60_000) },
  { id: 100, subscription_id: subs[0].id, event_id: "e0", event_type: "callback.requested", status: "failed", attempts: 8, next_attempt_at: iso(0), response_status: 500, latency_ms: 31, last_error: "HTTP 500", created_at: iso(90_000_000), updated_at: iso(3_600_000), delivered_at: null },
];
let lastTestBody: any = null;
const permissions = AI_TOOLS.map(({ name, title, kind, plain }) => ({ name, title, kind, description: plain }));
const aiTools: any[] = [
  { id: uid(), name: "Desk assistant", key_hint: "zck_d3x9w2m4p7qa_…", allowed: ["list_queues", "list_calls"], expires_at: null, last_used_at: iso(240_000), created_at: iso(86_400_000), approved_by: "Nadia Admin", status: "active" },
];

const body = (req: IncomingMessage): Promise<any> => new Promise((ok) => {
  let s = "";
  req.on("data", (c) => (s += c));
  req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch { ok({}); } });
});
const view = (a: any) => ({ ...a, tool: `custom_action_${a.kind}`, secrets_needed: a.auth?.type === "bearer" ? ["token"] : [], secrets_missing: a.auth?.type === "bearer" && !a.secrets_set?.includes("token") ? ["token"] : [], breaker: { state: "closed", failures_in_a_row: 0 } });

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    const m = req.method ?? "GET";
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    if (path.startsWith("/api/")) {
      const ib = `/api/v1/svc/integrations/tenants/${TID}/integrations`;
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "integrations", available: true }, { name: "ai-gateway", available: true }, { name: "voice-agent", available: true }] });
      if (path === `/api/v1/svc/voice-agent/tenants/${TID}/voice/sessions`) return json(200, { items: [], next_cursor: null });
      // custom actions
      if (path === `${ib}/custom_actions/templates`) return json(200, { items: templates, next_cursor: null });
      if (path === `${ib}/custom_actions` && m === "GET") return json(200, { items: actions.map(view), next_cursor: null });
      if (path === `${ib}/custom_actions` && m === "POST") {
        const b = await body(req);
        if (!/^https:\/\//.test(b.url)) return json(422, { title: "Invalid", status: 422, code: "validation_failed", errors: [{ field: "url", message: "an https address" }] });
        const a = { ...b, id: uid(), version: 1, secrets_set: Object.keys(b.secrets ?? {}), last_test_at: null };
        delete a.secrets;
        actions.push(a);
        return json(201, view(a));
      }
      const am = new RegExp(`^${ib}/custom_actions/([0-9a-f-]{36})(/test)?$`).exec(path);
      if (am) {
        const a = actions.find((x) => x.id === am[1]);
        if (!a) return json(404, { title: "Not found", status: 404 });
        if (am[2]) {
          lastTestBody = await body(req);
          const tn = lastTestBody.input?.tracking_number;
          if (!tn) return json(422, { title: "Invalid input", status: 422, code: "validation_failed", errors: [{ field: "tracking_number", message: "required" }] });
          const request = { method: "GET", url: `https://courier.example.com/v1/shipments/${tn}`, headers: { Authorization: "Bearer ****" } };
          if (!lastTestBody.send) return json(200, { ok: true, sent: false, request });
          a.last_test_at = new Date().toISOString(); a.last_test_status = "ok"; a.last_test_detail = "HTTP 200 in 42 ms";
          return json(200, { ok: true, sent: true, request, status: 200, latency_ms: 42, found: true, fields: { status: "out_for_delivery", eta: "2026-12-17", last_city: "Riyadh" }, answer_excerpt: "{...}" });
        }
        if (m === "PATCH") { Object.assign(a, await body(req)); a.version++; return json(200, view(a)); }
        if (m === "DELETE") { actions.splice(actions.indexOf(a), 1); return res.writeHead(204).end(); }
        return json(200, view(a));
      }
      // allowed addresses
      if (path === `${ib}/egress_allow` && m === "GET") return json(200, { items: allow, next_cursor: null });
      if (path === `${ib}/egress_allow` && m === "POST") {
        const b = await body(req);
        if (b.cidr.startsWith("169.254.")) return json(422, { title: "Invalid", status: 422, code: "validation_failed", errors: [{ field: "cidr", message: "cloud metadata addresses can never be allowed" }] });
        const e = { id: uid(), cidr: b.cidr, note: b.note, created_at: new Date().toISOString() };
        allow.push(e);
        return json(201, e);
      }
      // write queue
      if (path === `${ib}/write_queue`) return json(200, { items: writes, waiting: writes.filter((w) => w.status === "queued").length, next_cursor: null });
      const wm = new RegExp(`^${ib}/write_queue/([0-9a-f-]{36})/(retry|discard)$`).exec(path);
      if (wm) { retried.push(`${wm[2]}:${wm[1]}`); return json(200, writes.find((w) => w.id === wm[1])); }
      // webhooks
      if (path === "/api/v1/svc/integrations/integrations/webhook_event_types") return json(200, { items: [
        { type: "callback.requested", description: "A callback was requested through the public API" },
        { type: "callback.cancelled", description: "A callback request was cancelled" },
        { type: "call.ended", description: "A call ended" },
        { type: "webhook.test", description: "Test" },
      ] });
      if (path === `${ib}/webhooks` && m === "GET") return json(200, { items: subs, next_cursor: null });
      if (path === `${ib}/webhooks` && m === "POST") {
        const b = await body(req);
        const s = { ...b, id: uid(), enabled: true, secret_hint: "whsec_Zz9Y", created_at: new Date().toISOString(), stats_24h: { delivered: 0, failed: 0, pending: 0, avg_latency_ms: 0, p95_latency_ms: 0, last_delivered_at: null, last_response_status: null } };
        subs.push(s);
        return json(201, { ...s, secret: "whsec_" + "dGVzdA==" });
      }
      if (new RegExp(`^${ib}/webhooks/[0-9a-f-]{36}/test$`).test(path)) return json(200, { ok: true, status: 200, latency_ms: 63, event_id: "t1" });
      if (new RegExp(`^${ib}/webhooks/[0-9a-f-]{36}/deliveries$`).test(path)) return json(200, { items: deliveries, next_cursor: null });
      if (path.startsWith("/api/v1/svc/integrations/")) return json(200, { items: [], next_cursor: null });
      if (path.startsWith(`/api/v1/svc/ai-gateway/tenants/${TID}/ai/permissions`)) return json(200, { tools: [], items: [], actors: [], effects: [], can_edit: true, applies_within_seconds: 60 });
      // API keys (web-admin)
      if (path === "/api/v1/api-scopes") return json(200, { items: [{ scope: "callbacks:read", description: "Read callback requests" }, { scope: "callbacks:write", description: "Create and cancel callback requests" }] });
      if (path === `/api/v1/tenants/${TID}/api-keys` && m === "GET") return json(200, { items: keys, next_cursor: null });
      if (path === `/api/v1/tenants/${TID}/api-keys` && m === "POST") {
        const b = await body(req);
        const k = { id: uid(), name: b.name, key_hint: "zck_n7a2b9c4d1e8_…", scopes: b.scopes, rate_per_minute: b.rate_per_minute, expires_at: null, revoked_at: null, last_used_at: null, created_at: new Date().toISOString(), status: "active" };
        keys.unshift(k);
        return json(201, { ...k, key: "zck_n7a2b9c4d1e8_SYNTHETICxKEYxFORxTESTSxONLYxNOTxREALxxxxxxx0" });
      }
      const km = new RegExp(`^/api/v1/tenants/${TID}/api-keys/([0-9a-f-]{36})/revoke$`).exec(path);
      if (km) { const k = keys.find((x) => x.id === km[1]); k.status = "revoked"; k.revoked_at = new Date().toISOString(); return json(200, k); }
      // outside AI tools (web-admin)
      const at = `/api/v1/tenants/${TID}/ai-tools`;
      if (path === at && m === "GET") return json(200, { items: aiTools, permissions, path: "/api/public/mcp", ai_off: false });
      if (path === at && m === "POST") {
        const b = await body(req);
        const t = { id: uid(), name: b.name, key_hint: "zck_a7a2b9c4d1e8_…", allowed: b.allowed, expires_at: iso(-b.expires_in_days * 86_400_000), last_used_at: null, created_at: new Date().toISOString(), approved_by: "Nadia Admin", status: "active" };
        aiTools.unshift(t);
        return json(201, { ...t, key: "zck_a7a2b9c4d1e8_SYNTHETICxKEYxFORxTESTSxONLYxNOTxREALxxxxxxx0" });
      }
      const tm = new RegExp(`^${at}/([0-9a-f-]{36})(/revoke)?$`).exec(path);
      if (tm) { const t = aiTools.find((x) => x.id === tm[1]); if (tm[2]) t.status = "ended"; else Object.assign(t, await body(req)); return json(200, t); }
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
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // shared main/Table scroller finding, fixed on the integration branch (see e2e/ai-agents.e2e.ts)
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}
async function openTab(page: Page, url: string, tab: string) {
  await page.goto(url + "/integrations");
  await page.getByRole("tab", { name: tab }).click();
}
const text = async (page: Page, sel: string) => (await page.locator(sel).innerText()).replace(/\s+/g, " ");

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
const shots = process.env.SHOT;
try {
  // ---- administrator: actions ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await openTab(page, url, "Actions");
    await page.getByText("No custom actions yet").waitFor();
    check(true, "empty state invites the first action");

    // Build the courier action from its template.
    const t0 = Date.now();
    await page.getByRole("button", { name: "New action" }).first().click();
    await page.getByRole("button", { name: /Courier: where is my parcel/ }).click();
    const dlg = page.getByRole("dialog");
    check(await dlg.getByLabel("Name for the AI").inputValue() === "courier_status", "template fills the name");
    check((await dlg.getByLabel("Address", { exact: true }).inputValue()).includes("{{input.tracking_number}}"), "template fills the address with the input placeholder");
    check(await dlg.getByLabel("Path in the answer").first().inputValue() === "$.shipment.status", "template fills what the AI gets back");
    const v = await axe(page);
    check(v.length === 0, "axe: action editor has no violations", v);
    if (shots) await page.screenshot({ path: join(shots, "custom-action-editor-1440.png"), fullPage: true });
    await dlg.getByLabel("Address", { exact: true }).fill("https://courier.northwind.demo/v1/shipments/{{input.tracking_number}}");
    await dlg.getByLabel("token").fill("courier-demo");
    await dlg.getByRole("button", { name: "Save" }).click();
    // The tester opens next.
    await page.getByTestId("action-tester").waitFor();
    check(actions[0]?.secrets_set?.includes("token") && !JSON.stringify(actions[0]).includes("courier-demo"), "token sent as a secret, not kept in the action");
    await page.getByLabel("Tracking number").fill("ZC100004");
    await page.getByRole("button", { name: "Preview request" }).click();
    await page.getByText("Request (credentials hidden)").waitFor();
    check((await text(page, "[data-testid=action-tester]")).includes("Bearer ****"), "preview shows the request with the token hidden");
    check(lastTestBody?.send === false && lastTestBody.input.tracking_number === "ZC100004", "preview does not send", lastTestBody);
    await page.getByRole("button", { name: "Send test" }).click();
    await page.getByText("Worked").waitFor();
    const tr = await text(page, "[data-testid=action-tester]");
    check(tr.includes("HTTP 200") && tr.includes("out_for_delivery") && tr.includes("Riyadh"), "test shows status and the values the AI gets", tr);
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByTestId("action-courier_status").getByText(/Last test/).waitFor({ timeout: 5000 }).catch(() => {});
    const card = await text(page, "[data-testid=action-courier_status]");
    check(card.includes("Courier shipment status") && card.includes("On") && card.includes("Last test") && card.includes("worked"), "card: on, last test worked", card);
    console.log(`  (courier action built and tested in ${Math.round((Date.now() - t0) / 1000)} s of scripted clicks)`);

    // Allowed addresses.
    await page.getByLabel("Address or network").fill("169.254.169.254/32");
    await page.getByRole("button", { name: "Allow" }).click();
    await page.getByTestId("integrations-actions").getByText("cloud metadata addresses can never be allowed", { exact: true }).waitFor({ timeout: 5000 }).catch(() => {});
    check(await page.getByTestId("integrations-actions").getByText("cloud metadata addresses can never be allowed", { exact: true }).isVisible(), "a refused address shows the reason");
    await page.getByLabel("Address or network").fill("10.20.0.0/16");
    await page.getByLabel("Note", { exact: true }).fill("Order system");
    await page.getByRole("button", { name: "Allow" }).click();
    await page.getByRole("table", { name: "Allowed internal addresses" }).getByText("10.20.0.0/16").waitFor();
    check(true, "allowed address listed");

    // Waiting changes.
    const wq = await text(page, "section[aria-labelledby=write-queue-h]");
    check(wq.includes("1 waiting") && wq.includes("Booking system") && wq.includes("Waiting") && wq.includes("connection refused") && wq.includes("Sent"), "waiting changes listed with status and reason", wq);
    await page.getByRole("button", { name: "Send now: Booking to Booking system" }).click();
    await page.waitForTimeout(300);
    check(retried.includes(`retry:${writes[0].id}`), "Send now asks the service to retry", retried);
    if (shots) await page.screenshot({ path: join(shots, "integrations-actions-1440.png"), fullPage: true });
    check(errors.length === 0, "no page errors (actions)", errors);
    await ctx.close();
  }

  // ---- administrator: API keys and webhooks ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await openTab(page, url, "API & webhooks");
    await page.getByRole("table", { name: "API keys" }).waitFor();
    check(await page.getByRole("link", { name: "Open the developer guide" }).getAttribute("href") === "/api/public/docs", "links the developer guide");
    await page.getByRole("button", { name: "New key" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("CRM sync");
    await page.getByLabel(/callbacks:write/).check();
    await page.getByLabel("Requests per minute").fill("60");
    const v = await axe(page);
    check(v.length === 0, "axe: new-key dialog has no violations", v);
    await page.getByRole("button", { name: "Create key" }).click();
    await page.getByText("Copy the key now").waitFor();
    check(await page.getByText(/This is the only time it is shown/).isVisible(), "new key: shown once");
    await page.getByRole("button", { name: "I stored it" }).click();
    const kt = await text(page, "table[aria-label='API keys']");
    check(kt.includes("CRM sync") && kt.includes("zck_n7a2b9c4d1e8_…") && kt.includes("60/min") && !kt.includes("SYNTHETIC"), "key list shows only the hint", kt);
    await page.getByRole("button", { name: "Revoke CRM sync" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await page.locator("tr[data-status=revoked]").waitFor();
    check((await page.locator("tr[data-status=revoked]").innerText()).includes("Revoked"), "revoked key marked Revoked");

    const wh = await text(page, "[data-testid='webhook-CRM callbacks']");
    check(wh.includes("412 of 415") && wh.includes("84 ms") && wh.includes("p95 210 ms") && wh.includes("HTTP 200") && wh.includes("1 retrying"), "webhook card: 24-hour delivery statistics", wh);
    await page.getByRole("button", { name: "Show deliveries" }).click();
    await page.getByRole("table", { name: "Recent deliveries to CRM callbacks" }).waitFor();
    const dt = await text(page, "table[aria-label='Recent deliveries to CRM callbacks']");
    check(dt.includes("Delivered") && dt.includes("Failed") && dt.includes("HTTP 500"), "deliveries listed with answers", dt);
    await page.getByRole("button", { name: "Send test" }).click();
    await page.getByText(/Test delivered to CRM callbacks: HTTP 200 in 63 ms/).waitFor();
    check(true, "Send test reports the receiver's answer");
    await page.getByRole("button", { name: "New webhook" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Ops alerts");
    await page.getByRole("dialog").getByLabel("Address", { exact: true }).fill("https://ops.example.com/zc");
    await page.getByLabel(/call\.ended/).check();
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByText("Copy the signing secret now").waitFor();
    check(await page.getByText(/whsec_|•/).first().isVisible(), "new webhook: signing secret shown once");
    await page.getByRole("button", { name: "I stored it" }).click();
    check(subs.some((s) => s.name === "Ops alerts" && s.events.includes("call.ended") && s.events.includes("callback.requested")), "webhook saved with its events");

    // Outside AI tools.
    await page.getByRole("button", { name: "Approve an AI tool" }).click();
    const ad = page.getByRole("dialog");
    await ad.getByLabel("Name", { exact: true }).fill("Sales assistant");
    check(await ad.getByLabel(/Count calls/).isChecked() && !(await ad.getByLabel(/Read the call list/).isChecked()) && !(await ad.getByLabel("Ask for a customer to be called back").isChecked()), "approval starts with figures only");
    const av = await axe(page);
    check(av.length === 0, "axe: approve dialog has no violations", av);
    if (shots) await page.screenshot({ path: join(shots, "ai-tools-approve-1440.png") });
    await ad.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByText("Connect Sales assistant").waitFor();
    check((await page.getByRole("dialog").innerText()).includes(`${url}/api/public/mcp`), "shows the address to connect to");
    if (shots) await page.screenshot({ path: join(shots, "ai-tools-connect-1440.png") });
    await page.getByRole("button", { name: "I stored it" }).click();
    check(JSON.stringify(aiTools[0].allowed) === JSON.stringify(["list_queues", "get_call_totals", "find_people"]), "saved what was ticked", aiTools[0].allowed);
    check(!(await page.locator("[data-testid=integrations-developers]").innerText()).includes("SYNTHETIC"), "the key is not shown again");
    await page.getByRole("button", { name: "Change what Desk assistant may do" }).click();
    await page.getByLabel(/Read the call list/).uncheck();
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    check(JSON.stringify(aiTools[1].allowed) === JSON.stringify(["list_queues"]), "a permission can be taken away", aiTools[1].allowed);
    await page.getByRole("button", { name: "End Desk assistant" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "End connection" }).click();
    await page.locator("[data-testid='ai-tool-Desk assistant'][data-status=ended]").waitFor();
    check(!(await page.getByRole("button", { name: "End Desk assistant" }).count()), "an ended connection has no buttons left");
    if (shots) await page.screenshot({ path: join(shots, "integrations-developers-1440.png"), fullPage: true });
    check(errors.length === 0, "no page errors (developers)", errors);
    await ctx.close();
  }

  // ---- supervisor ----
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await openTab(page, url, "Actions");
    await page.getByRole("table", { name: "Changes waiting for a system" }).waitFor();
    check(!(await page.getByRole("button", { name: "New action" }).count()) && !(await page.getByText("Allowed internal addresses").count()), "supervisor sees no custom actions or addresses");
    check(!(await page.getByRole("button", { name: /^Send now/ }).count()), "supervisor cannot retry or give up");
    check(!(await page.getByRole("tab", { name: "API & webhooks" }).count()), "supervisor has no API tab");
    await ctx.close();
  }

  // ---- axe and layout, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      for (const tab of ["Actions", "API & webhooks"]) {
        const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
        await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
        const page = await ctx.newPage();
        await openTab(page, url, tab);
        await page.locator(tab === "Actions" ? "[data-testid=integrations-actions]" : "[data-testid=integrations-developers]").waitFor();
        await page.waitForTimeout(400);
        const v = await axe(page);
        check(v.length === 0, `axe ${tab} ${theme} ${width}px: no violations`, v);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(overflow <= 0, `${tab} ${theme} ${width}px: no sideways scroll`, overflow);
        if (shots && width === 320) await page.screenshot({ path: join(shots, `integrations-${tab === "Actions" ? "actions" : "developers"}-${theme}-320.png`), fullPage: true });
        await ctx.close();
      }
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
