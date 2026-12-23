import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { DEFAULT_RULES, describeRules, generateFor, passwordProblemFor } from "../src/auth/policy.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("password rules", () => {
  const strict = { ...DEFAULT_RULES, min_length: 12, require_mix: true, block_common: true, history_count: 3 };
  it("keeps the old behaviour by default", () => {
    expect(passwordProblemFor("hello", DEFAULT_RULES)).toBeNull();
    expect(passwordProblemFor("four", DEFAULT_RULES)).toMatch(/at least 5/);
    expect(passwordProblemFor("password", DEFAULT_RULES)).toBeNull();
  });
  it("checks length, mix, common words and the person's own name", () => {
    expect(passwordProblemFor("Short1!", strict)).toMatch(/at least 12/);
    expect(passwordProblemFor("alllowercaseletters", strict)).toMatch(/three of/);
    expect(passwordProblemFor("Password1234!", strict)).toMatch(/too common/);
    expect(passwordProblemFor("1234567890Ab", { ...strict, require_mix: false, block_common: false })).toBeNull();
    expect(passwordProblemFor("abcdefghijkl", { ...strict, require_mix: false })).toMatch(/easy to guess/);
    expect(passwordProblemFor("AAAAAAAAAAAA", { ...strict, require_mix: false })).toMatch(/easy to guess/);
    expect(passwordProblemFor("Carol-Rocks-2026", strict, { email: "carol.smith@acme.test" })).toMatch(/your name/);
    expect(passwordProblemFor("Northwind-2026!", strict, { company: "Northwind Traders" })).toMatch(/company/);
    expect(passwordProblemFor("Blue-Kettle-Oak-81", strict, { email: "carol.smith@acme.test", display_name: "Carol Smith", company: "Acme" })).toBeNull();
  });
  it("describes the rules and generates passwords that meet them", () => {
    expect(describeRules(strict)).toHaveLength(4);
    expect(describeRules(DEFAULT_RULES)).toEqual(["At least 5 characters"]);
    for (let i = 0; i < 50; i++) expect(passwordProblemFor(generateFor({ ...strict, min_length: 20 }), strict)).toBeNull();
    expect(generateFor({ ...strict, min_length: 40 })).toHaveLength(40);
  });
});

/**
 * Password and session rules (P6-05 third part, migration 113): stricter passwords, no reuse, lock after wrong
 * passwords (and unlock), idle and absolute session lifetimes, sign out everywhere (self, by an administrator, and
 * on a password change), all audited. A company created in the console starts with NEW_COMPANY_RULES; one without a
 * row (from before them) keeps the old behaviour.
 */
suite("Password and session rules (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let root: ReturnType<typeof client>;
  let admin: ReturnType<typeof client>;
  const PW = "Policy-Passw0rd!";
  let t = Date.UTC(2026, 11, 16, 12, 0, 0);
  /** Moves the fake clock on; a minute and a bit also clears the sign-in rate window. */
  const tick = (ms = 61_000) => {
    t += ms;
    vi.setSystemTime(t);
  };
  const actions = async (action: string) =>
    Number((await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = $1", [action])).rows[0].n);
  const userId = async (email: string) => (await dbi.admin.query("SELECT id FROM web_users WHERE email = $1", [email])).rows[0].id as string;
  const signedIn = async (c: ReturnType<typeof client>) => (await c.get("/auth/me")).status === 200;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["agent@acme.test", ["agent"]], ["carol.smith@acme.test", ["agent"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
  }, 120_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
    await dbi?.drop();
  });

  it("starts a new company with strong rules, and leaves a company without rules as it was", async () => {
    const g = await admin.get(`/tenants/${acme}/sign-in-policy`);
    expect(g.body).toMatchObject({ min_length: 10, require_mix: true, block_common: true, lockout_attempts: 10, lockout_minutes: 15 });
    await dbi.admin.query("DELETE FROM auth_sign_in_policy WHERE tenant_id = $1", [acme]);
  });

  it("shows the defaults, and only administrators change the rules", async () => {
    const g = await admin.get(`/tenants/${acme}/sign-in-policy`);
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ min_length: 5, require_mix: false, block_common: false, history_count: 0, lockout_attempts: 0, idle_minutes: null, max_session_hours: null, locked: [], default_idle_minutes: 720 });
    const agent = client(h.app);
    expect((await agent.login("agent@acme.test", PW)).status).toBe(200);
    expect((await agent.get(`/tenants/${acme}/sign-in-policy`)).status).toBe(403);
    expect((await agent.put(`/tenants/${acme}/sign-in-policy`, { min_length: 12 })).status).toBe(403);
    for (const bad of [{ min_length: 4 }, { min_length: 65 }, { lockout_attempts: 2 }, { idle_minutes: 1 }, { max_session_hours: 0 }, { history_count: 25 }, { extra: 1 }]) {
      expect((await admin.put(`/tenants/${acme}/sign-in-policy`, bad)).status).toBe(422);
    }
    const p = await admin.put(`/tenants/${acme}/sign-in-policy`, { min_length: 12, require_mix: true, block_common: true, history_count: 3 });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ min_length: 12, require_mix: true, block_common: true, history_count: 3, lockout_attempts: 0 });
    expect(p.body.summary).toHaveLength(4);
    // A partial update keeps the rest.
    expect((await admin.put(`/tenants/${acme}/sign-in-policy`, { lockout_minutes: 10 })).body).toMatchObject({ min_length: 12, lockout_minutes: 10 });
    expect(await actions("security.sign_in_policy_changed")).toBe(2);
    const d = (await dbi.admin.query("SELECT detail FROM audit_log WHERE action = 'security.sign_in_policy_changed' ORDER BY id LIMIT 1")).rows[0].detail;
    expect(d.min_length).toEqual({ from: 5, to: 12 });
  });

  it("applies the rules to new passwords; generated ones meet them", async () => {
    tick();
    const mk = (email: string, password?: string) => admin.post(`/tenants/${acme}/users`, { email, display_name: "Dee Jones", roles: ["agent"], ...(password ? { password } : {}) });
    expect((await mk("d1@acme.test", "Short1!")).status).toBe(422);
    expect((await mk("d1@acme.test", "Password1234!")).body.errors[0].message).toMatch(/too common/);
    expect((await mk("d1@acme.test", "Jones-Family-77")).body.errors[0].message).toMatch(/your name/);
    const gen = await mk("d2@acme.test");
    expect(gen.status).toBe(201);
    expect(gen.body.initial_password.length).toBeGreaterThanOrEqual(16);
    expect((await mk("d3@acme.test", "Blue-Kettle-Oak-81")).status).toBe(201);
    // Existing passwords keep working until they are changed.
    const carol = client(h.app);
    expect((await carol.login("carol.smith@acme.test", PW)).status).toBe(200);
    expect((await carol.get("/auth/password-rules")).body.rules).toHaveLength(4);
  });

  it("refuses a recent password; a new one signs out every other session", async () => {
    tick();
    const a = client(h.app);
    const b = client(h.app);
    expect((await a.login("carol.smith@acme.test", PW)).status).toBe(200);
    expect((await b.login("carol.smith@acme.test", PW)).status).toBe(200);
    expect((await a.post("/auth/password", { current_password: PW, new_password: PW })).body.errors[0].message).toMatch(/not used recently/);
    expect((await a.post("/auth/password", { current_password: PW, new_password: "Green-Lamp-Hill-42" })).status).toBe(204);
    expect(await signedIn(a)).toBe(true);
    expect(await signedIn(b)).toBe(false);
    // The previous one is in the history now (history_count 3: current + 2 before it).
    expect((await a.post("/auth/password", { current_password: "Green-Lamp-Hill-42", new_password: PW })).status).toBe(422);
    tick(); // the change-password limit is 5 a minute
    expect((await a.post("/auth/password", { current_password: "Green-Lamp-Hill-42", new_password: "Red-Brick-Lane-17" })).status).toBe(204);
    expect((await a.post("/auth/password", { current_password: "Red-Brick-Lane-17", new_password: "Green-Lamp-Hill-42" })).status).toBe(422);
    // An administrator typing a password for someone is held to the same history.
    const carolId = await userId("carol.smith@acme.test");
    expect((await admin.post(`/tenants/${acme}/users/${carolId}/reset_password`, { password: "Red-Brick-Lane-17" })).status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/users/${carolId}/reset_password`, { password: "Gold-Fern-Path-63" })).status).toBe(200);
    // The reset ended Carol's session too.
    expect(await signedIn(a)).toBe(false);
    // The history is out of the app role's reach.
    await expect(h.db.tenant(acme, (q) => q.query("SELECT password_hash FROM auth_password_history"))).rejects.toThrow(/permission denied/);
    expect(Number((await dbi.admin.query("SELECT count(*)::int AS n FROM auth_password_history WHERE user_id = $1", [carolId])).rows[0].n)).toBe(3);
  });

  it("locks an account after wrong passwords, until it is unlocked or the time is up", async () => {
    tick();
    expect((await admin.put(`/tenants/${acme}/sign-in-policy`, { lockout_attempts: 3, lockout_minutes: 10 })).status).toBe(200);
    const x = client(h.app);
    for (let i = 0; i < 3; i++) expect((await x.login("agent@acme.test", "wrong-password")).status).toBe(401);
    const locked = await x.login("agent@acme.test", PW);
    expect(locked.status).toBe(423);
    expect(locked.body.code).toBe("account_locked");
    expect(locked.body.detail).toMatch(/10 minutes/);
    // A wrong password still gets the usual answer, so the lock tells a stranger nothing.
    expect((await x.login("agent@acme.test", "wrong-password")).status).toBe(401);
    expect(await actions("auth.account_locked")).toBe(1);
    const agentId = await userId("agent@acme.test");
    expect((await admin.get(`/tenants/${acme}/sign-in-policy`)).body.locked.map((u: { id: string }) => u.id)).toEqual([agentId]);
    expect((await admin.get(`/tenants/${acme}/users/${agentId}`)).body.locked_until).toBeTruthy();
    expect((await admin.post(`/tenants/${acme}/users/${agentId}/unlock`)).status).toBe(204);
    expect(await actions("admin.user_unlocked")).toBe(1);
    tick();
    expect((await x.login("agent@acme.test", PW)).status).toBe(200);
    // Again, and this time wait it out.
    tick();
    for (let i = 0; i < 3; i++) await client(h.app).login("agent@acme.test", "wrong-password");
    expect((await client(h.app).login("agent@acme.test", PW)).status).toBe(423);
    // The lock is kept in database time: move it to just past its end.
    await dbi.admin.query("UPDATE web_users SET locked_until = now() - interval '1 second' WHERE email = 'agent@acme.test'");
    expect((await client(h.app).login("agent@acme.test", PW)).status).toBe(200);
    // A successful sign-in clears the count: two wrong ones then the right one, then two more, are no lock.
    tick();
    for (let i = 0; i < 2; i++) await client(h.app).login("agent@acme.test", "wrong-password");
    expect((await client(h.app).login("agent@acme.test", PW)).status).toBe(200);
    for (let i = 0; i < 2; i++) await client(h.app).login("agent@acme.test", "wrong-password");
    expect((await client(h.app).login("agent@acme.test", PW)).status).toBe(200);
    expect(await actions("auth.account_locked")).toBe(2);
    // Platform admins keep the appliance defaults (no lock).
    tick();
    for (let i = 0; i < 4; i++) await client(h.app).login("root@zc.test", "wrong-password");
    expect((await client(h.app).login("root@zc.test", "Root-Passw0rd!")).status).toBe(200);
  });

  it("ends idle sessions and sessions past the longest lifetime", async () => {
    tick();
    expect((await admin.put(`/tenants/${acme}/sign-in-policy`, { idle_minutes: 30, max_session_hours: 1 })).status).toBe(200);
    const s = client(h.app);
    expect((await s.login("agent@acme.test", PW)).status).toBe(200);
    tick(25 * 60_000);
    expect(await signedIn(s)).toBe(true);
    tick(25 * 60_000);
    expect(await signedIn(s)).toBe(true);
    // Busy all along, but past one hour since signing in.
    tick(15 * 60_000);
    expect(await signedIn(s)).toBe(false);
    const idle = client(h.app);
    expect((await idle.login("agent@acme.test", PW)).status).toBe(200);
    tick(31 * 60_000);
    expect(await signedIn(idle)).toBe(false);
  });

  it("signs out everywhere: oneself (keeping this device), or someone by an administrator", async () => {
    tick();
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
    expect((await admin.put(`/tenants/${acme}/sign-in-policy`, { idle_minutes: null, max_session_hours: null })).status).toBe(200);
    const here = client(h.app);
    const there = client(h.app);
    expect((await here.login("agent@acme.test", PW)).status).toBe(200);
    expect((await there.login("agent@acme.test", PW)).status).toBe(200);
    const app = await h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "agent@acme.test", password: PW, client: "android" } });
    const token = app.json().access_token as string;
    const asApp = async (tok: string) => (await h.app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${tok}` } })).statusCode;
    expect(await asApp(token)).toBe(200);
    expect((await here.post("/auth/sessions/revoke")).status).toBe(204);
    expect(await signedIn(here)).toBe(true);
    expect(await signedIn(there)).toBe(false);
    expect(await asApp(token)).toBe(401);
    expect(await actions("auth.signed_out_everywhere")).toBe(1);

    // From a phone app: it gets a new token, the old one stops working.
    tick();
    const t1 = (await h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "agent@acme.test", password: PW, client: "desktop" } })).json().access_token as string;
    const r = await h.app.inject({ method: "POST", url: "/api/v1/auth/sessions/revoke", headers: { authorization: `Bearer ${t1}` } });
    expect(r.statusCode).toBe(200);
    const t2 = r.json().access_token as string;
    expect(t2).not.toBe(t1);
    expect(await asApp(t1)).toBe(401);
    expect(await asApp(t2)).toBe(200);
    expect(await signedIn(here)).toBe(false);

    // An administrator signs someone out of everything.
    tick();
    const again = client(h.app);
    expect((await again.login("agent@acme.test", PW)).status).toBe(200);
    const agentId = await userId("agent@acme.test");
    const adminId = await userId("admin@acme.test");
    expect((await admin.post(`/tenants/${acme}/users/${adminId}/sign-out`)).status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/users/${agentId}/sign-out`)).status).toBe(204);
    expect(await signedIn(again)).toBe(false);
    expect(await asApp(t2)).toBe(401);
    expect(await signedIn(admin)).toBe(true);
    expect(await actions("admin.user_signed_out")).toBe(1);
    const agent = client(h.app);
    expect((await agent.login("agent@acme.test", PW)).status).toBe(200);
    expect((await agent.post(`/tenants/${acme}/users/${adminId}/sign-out`)).status).toBe(403);
  });
});
