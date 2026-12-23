/**
 * Two-step sign-in and the access report (build plan P6-05, ADR 0035). Serves dist/web with a stubbed API
 * (server/src/routes/auth.ts, mfa.ts and access.ts: same routes and shapes) and checks:
 *   - sign-in: after the password the code step appears; a wrong code shows the tries left and the next try sends
 *     the new token; a right code signs in; the recovery-code switch; a locked sign-in goes back to the password;
 *   - required set-up while signing in: QR code and key, the first code, recovery codes shown once, then in;
 *   - Account: turning it on (password, QR, code, recovery codes) and the On state;
 *   - Sign-in and access page: the company rule switch, the reset confirmation, the access report table and CSV link;
 *   - single sign-on (P6-05 second part): the "Sign in with" button and its link, the reason shown when the
 *     provider's answer was refused, adding a provider (group rules, secret only sent when typed);
 *   - password and session rules (P6-05 third part): the rules card saves what changed, unlocks a locked person;
 *     Account shows the company's rules and signs out everywhere else; a locked account's message on sign-in;
 *   - axe (WCAG 2.1 A/AA) light and dark at 320/768/1440 px on the code step, the set-up step and the page.
 *
 *   npm run build && npx tsx e2e/two-step.e2e.ts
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
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/ZenConnect%3Aadmin%40northwind.demo?secret=${SECRET}&issuer=ZenConnect&algorithm=SHA1&digits=6&period=30`;
const CODES = ["k7pq2-mx4tz", "a2b3c-d4e5f", "g6h7j-k8m9n", "p2q3r-s4t5u", "v6w7x-y8z2a", "b3c4d-e5f6g", "h7j8k-m9n2p", "q3r4s-t5u6v", "w7x8y-z2a3b", "c4d5e-f6g7h"];

let signedIn = false;
let loginKind: "verify" | "setup" | "locked" | "account_locked" = "verify";
let policy = { min_length: 5, require_mix: false, block_common: false, history_count: 0, lockout_attempts: 0, lockout_minutes: 15, idle_minutes: null as number | null,
  max_session_hours: null as number | null, updated_at: null, default_idle_minutes: 720, app_token_days: 30, summary: ["At least 5 characters"],
  locked: [{ id: "00000000-0000-4000-8000-000000000003", email: "lena@northwind.demo", display_name: "Lena Brooks", locked_until: new Date(Date.now() + 600_000).toISOString() }] };
let mfa = { enrolled: false, required: false, setup_started: false, recovery_codes_left: 0 };
let required = false;
let supervisorsSee = "company";
let dirSync: Record<string, any> = {
  manage_roles: false, role_map: [], default_roles: ["agent"], updated_at: null, people: 12, people_disabled: 1,
  groups: [{ display_name: "ZC Supervisors", external_id: "5f2c0000-0000-4000-8000-000000000001", members: 3 }],
  last_change_at: null, scim_path: "/api/public/scim/v2", scope: "directory:write", keys_with_scope: 0,
};
const scopeView = () => ({
  supervisors_see: supervisorsSee, updated_at: null, queues_without_supervisor: ["Billing"],
  limited: ["the wallboard and live calls", "call details and listening in", "team call history", "call recordings"],
  refused: ["analytics and reports", "call intelligence and quality reviews", "coaching", "questions about the data", "the supervisor view of the messaging inbox"],
  supervisors: [
    { id: "s1", display_name: "Omar Haddad", email: "omar@northwind.demo", extension: "2050", queues: ["Sales", "Support"] },
    { id: "s2", display_name: "Priya Shah", email: "priya@northwind.demo", extension: null, queues: [] },
  ],
});
const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
const ssoProviders: Array<Record<string, unknown>> = [{ id: "5d0c1f9e-0000-4000-8000-000000000001", name: "Northwind Entra ID", issuer: "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0",
  client_id: "6b1f0c7e-1111-2222-3333-444444444444", scopes: "openid email profile", groups_claim: "groups", role_map: [{ group: "ZC Supervisors", roles: ["supervisor", "agent"] }],
  default_roles: [], create_users: true, email_domains: ["northwind.demo"], enabled: true, has_secret: true, people: 4 },
{ id: "5d0c1f9e-0000-4000-8000-000000000003", name: "Northwind AD FS", protocol: "saml", issuer: "http://adfs.northwind.demo/adfs/services/trust",
  client_id: "https://console.northwind.demo/api/v1/auth/sso/saml", saml_sso_url: "https://adfs.northwind.demo/adfs/ls/", saml_certificate: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
  scopes: "openid email profile", groups_claim: "http://schemas.xmlsoap.org/claims/Group", role_map: [], default_roles: ["agent"], create_users: false, email_domains: [], enabled: true,
  has_secret: false, people: 0, metadata_url: "https://console.northwind.demo/api/v1/auth/sso/5d0c1f9e-0000-4000-8000-000000000003/metadata" }];

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const json = (status: number, b: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b));
    const problem = (status: number, code: string, title: string, detail: string, extra: object = {}) => json(status, { type: `https://zenconnect.dev/errors/${code}`, title, status, code, detail, ...extra });
    if (path.startsWith("/api/")) {
      let body: Record<string, unknown> = {};
      if (req.method !== "GET") { let raw = ""; for await (const c of req) raw += c; body = raw ? JSON.parse(raw) : {}; posted.push({ path, body }); }
      const p = path.replace("/api/v1", "");
      if (p === "/site") return json(200, { deployment: "appliance", company: { name: "Northwind Demo", slug: "northwind" }, setup_needed: false });
      if (p === "/auth/session") return signedIn ? json(200, session) : res.writeHead(204).end();
      if (p === "/auth/me") return signedIn ? json(200, session) : problem(401, "unauthenticated", "Sign in required", "");
      if (p === "/auth/login") {
        if (loginKind === "account_locked") return problem(423, "account_locked", "Account locked", "Too many wrong passwords. Try again in 10 minutes, or ask an administrator to unlock it.");
        if (loginKind === "locked") return json(200, { ok: false, mfa: "verify", mfa_token: "L".repeat(43), expires_in: 300 });
        return json(200, { ok: false, mfa: loginKind, mfa_token: "a".repeat(43), expires_in: 300 });
      }
      if (p === "/auth/login/mfa") {
        if (body.mfa_token === "L".repeat(43)) return problem(401, "mfa_locked", "Too many wrong codes", "Sign in again with your password.");
        if (body.code === "000000") return problem(401, "invalid_code", "The code was not accepted", "Check the code.", { mfa_token: "b".repeat(43), attempts_left: 4 });
        if (body.mfa_token !== "b".repeat(43)) return problem(401, "mfa_expired", "Sign in again", "The sign-in took too long.");
        signedIn = true;
        return json(200, body.recovery_code ? { ok: true, recovery_codes_left: 9 } : { ok: true });
      }
      if (p === "/auth/login/mfa/setup") return json(200, { secret: SECRET, otpauth_uri: URI });
      if (p === "/auth/login/mfa/setup/confirm") { signedIn = true; return json(200, { ok: true, recovery_codes: CODES }); }
      if (p === "/auth/mfa") return json(200, mfa);
      // Account also shows the person's own phones (routes/mobile.ts).
      if (p === `/tenants/${TID}/users/${session.user.id}/mobile-setup`) return json(200, { waiting: null, ca_fingerprint: null });
      if (p === `/tenants/${TID}/users/${session.user.id}/mobile-devices`) return json(200, { devices: [] });
      if (p === "/auth/mfa/setup") return body.password === "right-password" ? json(200, { secret: SECRET, otpauth_uri: URI }) : problem(422, "validation_failed", "Some fields need attention", "Password is not correct", { errors: [{ field: "password", message: "Not correct" }] });
      if (p === "/auth/mfa/confirm") { mfa = { enrolled: true, required: false, setup_started: false, recovery_codes_left: 10 }; return json(200, { recovery_codes: CODES }); }
      if (p === `/tenants/${TID}/security`) {
        if (req.method === "PUT") required = body.mfa_required_for_admins === true;
        return json(200, { mfa_required_for_admins: required, updated_at: null, platform_admins_required: false, secrets_encrypted: true,
          admins: [{ id: session.user.id, email: session.user.email, display_name: "Nadia Admin", disabled: false, mfa_enabled: true },
            { id: "00000000-0000-4000-8000-000000000002", email: "omar@northwind.demo", display_name: "Omar Haddad", disabled: false, mfa_enabled: true },
            { id: "00000000-0000-4000-8000-000000000003", email: "lena@northwind.demo", display_name: "Lena Brooks", disabled: false, mfa_enabled: false }] });
      }
      if (p.endsWith("/mfa/reset")) return res.writeHead(204).end();
      if (p === `/tenants/${TID}/sign-in-policy`) {
        if (req.method === "PUT") policy = { ...policy, ...body, summary: [`At least ${body.min_length ?? policy.min_length} characters`, "Three of: lower-case letters, capitals, digits and symbols"] };
        return json(200, policy);
      }
      if (p === `/tenants/${TID}/access-policy`) {
        if (req.method === "PUT") supervisorsSee = body.supervisors_see;
        return json(200, scopeView());
      }
      if (p === `/tenants/${TID}/directory-sync`) {
        if (req.method === "PUT") dirSync = { ...dirSync, ...body };
        return json(200, dirSync);
      }
      if (p.endsWith("/unlock")) { policy = { ...policy, locked: [] }; return res.writeHead(204).end(); }
      if (p === "/auth/password-rules") return json(200, { min_length: 12, rules: ["At least 12 characters", "Not one of your last 3 passwords"] });
      if (p === "/auth/sessions/revoke") return res.writeHead(204).end();
      if (p === "/auth/sso/providers") return json(200, { items: [{ id: "5d0c1f9e-0000-4000-8000-000000000001", name: "Northwind Entra ID" }] });
      if (p === `/tenants/${TID}/sso/providers` && req.method === "POST") { ssoProviders.push({ ...body, id: "p2", has_secret: !!body.client_secret, people: 0, scopes: "openid email profile" }); return json(201, ssoProviders.at(-1)); }
      if (p === `/tenants/${TID}/sso/providers`) return json(200, { items: ssoProviders, callback_url: "https://console.northwind.demo/api/v1/auth/sso/callback", acs_url: "https://console.northwind.demo/api/v1/auth/sso/saml/acs" });
      if (p === `/tenants/${TID}/access-report`) {
        const caps = [
          { key: "people_and_security", label: "Add people, give roles, set sign-in rules", roles: ["tenant_admin"] },
          { key: "audit_log", label: "Read the audit log", roles: ["tenant_admin"] },
          { key: "analytics", label: "Call analytics and team call history", roles: ["tenant_admin", "supervisor"] },
          { key: "phone", label: "Calls, voicemail, team chat and meetings", roles: ["tenant_admin", "supervisor", "agent", "developer"] },
        ];
        return json(200, { generated_at: new Date().toISOString(), capabilities: caps, mfa_required_for_admins: required, notes: ["System administrators of the appliance can act in this company with every role; they are not listed here."],
          api_keys: [{ name: "CRM sync", scopes: ["calls:read"], created_by: session.user.email, last_used_at: null, revoked_at: null, expires_at: null }],
          people: [
            { id: session.user.id, email: session.user.email, display_name: "Nadia Admin", roles: ["tenant_admin"], disabled: false, last_login_at: new Date().toISOString(), extension: "2001",
              mfa_enabled: true, recording_playback: true, recording_delete: true, member_of: [], supervisor_of: ["Sales"], can: caps.map((c) => c.key) },
            { id: "x2", email: "sam@northwind.demo", display_name: "Sam Agent", roles: ["agent"], disabled: false, last_login_at: null, extension: "2101",
              mfa_enabled: false, recording_playback: false, recording_delete: false, member_of: ["Sales", "Support"], supervisor_of: [], can: ["phone"] },
          ] });
      }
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
const norm = (s: string) => s.replace(/\s+/g, " ");
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    // scrollable-region-focusable: pre-existing finding in the shared shell and Table scrollers (see privacy.e2e.ts).
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, rules: { "scrollable-region-focusable": { enabled: false } } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string; any?: Array<{ message: string }> }>).map((n) => `${n.html.slice(0, 140)} ${n.any?.[0]?.message ?? ""}`).join(" | ")}`);
  });
}
async function passwordStep(page: Page) {
  await page.getByLabel("Work email").fill("admin@northwind.demo");
  await page.getByLabel("Password", { exact: true }).fill("right-password");
  await page.getByRole("button", { name: "Sign in" }).click();
}

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  const errors: string[] = [];
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));

    // Code step.
    await page.goto(url + "/login");
    await passwordStep(page);
    await page.getByRole("heading", { name: "Two-step sign-in" }).waitFor();
    check(!signedIn && page.url().includes("/login"), "after the password the code step appears and nobody is signed in yet");
    const verify = page.getByRole("button", { name: "Verify" });
    check(await verify.isDisabled(), "Verify waits for six digits");
    await page.getByLabel("Code").fill("000000");
    await verify.click();
    await page.getByRole("alert").getByText("That code was not accepted. 4 tries left.").waitFor();
    check(true, "a wrong code shows the tries left");
    await page.getByRole("button", { name: "Phone not at hand? Use a recovery code" }).click();
    await page.getByLabel("Recovery code").waitFor();
    check(true, "the recovery-code switch shows the recovery code box");
    await page.getByRole("button", { name: "Use a code from the app instead" }).click();
    await page.getByLabel("Code").fill("123 456");
    await page.getByRole("button", { name: "Verify" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    const last = posted.filter((x) => x.path.endsWith("/auth/login/mfa")).at(-1)?.body ?? {};
    check(last.mfa_token === "b".repeat(43) && last.code === "123 456", "the next try sends the new token and the code", last);
    check(signedIn, "a right code signs in");

    // Locked: back to the password with the reason.
    signedIn = false;
    loginKind = "locked";
    await ctx.clearCookies();
    await page.goto(url + "/login");
    await passwordStep(page);
    await page.getByLabel("Code").fill("111111");
    await page.getByRole("button", { name: "Verify" }).click();
    await page.getByRole("heading", { name: "Welcome back" }).waitFor();
    check(norm(await page.locator(".studio-company").innerText()).includes("Northwind Demo") && await page.getByLabel("Password", { exact: true }).isVisible(), "the password step names the company again");
    check((await page.getByRole("alert").innerText()).includes("Sign in again with your password."), "a locked sign-in goes back to the password and says why");

    // Required set-up while signing in.
    loginKind = "setup";
    await passwordStep(page);
    await page.getByRole("heading", { name: "Set up two-step sign-in" }).waitFor();
    await page.getByRole("button", { name: "Start" }).click();
    await page.getByRole("img", { name: "QR code for your authenticator app" }).waitFor();
    const key = norm(await page.getByTestId("mfa-setup-key").innerText());
    check(key.includes("JBSW Y3DP EHPK 3PXP"), "the set-up key is shown in groups of four", key);
    check(await page.getByRole("link", { name: "Open in an authenticator app on this device" }).getAttribute("href") === URI, "the otpauth link is offered");
    await page.getByLabel("Code from the app").fill("654321");
    await page.getByRole("button", { name: "Turn on and sign in" }).click();
    await page.getByTestId("mfa-recovery-codes").waitFor();
    const rc = norm(await page.getByTestId("mfa-recovery-codes").innerText());
    check(CODES.every((c) => rc.includes(c)) && rc.includes("shown only now"), "the ten recovery codes are shown once, with the warning", rc);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    check(signedIn, "set-up while signing in ends signed in");

    // Account card.
    await page.goto(url + "/account");
    const card = page.getByTestId("mfa-card");
    await card.getByRole("button", { name: "Turn on two-step sign-in" }).click();
    await card.getByLabel("Your password").fill("wrong");
    await card.getByRole("button", { name: "Continue" }).click();
    await card.getByRole("alert").waitFor();
    check(true, "a wrong password is reported");
    await card.getByLabel("Your password").fill("right-password");
    await card.getByRole("button", { name: "Continue" }).click();
    await card.getByRole("img", { name: "QR code for your authenticator app" }).waitFor();
    await card.getByLabel("Code from the app").fill("222333");
    await card.getByRole("button", { name: "Turn on" }).click();
    await card.getByTestId("mfa-recovery-codes").waitFor();
    await card.getByRole("button", { name: "Done" }).click();
    await card.getByText("10 of 10 recovery codes left.").waitFor();
    check(true, "Account turns it on and then shows the recovery codes left");

    // Sign-in and access page, from the audit log.
    await page.goto(url + "/audit");
    await page.getByRole("button", { name: "Sign-in and access" }).click();
    await page.getByRole("heading", { name: "Sign-in and access" }).waitFor();
    await page.getByTestId("security-mfa").getByRole("switch").click();
    await page.getByText("1 administrator has not set it up yet").waitFor();
    check(posted.some((x) => x.path.endsWith("/security") && x.body.mfa_required_for_admins === true), "the rule switch saves the company rule");
    await page.getByRole("row", { name: /Omar Haddad/ }).getByRole("button", { name: "Reset" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Reset two-step sign-in for Omar Haddad?").waitFor();
    let v = await axe(page);
    check(v.length === 0, "axe with the reset confirmation open: no violations", v);
    await dialog.getByRole("button", { name: "Reset" }).click();
    await dialog.waitFor({ state: "hidden" });
    check(posted.some((x) => x.path.endsWith("/users/00000000-0000-4000-8000-000000000002/mfa/reset")), "Reset posts for that person");
    const rep = norm(await page.getByTestId("access-report").innerText());
    check(rep.includes("Sam Agent") && rep.includes("Answers: Sales, Support") && rep.includes("Supervises: Sales") && rep.includes("CRM sync: calls:read"), "the access report lists people, queues and API keys", rep);
    const sam = page.getByRole("row", { name: /Sam Agent/ });
    check(await sam.getByLabel("yes").count() === 1 && await sam.getByLabel("no").count() === 4, "an agent's row shows only the capability their role gives", await sam.innerText());
    // Single sign-on providers on the same page.
    const sso = page.getByTestId("sso-card");
    const st = norm(await sso.innerText());
    check(st.includes("Northwind Entra ID") && st.includes("1 group rule") && st.includes("adds new people from northwind.demo") && st.includes("4 signed in so far")
      && st.includes("https://console.northwind.demo/api/v1/auth/sso/callback"), "the sign-on card lists the provider and the redirect address", st);
    await sso.getByRole("button", { name: "Add provider" }).click();
    const dlg = page.getByTestId("sso-dialog");
    await dlg.getByLabel("Name on the sign-in page").fill("Okta");
    await dlg.getByLabel("Issuer address").fill("https://acme.okta.com");
    await dlg.getByLabel("Client ID").fill("0oa1");
    await dlg.getByLabel("Group 1", { exact: true }).fill("Floor leads");
    await dlg.getByRole("checkbox", { name: "Supervisor" }).first().check();
    await page.waitForTimeout(150);
    v = await axe(page);
    check(v.length === 0, "axe with the provider dialog open: no violations", v);
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByTestId("sso-dialog").waitFor({ state: "hidden" });
    const sent = posted.filter((x) => x.path.endsWith("/sso/providers")).at(-1)?.body ?? {};
    check(sent.issuer === "https://acme.okta.com" && JSON.stringify(sent.role_map) === JSON.stringify([{ group: "Floor leads", roles: ["agent", "supervisor"] }])
      && !("client_secret" in sent) && sent.create_users === false, "a new provider posts its group rule and no secret when none was typed", sent);
    // A SAML 2.0 provider (ADR 0035 s14).
    const st2 = norm(await sso.innerText());
    check(st2.includes("Northwind AD FS") && st2.includes("SAML") && st2.includes("https://console.northwind.demo/api/v1/auth/sso/saml/acs")
      && await sso.getByRole("link", { name: "ZenConnect's SAML metadata for this provider" }).count() === 1, "the card shows the SAML provider, its metadata link and the reply address", st2);
    await sso.getByRole("button", { name: "Add provider" }).click();
    const dlg2 = page.getByTestId("sso-dialog");
    await dlg2.getByLabel("Name on the sign-in page").fill("Entra ID (SAML)");
    await dlg2.getByRole("radio", { name: "SAML 2.0" }).check();
    check(await dlg2.getByLabel("Client secret").count() === 0 && await dlg2.getByLabel("ZenConnect identifier (entity ID)").inputValue() === "https://console.northwind.demo/api/v1/auth/sso/saml",
      "SAML asks for no secret and suggests ZenConnect's identifier");
    check(await page.getByRole("button", { name: "Save", exact: true }).isDisabled(), "Save waits for the address and certificate");
    await dlg2.getByLabel("Provider identifier (entity ID)").fill("https://sts.windows.net/00000000-0000-0000-0000-000000000000/");
    await dlg2.getByLabel("Provider sign-in address").fill("https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/saml2");
    await dlg2.getByLabel("Provider signing certificate").fill("-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----");
    await page.waitForTimeout(150);
    v = await axe(page);
    check(v.length === 0, "axe with the SAML provider dialog open: no violations", v);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByTestId("sso-dialog").waitFor({ state: "hidden" });
    const sent2 = posted.filter((x) => x.path.endsWith("/sso/providers")).at(-1)?.body ?? {};
    check(sent2.protocol === "saml" && sent2.issuer === "https://sts.windows.net/00000000-0000-0000-0000-000000000000/" && sent2.client_id === "https://console.northwind.demo/api/v1/auth/sso/saml"
      && String(sent2.saml_certificate).startsWith("-----BEGIN CERTIFICATE-----") && sent2.groups_claim === "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups" && !("client_secret" in sent2),
      "a SAML provider posts its identifier, sign-in address, certificate and Entra's groups attribute", sent2);

    // Password and session rules on the same page.
    const rules = page.getByTestId("sign-in-rules");
    check(norm(await rules.innerText()).includes("Lena Brooks"), "the rules card lists who is locked right now");
    check(await rules.getByRole("button", { name: "Save rules" }).isDisabled(), "Save waits for a change");
    await rules.getByLabel("Shortest password").fill("12");
    await rules.getByRole("switch", { name: /Mix of characters/ }).click();
    await rules.getByLabel("Lock the account after").fill("5");
    await rules.getByLabel("Sign out after idle").fill("30");
    await rules.getByRole("button", { name: "Save rules" }).click();
    await page.getByText("Sign-in rules saved").waitFor();
    const put = posted.filter((x) => x.path.endsWith("/sign-in-policy")).at(-1)?.body ?? {};
    check(put.min_length === 12 && put.require_mix === true && put.block_common === false && put.lockout_attempts === 5 && put.idle_minutes === 30 && put.max_session_hours === null,
      "Save sends the rules as numbers, an empty field as no limit", put);
    await rules.getByRole("button", { name: "Unlock" }).click();
    await rules.getByText("Nobody.").waitFor();
    check(posted.some((x) => x.path.endsWith("/users/00000000-0000-4000-8000-000000000003/unlock")), "Unlock posts for that person");

    // Who supervisors see.
    const scope = page.getByTestId("supervisor-scope");
    check(norm(await scope.innerText()).includes("Omar Haddad") && norm(await scope.innerText()).includes("Sales, Support"), "the scope card lists supervisors with their queues");
    check(await scope.getByRole("button", { name: "Save" }).isDisabled(), "scope Save waits for a change");
    await scope.getByLabel(/Only the queues they supervise/).check();
    check(norm(await scope.innerText()).includes("Priya Shah supervises no queue yet"), "the card warns about a supervisor with no queue");
    await scope.getByRole("button", { name: "Save" }).click();
    await page.getByText("Supervisors see the change").waitFor();
    check(posted.filter((x) => x.path.endsWith("/access-policy")).at(-1)?.body?.supervisors_see === "own_queues", "Save sends own_queues");
    v = await axe(page);
    check(v.length === 0, "axe with the scope card limited: no violations", v);

    // Directory sync.
    const dir = page.getByTestId("directory-sync");
    const dt = norm(await dir.innerText());
    check(dt.includes("/api/public/scim/v2") && dt.includes("No API key can sync yet") && dt.includes("manages 12 people (1 disabled)") && dt.includes("ZC Supervisors"),
      "the directory card shows the address, that no key can sync, what it manages and its groups", dt);
    await dir.getByLabel(/Groups set roles/).check();
    await dir.getByLabel("Directory group 1", { exact: true }).fill("ZC Supervisors");
    await dir.getByRole("checkbox", { name: "Supervisor" }).first().check();
    await dir.getByRole("button", { name: "Save" }).click();
    await page.getByText("now have the roles of their groups").waitFor();
    const dput = posted.filter((x) => x.path.endsWith("/directory-sync")).at(-1)?.body;
    check(dput?.manage_roles === true && dput.role_map?.[0]?.group === "ZC Supervisors" && dput.role_map[0].roles.includes("supervisor") && dput.default_roles?.[0] === "agent",
      "Save sends the group rules", dput);
    v = await axe(page);
    check(v.length === 0, "axe with the directory card open: no violations", v);

    // Account: the company's rules as the hint, and sign out everywhere else.
    await page.goto(url + "/account");
    await page.getByText("At least 12 characters. Not one of your last 3 passwords").waitFor();
    check(true, "Account shows the company's password rules under New password");
    await page.getByRole("button", { name: "Sign out everywhere else" }).click();
    await page.getByText("Signed out on every other browser and app").waitFor();
    check(posted.some((x) => x.path.endsWith("/auth/sessions/revoke")), "Sign out everywhere else posts");
    v = await axe(page);
    check(v.length === 0, "axe on Account: no violations", v);
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }

  // A locked account says so on the sign-in page.
  {
    signedIn = false;
    loginKind = "account_locked";
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/login");
    await passwordStep(page);
    const alert = norm(await page.getByRole("alert").innerText());
    check(alert.includes("Too many wrong passwords. Try again in 10 minutes"), "a locked account's sign-in says when to try again", alert);
    loginKind = "verify";
    await ctx.close();
  }

  // Sign-in page with single sign-on.
  {
    signedIn = false;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/login?next=%2Fwallboard");
    const btn = page.getByRole("link", { name: "Sign in with Northwind Entra ID" });
    await btn.waitFor();
    check(await btn.getAttribute("href") === "/api/v1/auth/sso/5d0c1f9e-0000-4000-8000-000000000001/start?next=%2Fwallboard", "the sign-in page offers the provider, keeping where to go next", await btn.getAttribute("href"));
    await page.goto(url + "/login?sso_error=refused_no_role");
    const alert = norm(await page.getByRole("alert").innerText());
    check(alert.includes("none of your groups gives a role here"), "a refused sign-on says why", alert);
    await ctx.close();
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      for (const kind of ["verify", "setup"] as const) {
        signedIn = false;
        loginKind = kind;
        await page.goto(url + "/login");
        await passwordStep(page);
        if (kind === "setup") { await page.getByRole("button", { name: "Start" }).click(); await page.getByTestId("mfa-setup-key").waitFor(); }
        else await page.getByRole("heading", { name: "Two-step sign-in" }).waitFor();
        await page.waitForTimeout(200);
        const v = await axe(page);
        check(v.length === 0, `axe ${theme} ${width}px ${kind} step: no violations`, v);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        const wide = overflow > 0 ? await page.evaluate(() => {
          const box = document.querySelector("main > div") as HTMLElement;
          box.style.width = "min-content";
          return [...box.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().width > 300).reverse().slice(0, 6).map((e) => `${e.tagName}.${String(e.className).slice(0, 50)} ${e.scrollWidth}/${e.clientWidth} ${(e as HTMLElement).innerText?.slice(0, 40)}`);
        }) : [];
        check(overflow <= 0, `${theme} ${width}px ${kind} step: no sideways scroll`, { overflow, wide });
        if (process.env.SHOT && theme === "light" && width === 1440 && kind === "setup") await page.screenshot({ path: process.env.SHOT.replace(".png", "-setup.png") });
      }
      signedIn = true;
      await page.goto(url + "/audit/security");
      await page.getByTestId("access-report").getByText("Sam Agent").waitFor();
      await page.waitForTimeout(200);
      const v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px Sign-in and access: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px Sign-in and access: no sideways scroll`, overflow);
      if (process.env.SHOT && theme === "light" && width === 1440) await page.screenshot({ path: process.env.SHOT, fullPage: true });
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
