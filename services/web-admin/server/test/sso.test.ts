import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
// @ts-expect-error plain JS test tool
import { startMockIdp } from "../../scripts/mock-idp.mjs";
import { emailOf, groupsOf, rolesFor } from "../src/auth/oidc.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("OIDC claims", () => {
  it("finds the e-mail, the groups and the roles", () => {
    expect(emailOf({ preferred_username: "Pat@Acme.Test" })).toBe("pat@acme.test");
    expect(emailOf({ email: "not an email", upn: "x@y.z" })).toBe("x@y.z");
    expect(emailOf({ sub: "1" })).toBeNull();
    expect(groupsOf({ groups: ["a", 3, "b"] }, "groups")).toEqual(["a", "b"]);
    expect(groupsOf({ realm_access: { roles: ["r1"] } }, "realm_access.roles")).toEqual(["r1"]);
    expect(groupsOf({}, "groups")).toEqual([]);
    const map = [{ group: "Admins", roles: ["tenant_admin" as const] }, { group: "floor", roles: ["supervisor" as const, "agent" as const] }];
    expect(rolesFor(["admins", "floor"], map, [])).toEqual(["tenant_admin", "supervisor", "agent"]);
    expect(rolesFor(["other"], map, ["agent"])).toEqual(["agent"]);
    expect(rolesFor(["other"], map, [])).toEqual([]);
  });
});

/**
 * Single sign-on (P6-05 second part, migration 112) against a mock OpenID Connect provider: an administrator adds
 * the provider (the secret is write-only); the sign-in page lists it; a person signs in through it and gets the
 * roles of their groups; a first sign-in creates the person only for listed domains; refusals (no role, disabled,
 * other company, no account) send the browser back with a reason; a token with the wrong audience, issuer, nonce,
 * signature or expiry is refused; the answer must come back to the browser that started (state cookie).
 */
suite("Single sign-on (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let idp: { url: string; issuer: string; close: () => Promise<void> };
  let acme = "";
  let globex = "";
  let pid = "";
  const PW = "Sso-Passw0rd!";
  const SECRET = "mock-client-secret-value";
  const users: Record<string, { sub: string; email: string; name: string; groups: string[]; tamper?: string }> = {
    lead: { sub: "s-lead", email: "lead@acme.test", name: "Lena Lead", groups: ["ZC Supervisors"] },
    boss: { sub: "s-boss", email: "boss@acme.test", name: "Bo Boss", groups: ["ZC Admins", "ZC Supervisors"] },
    nogroup: { sub: "s-ng", email: "ng@acme.test", name: "No Group", groups: ["Sales"] },
    outsider: { sub: "s-out", email: "out@elsewhere.test", name: "Out Sider", groups: ["ZC Supervisors"] },
    existing: { sub: "s-ex", email: "existing@acme.test", name: "Existing", groups: ["ZC Agents"] },
    gx: { sub: "s-gx", email: "gx@globex.test", name: "Globex person", groups: ["ZC Agents"] },
    aud: { sub: "s-aud", email: "aud@acme.test", name: "A", groups: ["ZC Agents"], tamper: "aud" },
    iss: { sub: "s-iss", email: "iss@acme.test", name: "I", groups: ["ZC Agents"], tamper: "iss" },
    nonce: { sub: "s-nonce", email: "nonce@acme.test", name: "N", groups: ["ZC Agents"], tamper: "nonce" },
    sig: { sub: "s-sig", email: "sig@acme.test", name: "S", groups: ["ZC Agents"], tamper: "sig" },
    exp: { sub: "s-exp", email: "exp@acme.test", name: "E", groups: ["ZC Agents"], tamper: "exp" },
  };

  /** A browser signing in through the provider as `login`; returns the last response and the session cookie. */
  async function sso(login: string, opts: { dropCookie?: boolean; provider?: string } = {}) {
    const start = await h.app.inject({ method: "GET", url: `/api/v1/auth/sso/${opts.provider ?? pid}/start?next=/phone&login_hint=${login}`, headers: { host: "console.test" } });
    if (start.statusCode !== 302 || !String(start.headers.location).startsWith(idp.url)) return { start, done: start, cookie: "" };
    const sc = [start.headers["set-cookie"]].flat().find((c) => String(c).startsWith("zc_sso="))!;
    const at = await fetch(String(start.headers.location), { redirect: "manual" });
    const cb = new URL(at.headers.get("location")!);
    const done = await h.app.inject({ method: "GET", url: cb.pathname + cb.search, headers: { host: "console.test", ...(opts.dropCookie ? {} : { cookie: String(sc).split(";")[0] }) } });
    const sess = [done.headers["set-cookie"]].flat().find((c) => String(c ?? "").startsWith("zc_session="));
    return { start, done, cookie: sess ? String(sess).split(";")[0]! : "" };
  }
  const me = async (cookie: string) => (await h.app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie } })).json();
  const errorOf = (r: { statusCode: number; headers: Record<string, unknown> }) => (r.statusCode === 302 ? new URL(String(r.headers.location), "http://x").searchParams.get("sso_error") : `status ${r.statusCode}`);

  beforeAll(async () => {
    idp = await startMockIdp({ clientId: "zenconnect", clientSecret: SECRET, users });
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, roles] of [[acme, "admin@acme.test", ["tenant_admin"]], [acme, "existing@acme.test", ["supervisor"]], [acme, "agent@acme.test", ["agent"]], [globex, "gx@globex.test", ["agent"]]] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
    await idp?.close();
  });

  it("is set up by an administrator; the secret is write-only", async () => {
    const admin = client(h.app);
    await admin.login("admin@acme.test", PW);
    const agent = client(h.app);
    await agent.login("agent@acme.test", PW);
    const body = {
      name: "Acme Entra ID", issuer: idp.issuer, client_id: "zenconnect", client_secret: SECRET,
      role_map: [{ group: "ZC Admins", roles: ["tenant_admin"] }, { group: "zc supervisors", roles: ["supervisor", "agent"] }, { group: "ZC Agents", roles: ["agent"] }],
      create_users: true, email_domains: ["acme.test"],
    };
    expect((await agent.post(`/tenants/${acme}/sso/providers`, body)).status).toBe(403);
    expect((await admin.post(`/tenants/${acme}/sso/providers`, { ...body, issuer: "ftp://x" })).status).toBe(422);
    const c = await admin.post(`/tenants/${acme}/sso/providers`, body);
    expect(c.status).toBe(201);
    pid = c.body.id;
    expect(c.body.has_secret).toBe(true);
    expect(JSON.stringify(c.body)).not.toContain(SECRET);
    const list = await admin.get(`/tenants/${acme}/sso/providers`);
    expect(list.body.items[0]).toMatchObject({ name: "Acme Entra ID", has_secret: true, people: 0 });
    expect(list.body.callback_url).toMatch(/\/api\/v1\/auth\/sso\/callback$/);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);
    await expect(h.db.tenant(acme, (q) => q.query("SELECT client_secret FROM auth_sso_providers"))).rejects.toThrow(/permission denied/);
    const t = await admin.post(`/tenants/${acme}/sso/providers/${pid}/test`);
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ ok: true, keys: 1, encrypted: false });
    // The sign-in page (multi-company install: by company).
    const pub = await h.app.inject({ method: "GET", url: "/api/v1/auth/sso/providers?company=acme" });
    expect(pub.json()).toEqual({ items: [{ id: pid, name: "Acme Entra ID" }] });
    expect((await h.app.inject({ method: "GET", url: "/api/v1/auth/sso/providers?company=globex" })).json()).toEqual({ items: [] });
  });

  it("signs a person in with their groups' roles, creating them for a listed domain", async () => {
    const r = await sso("lead");
    expect(r.done.statusCode).toBe(200);
    expect(r.done.body).toContain("url=/phone");
    const m = await me(r.cookie);
    expect(m.user).toMatchObject({ email: "lead@acme.test", display_name: "Lena Lead", roles: ["supervisor", "agent"], tenant_id: acme });
    // An existing person is found by e-mail and their roles follow the groups.
    const e = await sso("existing");
    expect((await me(e.cookie)).user).toMatchObject({ email: "existing@acme.test", roles: ["agent"] });
    // Two groups: the union.
    expect((await me((await sso("boss")).cookie)).user.roles).toEqual(["tenant_admin", "supervisor", "agent"]);
    // Again: found by the provider's subject, no new person.
    const again = await sso("lead");
    expect((await me(again.cookie)).user.email).toBe("lead@acme.test");
    const n = (await dbi.admin.query("SELECT count(*)::int AS n FROM web_users WHERE email = 'lead@acme.test'")).rows[0].n;
    expect(n).toBe(1);
    const audits = (await dbi.admin.query("SELECT action, count(*)::int AS n FROM audit_log WHERE action LIKE 'auth.sso%' GROUP BY 1 ORDER BY 1")).rows;
    expect(audits).toEqual([{ action: "auth.sso_login", n: 2 }, { action: "auth.sso_roles_changed", n: 1 }, { action: "auth.sso_user_created", n: 2 }]);
    // People created this way cannot sign in with a password.
    const pw = await h.app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { "x-requested-with": "zenconnect" }, payload: { email: "lead@acme.test", password: "" } });
    expect(pw.statusCode).not.toBe(200);
  });

  it("sends the browser back with a reason when it refuses", async () => {
    expect(errorOf((await sso("nogroup")).done)).toBe("refused_no_role");
    expect(errorOf((await sso("outsider")).done)).toBe("refused_domain");
    expect(errorOf((await sso("gx")).done)).toBe("refused_other_company");
    expect(errorOf((await sso("nobody")).done)).toBe("denied");
    await dbi.admin.query("UPDATE web_users SET disabled = true WHERE email = 'existing@acme.test'");
    expect(errorOf((await sso("existing")).done)).toBe("refused_disabled");
    for (const t of ["aud", "iss", "nonce", "sig", "exp"]) expect(errorOf((await sso(t)).done), t).toBe("failed");
    // The answer must reach the browser that started (state bound to its cookie).
    expect(errorOf((await sso("lead", { dropCookie: true })).done)).toBe("expired");
    const n = (await dbi.admin.query("SELECT count(*)::int AS n FROM web_users WHERE email IN ('ng@acme.test', 'out@elsewhere.test', 'aud@acme.test', 'sig@acme.test')")).rows[0].n;
    expect(n).toBe(0);
    const refused = (await dbi.admin.query("SELECT detail->>'outcome' AS o FROM audit_log WHERE action = 'auth.sso_refused' ORDER BY id")).rows.map((r) => r.o);
    expect(refused).toEqual(expect.arrayContaining(["refused_no_role", "refused_domain", "refused_other_company", "refused_disabled", "token_rejected"]));
  });

  it("does not create people when the provider may not, and stops when disabled", async () => {
    const admin = client(h.app);
    await admin.login("admin@acme.test", PW);
    const base = { name: "Acme Entra ID", issuer: idp.issuer, client_id: "zenconnect", create_users: false };
    const u = await admin.put(`/tenants/${acme}/sso/providers/${pid}`, base);
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(u.body.has_secret).toBe(true); // absent secret keeps it
    users.fresh = { sub: "s-fresh", email: "fresh@acme.test", name: "Fresh", groups: ["ZC Agents"] };
    expect(errorOf((await sso("fresh")).done)).toBe("refused_no_account");
    expect((await sso("lead")).done.statusCode).toBe(200);
    expect((await admin.put(`/tenants/${acme}/sso/providers/${pid}`, { ...base, enabled: false })).status).toBe(200);
    expect(errorOf((await sso("lead")).done)).toBe("failed");
    expect((await h.app.inject({ method: "GET", url: "/api/v1/auth/sso/providers?company=acme" })).json()).toEqual({ items: [] });
    // Removing the secret: the provider refuses the exchange.
    expect((await admin.put(`/tenants/${acme}/sso/providers/${pid}`, { ...base, enabled: true, client_secret: "" })).body.has_secret).toBe(false);
    expect(errorOf((await sso("lead")).done)).toBe("failed");
    expect((await admin.del(`/tenants/${acme}/sso/providers/${pid}`)).status).toBe(204);
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM auth_sso_identities")).rows[0].n).toBe(0);
    const acts = (await dbi.admin.query("SELECT action FROM audit_log WHERE action LIKE 'security.sso%' ORDER BY id")).rows.map((r) => r.action);
    expect(acts).toEqual(["security.sso_provider_created", "security.sso_provider_changed", "security.sso_provider_changed", "security.sso_provider_changed", "security.sso_provider_deleted"]);
  });
});
