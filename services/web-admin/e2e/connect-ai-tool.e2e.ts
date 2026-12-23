/**
 * An outside AI tool signs in with OAuth (ADR 0175), from its first refused request to its first answer. Unlike the
 * other screens' tests this one runs the real server on a throw-away database, because the point is that the browser,
 * the console page and the server agree. The AI tool is a stand-in in this file; its addresses are made up and never
 * leave the browser. Checks:
 *   - the tool finds its way from the 401 to the console page;
 *   - someone not signed in signs in first and the request is still there, in full;
 *   - the page says who asks, from where and where the answer goes; figures only are ticked;
 *   - Approve returns to the tool, whose code gives it exactly what was ticked; Cancel returns with access_denied;
 *   - a person who is no administrator, an AI tool that is not listed and a foreign return address get no approval;
 *   - the administrator switches sign-in on under Integrations, sees the connection, and ends it;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320, 768 and 1440 px with no sideways scroll.
 *
 *   npm run build && TEST_PG_ADMIN_URL=... npx tsx e2e/connect-ai-tool.e2e.ts      (SHOT=dir saves screenshots)
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { ClientDocs } from "../server/src/public/client-docs.js";
import { PW, seeded } from "../server/test/public-seed.js";

if (!process.env.TEST_PG_ADMIN_URL) {
  console.log("SKIP: this test needs TEST_PG_ADMIN_URL (ci.sh starts a database)");
  process.exit(0);
}
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const shots = process.env.SHOT;

const SITE = "https://phone.example.test";
const TOOL = "https://tool.example.com/oauth/client.json";
const BACK = "https://tool.example.com/oauth/return";
const STATE = "s".repeat(1500); // longer than what survives a detour through single sign-on
const doc = { client_id: TOOL, client_name: "Sample Chat", redirect_uris: [BACK, "http://127.0.0.1/return"] };

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } }).axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // shared main/Table scroller finding, fixed on the integration branch (see e2e/ai-agents.e2e.ts)
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return r.violations.map((x) => `${x.id}: ${x.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

const s = await seeded({ publicUrl: SITE, webRoot: resolve(import.meta.dirname, "../dist/web"), aiClients: new ClientDocs(async () => ({ status: 200, body: JSON.stringify(doc), maxAgeSeconds: 0 })) });
await s.h.app.listen({ port: 0, host: "127.0.0.1" });
const url = `http://127.0.0.1:${(s.h.app.server.address() as AddressInfo).port}`;
/** The public address of the server, reached on this computer. */
const local = (address: string) => address.replace(SITE, url);
const browser = await chromium.launch();

/** Cookies of a signed-in browser, for the layout checks: signing in for each would meet the limit on sign-ins. */
let kept: Awaited<ReturnType<import("playwright").BrowserContext["storageState"]>> | undefined;
const open = async (o: { width?: number; theme?: "light" | "dark" } = {}) => {
  const ctx = await browser.newContext({ viewport: { width: o.width ?? 1440, height: 1000 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce", colorScheme: o.theme ?? "light", bypassCSP: true, storageState: kept });
  await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, o.theme ?? "light");
  await ctx.route("https://tool.example.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<title>back</title>back at the AI tool" }));
  // The page shows its tabs only where the integrations service runs; it has no part in this.
  await ctx.route("**/api/v1/services", (r) => r.fulfill({ json: { items: [{ name: "integrations", available: true }] } }));
  await ctx.route("**/api/v1/svc/integrations/**", (r) => r.fulfill({ json: { items: [], next_cursor: null } }));
  return { ctx, page: await ctx.newPage() };
};
const signIn = async (page: Page, email: string) => {
  await page.getByTestId("login-email").click();
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PW);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};
/** The stand-in: finds the page to open like a real tool does, starting from nothing but the MCP address. */
const start = async (change: Record<string, string> = {}) => {
  const refused = await fetch(`${url}/api/public/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const where = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "")?.[1];
  if (!where) throw new Error("the server does not say where to sign in");
  const resource = await (await fetch(local(where))).json() as { resource: string; authorization_servers: string[] };
  const server = await (await fetch(local(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`))).json() as { authorization_endpoint: string; token_endpoint: string; issuer: string };
  const verifier = randomBytes(32).toString("base64url");
  const u = new URL(local(server.authorization_endpoint));
  u.search = new URLSearchParams({ response_type: "code", client_id: TOOL, redirect_uri: BACK, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", resource: resource.resource, scope: "ai_tools", state: STATE, ...change }).toString();
  const finish = async (page: Page) => {
    await page.waitForURL(`${BACK}?**`);
    const back = new URL(page.url()).searchParams;
    if (back.get("state") !== STATE || back.get("iss") !== server.issuer) throw new Error("the answer is not for this request");
    if (!back.get("code")) return { error: back.get("error") };
    const r = await fetch(local(server.token_endpoint), { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: back.get("code")!, code_verifier: verifier, client_id: TOOL, redirect_uri: BACK, resource: resource.resource }) });
    return await r.json() as { access_token?: string; error?: string | null };
  };
  return { address: u.href, finish };
};
const tools = async (token: string) => {
  const r = await fetch(`${url}/api/public/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  return r.status === 200 ? ((await r.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name).join() : r.status;
};

try {
  const { ctx, page } = await open();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // ---- the administrator switches it on ----
  await page.goto(url);
  await signIn(page, "admin@acme.test");
  await page.waitForURL((u) => u.pathname !== "/login");
  await page.goto(`${url}/acme/integrations`);
  await page.getByRole("tab", { name: "API & webhooks" }).click();
  const card = page.getByTestId("ai-tool-sign-in");
  await card.waitFor();
  check(await card.getAttribute("data-enabled") === "false", "sign-in for AI tools is off to begin with");
  await page.getByRole("button", { name: "Set up sign-in for AI tools" }).click();
  const dlg = page.getByRole("dialog");
  check(await dlg.getByLabel("AI tools", { exact: true }).inputValue() === "chatgpt.com", "suggests ChatGPT");
  await dlg.getByLabel("AI tools", { exact: true }).fill("https://tool.example.com");
  await dlg.getByRole("switch").click();
  await dlg.getByRole("button", { name: "Save" }).click();
  await dlg.getByText(/Check the list/).waitFor();
  check(true, "a wrong address is explained at the field");
  await dlg.getByLabel("AI tools", { exact: true }).fill("tool.example.com");
  const dv = await axe(page);
  check(dv.length === 0, "axe: set-up dialog has no violations", dv);
  check(await dlg.getByText(`${SITE}/api/public/mcp`).isVisible() || (await dlg.innerHTML()).includes(`${SITE}/api/public/mcp`), "shows the address to enter in the AI tool");
  if (shots) await page.screenshot({ path: join(shots, "ai-tool-sign-in-set-up.png") });
  await dlg.getByRole("button", { name: "Save" }).click();
  await page.locator("[data-testid=ai-tool-sign-in][data-enabled=true]").waitFor();
  check((await card.innerText()).includes("Allowed to ask: tool.example.com"), "lists who may ask");
  await ctx.close();

  // ---- not signed in: sign in first, then approve ----
  const a = await open();
  const first = await start();
  await a.page.goto(first.address);
  await a.page.getByLabel("Work email").or(a.page.getByTestId("login-email")).first().waitFor();
  check(new URL(a.page.url()).pathname === "/login", "someone not signed in signs in first");
  await signIn(a.page, "admin@acme.test");
  await a.page.getByRole("heading", { name: "Connect Sample Chat to ZenConnect?" }).waitFor();
  const said = await a.page.locator("main").innerText();
  check(said.includes("tool.example.com") && said.includes("acme") && said.includes("Ada Admin"), "says who asks, for which company and who approves", said);
  check(await a.page.getByLabel(/Count calls/).isChecked() && !(await a.page.getByLabel(/Read the call list/).isChecked()) && !(await a.page.getByLabel("Ask for a customer to be called back").isChecked()), "starts with figures only");
  if (shots) await a.page.screenshot({ path: join(shots, "connect-ai-tool-1440.png"), fullPage: true });
  await a.page.getByLabel(/Look up staff names/).uncheck();
  await a.page.getByLabel("Name", { exact: true }).fill("Office chat");
  await a.page.getByRole("button", { name: "Approve", exact: true }).click();
  const got = await first.finish(a.page);
  check(await tools(got.access_token ?? "") === "list_queues,get_call_totals", "the AI tool can do what was ticked and no more", got.error);

  // ---- signed in already: cancel ----
  const second = await start();
  await a.page.goto(second.address);
  await a.page.getByRole("button", { name: "Cancel" }).click();
  check((await second.finish(a.page)).error === "access_denied", "Cancel tells the AI tool no");
  await a.page.goto(`${url}/connect-ai-tool`);
  await a.page.getByRole("heading", { name: "Start from the AI tool" }).waitFor();
  check(true, "an answered request is gone");

  // ---- requests that must not be approved ----
  for (const [change, heading, what] of [
    [{ redirect_uri: "https://evil.example/return" }, "The return address is not the AI tool's own", "a foreign return address is refused here, not followed"],
    [{ client_id: "https://other.example.com/client.json" }, "This AI tool is not on your company's list", "an AI tool that is not listed is refused"],
    [{ code_challenge_method: "plain" }, "Sample Chat cannot connect", "a request without PKCE is refused"],
  ] as const) {
    await a.page.goto((await start(change)).address);
    await a.page.getByRole("heading", { name: heading }).waitFor();
    check(await a.page.getByRole("button", { name: "Approve", exact: true }).count() === 0, what);
  }
  await a.page.goto((await start({ redirect_uri: "http://127.0.0.1:50123/return" })).address);
  await a.page.getByText(/a program on this computer/).waitFor();
  check(true, "warns when the answer goes to a program on this computer");

  // ---- the connection in the console ----
  await a.page.goto(`${url}/acme/integrations`);
  await a.page.getByRole("tab", { name: "API & webhooks" }).click();
  const item = a.page.getByTestId("ai-tool-Office chat");
  await item.waitFor();
  check((await item.innerText()).includes("Signs in from tool.example.com") && await item.getAttribute("data-status") === "active", "the console lists the connection", await item.innerText());
  if (shots) await a.page.screenshot({ path: join(shots, "ai-tool-sign-in-connected.png"), fullPage: true });
  await a.page.getByRole("button", { name: "End Office chat" }).click();
  await a.page.getByRole("dialog").getByRole("button", { name: "End connection" }).click();
  await a.page.locator("[data-testid='ai-tool-Office chat'][data-status=ended]").waitFor();
  check(await tools(got.access_token ?? "") === 401, "after ending it, the AI tool is refused");
  await a.ctx.close();

  // ---- no administrator ----
  const b = await open();
  const third = await start();
  await b.page.goto(third.address);
  await signIn(b.page, "lena@acme.test");
  await b.page.getByRole("heading", { name: "An administrator has to approve this" }).waitFor();
  check(await b.page.getByRole("button", { name: "Approve", exact: true }).count() === 0, "someone else cannot approve");
  await b.page.getByRole("button", { name: "Sign in as someone else" }).click();
  await signIn(b.page, "admin@acme.test");
  await b.page.getByRole("button", { name: "Approve", exact: true }).click();
  check(!!(await third.finish(b.page)).access_token, "an administrator can take over and approve");
  kept = await b.ctx.storageState();
  await b.ctx.close();

  // ---- axe and layout ----
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const c = await open({ width, theme });
      await c.page.goto((await start({ redirect_uri: "http://127.0.0.1:50123/return" })).address);
      await c.page.getByRole("button", { name: "Approve", exact: true }).waitFor();
      const v = await axe(c.page);
      check(v.length === 0, `axe ${theme} ${width}px: no violations`, v);
      const overflow = await c.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      if (shots && width === 320) await c.page.screenshot({ path: join(shots, `connect-ai-tool-${theme}-320.png`), fullPage: true });
      await c.ctx.close();
    }
  }
  check(errors.length === 0, "no page errors", errors);
} finally {
  await browser.close();
  await s.close();
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nALL PASS");
