/**
 * Admin-set sign-in passwords on the Users page. Serves dist/web with a stubbed API (server/src/routes/users.ts:
 * POST /tenants/:tid/users takes an optional password; POST .../users/:id/reset_password takes an optional
 * password and answers {custom:true} or {initial_password}) and checks:
 *   - Add user: a typed password is sent, a short one keeps "Add user" disabled, an empty one sends no password
 *     and shows the generated one with the extension the person can also sign in with;
 *   - Set password (row menu, and the button on the person's page): "Type my own" posts the password and toasts where they sign in; a refused password
 *     shows the server's reason on the field; "Generate a strong one" posts no password and shows it once;
 *   - sign-in by extension on an appliance: the extension alone goes to the site company; "Extension in another
 *     company?" adds the company code (a lab box with several companies, e.g. 1001 in acme);
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px on both dialogs and the sign-in page, no sideways scroll.
 *
 *   npm run build && npx tsx e2e/users-password.e2e.ts
 */
import { createServer } from "node:http";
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
const session = {
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin", "supervisor", "agent"], sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
};
const SAM = "00000000-0000-4000-8000-000000000002";
const EXT_ID = "00000000-0000-4000-8000-0000000000e1";
const users = [
  { id: session.user.id, email: session.user.email, display_name: "Nadia Admin", roles: ["tenant_admin"], disabled: false, last_login_at: null, created_at: "2026-12-01T09:00:00Z", sip_subscriber_id: null, extension: "2001" },
  { id: SAM, email: "sam@northwind.demo", display_name: "Sam Agent", roles: ["agent"], disabled: false, last_login_at: null, created_at: "2026-12-01T09:00:00Z", sip_subscriber_id: "s2", extension: "2101" },
];
let signedIn = true;
const posted: Array<{ path: string; body: Record<string, unknown> }> = [];

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    const tooShort = () => json(422, { type: "https://zenconnect.dev/errors/validation_failed", title: "Some fields need attention", status: 422, code: "validation_failed",
      detail: "password: Use at least 8 characters", errors: [{ field: "password", message: "Use at least 8 characters" }] });
    if (path.startsWith("/api/")) {
      let body: Record<string, unknown> = {};
      if (req.method !== "GET") { let raw = ""; for await (const c of req) raw += c; body = raw ? JSON.parse(raw) : {}; posted.push({ path, body }); }
      const p = path.replace("/api/v1", "");
      if (p === "/site") return json(200, { deployment: "appliance", company: { name: "Northwind Demo", slug: "northwind" }, setup_needed: false });
      if (p === "/auth/session") return signedIn ? json(200, session) : res.writeHead(204).end();
      if (p === "/auth/me") return signedIn ? json(200, session) : json(401, { type: "about:blank", title: "Sign in required", status: 401, code: "unauthenticated" });
      if (p === "/auth/login") {
        if (body.extension === "1001" && body.tenant === "acme") { signedIn = true; return json(200, { ok: true }); }
        return json(401, { type: "about:blank", title: "Sign-in failed", status: 401, code: "invalid_credentials", detail: "The company, extension or password is not correct" });
      }
      if (p === `/tenants/${TID}/users` && req.method === "POST") {
        if (typeof body.password === "string" && body.password.length < 8) return tooShort();
        const ext = body.sip_subscriber_id === EXT_ID ? "2102" : null;
        return json(201, { id: "00000000-0000-4000-8000-000000000009", email: body.email, display_name: body.display_name, roles: body.roles, disabled: false, last_login_at: null,
          created_at: new Date().toISOString(), sip_subscriber_id: body.sip_subscriber_id ?? null, extension: ext, ...(body.password ? {} : { initial_password: "made-by-server" }) });
      }
      if (p === `/tenants/${TID}/users`) return json(200, { items: users, next_cursor: null });
      if (p === `/tenants/${TID}/users/${SAM}`) return json(200, users[1]);
      if (p === `/tenants/${TID}/extensions`) return json(200, { items: [{ id: EXT_ID, extension: "2102", domain: "northwind.demo", display_name: "Desk 2102", record_calls: false, created_at: "2026-12-01T09:00:00Z", user_id: null }], next_cursor: null });
      if (p === `/tenants/${TID}/users/${SAM}/reset_password`) {
        if (typeof body.password === "string") return body.password.length < 8 ? tooShort() : json(200, { custom: true });
        return json(200, { initial_password: "made-again" });
      }
      if (p === "/auth/password-rules") return json(200, { min_length: 5, rules: ["At least 5 characters"] });
      return json(200, { items: [] });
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
    // scrollable-region-focusable: pre-existing finding in the shared shell and Table scrollers (see privacy.e2e.ts).
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string; any?: Array<{ message: string }> }>).map((n) => `${n.html.slice(0, 140)} ${n.any?.[0]?.message ?? ""}`).join(" | ")}`);
  });
}
const lastPost = (suffix: string) => [...posted].reverse().find((x) => x.path.endsWith(suffix));
async function openSetPassword(page: Page) {
  await page.getByRole("button", { name: "Actions for Sam Agent" }).click();
  await page.getByRole("menuitem", { name: "Set password" }).click();
  await page.getByRole("dialog", { name: "Set password for Sam Agent" }).waitFor();
}
const dialog = (page: Page) => page.getByRole("dialog");

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  const errors: string[] = [];
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/users");
    await page.getByText("Sam Agent").first().waitFor();

    // Add user with a typed password.
    await page.getByRole("button", { name: "Add user" }).first().click();
    await page.getByLabel("Full name").fill("Rita New");
    await page.getByLabel("Work e-mail").fill("rita@northwind.demo");
    const pw = page.getByLabel("Password (optional)");
    const add = dialog(page).getByRole("button", { name: "Add user" });
    await pw.fill("abcd");
    check(await add.isDisabled(), "Add user: a password under 5 characters keeps Add user disabled");
    await pw.fill("abcde");
    check(!(await add.isDisabled()), "Add user: 5 characters is enough to save");
    await pw.fill("short57");
    await add.click();
    await dialog(page).getByText("Use at least 8 characters").waitFor();
    check(true, "Add user: the company rule's refusal shows on the password field");
    await pw.fill("Rita-pass-2026");
    await add.click();
    await page.getByText("Rita New added. They sign in with their e-mail and the password you typed.").waitFor();
    check(lastPost("/users")?.body.password === "Rita-pass-2026", "Add user: the typed password is sent", lastPost("/users")?.body);
    check(await dialog(page).count() === 0, "Add user: no generated password is shown when one was typed");

    // Add user, password left empty, with an extension: generated one shown once, extension sign-in offered.
    await page.getByRole("button", { name: "Add user" }).first().click();
    await page.getByLabel("Full name").fill("Omar Gen");
    await page.getByLabel("Work e-mail").fill("omar@northwind.demo");
    await dialog(page).getByLabel("Extension").click();
    await page.getByRole("option", { name: /2102/ }).click();
    await dialog(page).getByRole("button", { name: "Add user" }).click();
    await page.getByRole("dialog", { name: "Omar Gen can now sign in" }).waitFor();
    check(!("password" in (lastPost("/users")?.body ?? {})), "Add user: an empty password field sends no password", lastPost("/users")?.body);
    check(await page.getByLabel("Or sign in with extension").inputValue().catch(() => "") === "2102" || (await dialog(page).innerText()).includes("2102"), "Add user: the generated-password dialog also offers the extension");
    await dialog(page).getByRole("button", { name: "Done" }).click();

    // Set password, typed.
    await openSetPassword(page);
    check((await dialog(page).innerText()).includes("sam@northwind.demo") && (await dialog(page).innerText()).includes("2101"), "Set password: says they sign in with e-mail or extension");
    const setBtn = dialog(page).getByRole("button", { name: "Set password" });
    await page.getByLabel("Sign-in password").fill("abc");
    check(await setBtn.isDisabled(), "Set password: under 5 characters keeps the button disabled");
    await page.getByLabel("Sign-in password").fill("sam12");
    await setBtn.click();
    await dialog(page).getByText("Use at least 8 characters").waitFor();
    check(true, "Set password: the company rule's refusal shows on the field");
    await page.getByLabel("Sign-in password").fill("Sam-pass-2026");
    await setBtn.click();
    await page.getByText("Password set for Sam Agent. They sign in with sam@northwind.demo or extension 2101.").waitFor();
    check(lastPost("/reset_password")?.body.password === "Sam-pass-2026", "Set password: the typed password is posted", lastPost("/reset_password")?.body);

    // Set password, generated.
    await openSetPassword(page);
    await dialog(page).getByRole("radio", { name: "Generate a strong one" }).click();
    await dialog(page).getByRole("button", { name: "Set password" }).click();
    await page.getByRole("dialog", { name: "New password for Sam Agent" }).waitFor();
    check(!("password" in (lastPost("/reset_password")?.body ?? {})), "Set password: generate posts no password", lastPost("/reset_password")?.body);
    const shown = await dialog(page).innerText();
    check(shown.includes("Or sign in with extension") && shown.includes("Temporary password"), "Set password: the generated one is shown once with e-mail and extension", shown);
    await dialog(page).getByRole("button", { name: "Done" }).click();

    // The person's own page has the same Set password button.
    await page.goto(url + `/users/${SAM}`);
    await page.getByRole("button", { name: "Set password" }).click();
    await page.getByRole("dialog", { name: "Set password for Sam Agent" }).waitFor();
    await page.getByLabel("Sign-in password").fill("Sam-page-2026");
    await dialog(page).getByRole("button", { name: "Set password" }).click();
    await page.getByText("Password set for Sam Agent. They sign in with sam@northwind.demo or extension 2101.").waitFor();
    check(lastPost("/reset_password")?.body.password === "Sam-page-2026", "person's page: Set password posts the typed password", lastPost("/reset_password")?.body);

    // Sign-in by extension on an appliance with other companies on it.
    signedIn = false;
    await ctx.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto(url + "/login");
    await page.getByTestId("login-extension").click();
    await page.getByRole("textbox", { name: "Extension" }).fill("1001");
    await page.getByLabel("Password", { exact: true }).fill("abcde");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText("The company, extension or password is not correct").waitFor();
    check(!("tenant" in (lastPost("/auth/login")?.body ?? {})), "extension alone is looked up in the site company (no company code sent)", lastPost("/auth/login")?.body);
    await page.getByRole("button", { name: "Extension in another company?" }).click();
    await page.getByRole("textbox", { name: "Company" }).fill("acme");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    const sent = lastPost("/auth/login")?.body ?? {};
    check(sent.tenant === "acme" && sent.extension === "1001", "Extension in another company? sends the company code with the extension and signs in", sent);
    signedIn = false;
    await ctx.clearCookies();
    await page.goto(url + "/login");
    await page.getByRole("textbox", { name: "Company" }).waitFor();
    check(await page.getByRole("textbox", { name: "Company" }).inputValue() === "acme", "the other company is remembered for next time");
    await page.getByRole("button", { name: "Extension at Northwind Demo" }).click();
    check(await page.getByRole("textbox", { name: "Company" }).count() === 0, "\"Extension at Northwind Demo\" goes back to the site company");
    signedIn = true;
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/users");
      await page.getByText("Sam Agent").first().waitFor();
      for (const which of ["add", "set"] as const) {
        if (which === "add") {
          await page.getByRole("button", { name: "Add user" }).first().click();
          await page.getByLabel("Password (optional)").waitFor();
        } else await openSetPassword(page);
        await page.waitForTimeout(250);
        const v = await axe(page);
        check(v.length === 0, `axe ${theme} ${width}px ${which === "add" ? "Add user" : "Set password"}: no violations`, v);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(overflow <= 0, `${theme} ${width}px ${which === "add" ? "Add user" : "Set password"}: no sideways scroll`, overflow);
        if (process.env.SHOT && width === 1440) await page.screenshot({ path: process.env.SHOT.replace(".png", `-${which}-${theme}.png`) });
        await dialog(page).getByRole("button", { name: "Cancel" }).click();
        await dialog(page).waitFor({ state: "detached" });
      }
      // Sign-in page with the company field open.
      signedIn = false;
      await page.goto(url + "/login");
      await page.getByTestId("login-extension").click();
      await page.getByRole("button", { name: "Extension in another company?" }).click();
      await page.getByRole("textbox", { name: "Company" }).waitFor();
      await page.waitForTimeout(200);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px sign-in, extension in another company: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px sign-in: no sideways scroll`, overflow);
      if (process.env.SHOT && width === 1440) await page.screenshot({ path: process.env.SHOT.replace(".png", `-login-${theme}.png`) });
      signedIn = true;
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
