import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import {
  base32Decode, base32Encode, hotp, newRecoveryCodes, openSecret, otpauthUri, parseKey, recoveryHash, sealSecret, stepAt, verifyTotp,
} from "../src/lib/totp.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("TOTP (RFC 6238)", () => {
  // RFC 6238 appendix B, SHA-1 key "12345678901234567890"; 8-digit values, so the 6-digit ones are their last six.
  const key = Buffer.from("12345678901234567890");
  it.each([
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ])("t=%i gives %s", (t, want) => {
    expect(hotp(key, Math.floor(t / 30), 8)).toBe(want);
    expect(hotp(key, Math.floor(t / 30))).toBe(want.slice(2));
  });

  it("checks one step either way and nothing further", () => {
    const b32 = base32Encode(key);
    expect(b32).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode(b32.toLowerCase())!.equals(key)).toBe(true);
    const t = 1234567890_000;
    const s = stepAt(t);
    expect(verifyTotp(b32, "005924", t)).toBe(s);
    expect(verifyTotp(b32, "005 924", t)).toBe(s);
    expect(verifyTotp(b32, hotp(key, s - 1), t)).toBe(s - 1);
    expect(verifyTotp(b32, hotp(key, s + 1), t)).toBe(s + 1);
    expect(verifyTotp(b32, hotp(key, s + 2), t)).toBeNull();
    expect(verifyTotp(b32, "12345", t)).toBeNull();
    expect(verifyTotp("not base32!", "005924", t)).toBeNull();
  });

  it("makes an otpauth link, recovery codes and sealed secrets", () => {
    expect(otpauthUri("ZenConnect", "pat@acme.test", "ABC")).toBe(
      "otpauth://totp/ZenConnect%3Apat%40acme.test?secret=ABC&issuer=ZenConnect&algorithm=SHA1&digits=6&period=30");
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    expect(recoveryHash(codes[0]!.toUpperCase().replace("-", " "))).toBe(recoveryHash(codes[0]!));
    const k = parseKey(Buffer.alloc(32, 7).toString("base64"))!;
    const sealed = sealSecret("GEZDGNBVGY3TQOJQ", k);
    expect(sealed.startsWith("enc1:")).toBe(true);
    expect(sealed).not.toContain("GEZDGNBVGY3TQOJQ");
    expect(openSecret(sealed, k)).toBe("GEZDGNBVGY3TQOJQ");
    expect(() => openSecret(sealed, null)).toThrow();
    expect(() => openSecret(sealed, parseKey("11".repeat(32)))).toThrow();
    expect(openSecret("PLAIN", null)).toBe("PLAIN");
    expect(() => parseKey("short")).toThrow();
  });
});

/**
 * Two-step sign-in (P6-05, migration 111): set up with the password and a first code; sign-in then needs a code
 * (each works once) or a recovery code (once); wrong codes are counted and audited; a company can require it for
 * its administrators, who then set it up while signing in; an administrator resets it for someone who lost
 * their phone; native clients send the code with the password; the secret is out of the app role's reach.
 */
suite("Two-step sign-in (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  const PW = "Mfa-Passw0rd!";
  let t = Date.UTC(2026, 11, 16, 12, 0, 0);
  /** The code for the current fake time, then moves the clock one 30-second step on (so the next code is new). */
  const codeNow = (secret: string) => {
    const c = hotp(base32Decode(secret)!, stepAt(t));
    return c;
  };
  const tick = () => {
    t += 30_000;
    vi.setSystemTime(t);
  };
  const actions = async (action: string) =>
    Number((await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = $1", [action])).rows[0].n);

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["admin2@acme.test", ["tenant_admin"]], ["agent@acme.test", ["agent"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
  }, 120_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
    await dbi?.drop();
  });

  let secret = "";
  let recovery: string[] = [];
  let adminId = "";

  it("sets it up with the password and a first code", async () => {
    const a = client(h.app);
    expect((await a.login("admin@acme.test", PW)).body).toEqual({ ok: true });
    adminId = (await a.get("/auth/me")).body.user.id;
    expect((await a.get("/auth/mfa")).body).toEqual({ enrolled: false, required: false, setup_started: false, recovery_codes_left: 0 });
    expect((await a.post("/auth/mfa/setup", { password: "wrong" })).status).toBe(422);
    const s = await a.post("/auth/mfa/setup", { password: PW });
    expect(s.status).toBe(200);
    expect(s.headers["cache-control"]).toBe("no-store");
    secret = s.body.secret;
    expect(s.body.otpauth_uri).toContain(`secret=${secret}`);
    expect(s.body.otpauth_uri).toContain("ZenConnect%3Aadmin%40acme.test");
    expect((await a.get("/auth/mfa")).body.setup_started).toBe(true);
    expect((await a.post("/auth/mfa/confirm", { code: "000000" })).status).toBe(422);
    const c = await a.post("/auth/mfa/confirm", { code: codeNow(secret) });
    expect(c.status).toBe(200);
    recovery = c.body.recovery_codes;
    expect(recovery).toHaveLength(10);
    expect((await a.get("/auth/mfa")).body).toEqual({ enrolled: true, required: false, setup_started: false, recovery_codes_left: 10 });
    // Already set up: a second setup is refused.
    expect((await a.post("/auth/mfa/setup", { password: PW })).status).toBe(409);
    expect(await actions("auth.mfa_enabled")).toBe(1);
    // The secret column is out of the app role's reach, even inside the company.
    await expect(h.db.tenant(acme, (q) => q.query("SELECT secret FROM auth_mfa"))).rejects.toThrow(/permission denied/);
    const users = (await a.get(`/tenants/${acme}/users`)).body;
    const list = Array.isArray(users) ? users : users.items;
    expect(list.find((u: { email: string }) => u.email === "admin@acme.test").mfa_enabled).toBe(true);
    expect(list.find((u: { email: string }) => u.email === "agent@acme.test").mfa_enabled).toBe(false);
  });

  it("asks for a code after the password, and a code works once", async () => {
    const a = client(h.app);
    const l = await a.login("admin@acme.test", PW);
    expect(l.status).toBe(200);
    expect(l.body.mfa).toBe("verify");
    expect(l.headers["set-cookie"]).toBeUndefined();
    // The waiting token signs nobody in.
    expect((await a.get("/auth/me", { authorization: `Bearer ${l.body.mfa_token}` })).status).toBe(401);
    // The code used to confirm set-up (same 30-second step) is refused: no replay.
    const r1 = await a.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, code: codeNow(secret) });
    expect(r1.status).toBe(401);
    expect(r1.body.code).toBe("invalid_code");
    expect(r1.body.attempts_left).toBe(4);
    // The old token stopped working.
    tick();
    expect((await a.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, code: codeNow(secret) })).body.code).toBe("mfa_expired");
    const ok = await a.post("/auth/login/mfa", { mfa_token: r1.body.mfa_token, code: codeNow(secret) });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    expect((await a.get("/auth/me")).body.user.email).toBe("admin@acme.test");
    // The token was used up.
    expect((await a.post("/auth/login/mfa", { mfa_token: r1.body.mfa_token, code: "123456" })).body.code).toBe("mfa_expired");
    expect(await actions("auth.mfa_failed")).toBeGreaterThanOrEqual(1);
  });

  it("stops after five wrong codes", async () => {
    const a = client(h.app);
    let tok = (await a.login("admin@acme.test", PW)).body.mfa_token;
    for (let i = 1; i <= 4; i++) {
      const r = await a.post("/auth/login/mfa", { mfa_token: tok, code: "000000" });
      expect(r.body.attempts_left).toBe(5 - i);
      tok = r.body.mfa_token;
    }
    const last = await a.post("/auth/login/mfa", { mfa_token: tok, code: "000000" });
    expect(last.status).toBe(401);
    expect(last.body.code).toBe("mfa_locked");
    expect(last.body.mfa_token).toBeUndefined();
  });

  it("takes each recovery code once", async () => {
    const a = client(h.app);
    const l = await a.login("admin@acme.test", PW);
    const ok = await a.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, recovery_code: recovery[0]!.toUpperCase() });
    expect(ok.body).toEqual({ ok: true, recovery_codes_left: 9 });
    const b = client(h.app);
    const l2 = await b.login("admin@acme.test", PW);
    expect((await b.post("/auth/login/mfa", { mfa_token: l2.body.mfa_token, recovery_code: recovery[0] })).status).toBe(401);
    expect(await actions("auth.mfa_recovery_code_used")).toBe(1);
    // New codes need a current code; the old ones stop working.
    tick();
    const n = await a.post("/auth/mfa/recovery-codes", { code: codeNow(secret) });
    expect(n.status).toBe(200);
    expect(n.body.recovery_codes).toHaveLength(10);
    const l3 = await b.login("admin@acme.test", PW);
    expect((await b.post("/auth/login/mfa", { mfa_token: l3.body.mfa_token, recovery_code: recovery[1] })).status).toBe(401);
    recovery = n.body.recovery_codes;
  });

  it("lets native clients send the code with the password", async () => {
    const tok = (b: object) => h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "admin@acme.test", password: PW, client: "desktop", ...b } });
    const none = await tok({});
    expect(none.statusCode).toBe(401);
    expect(none.json().code).toBe("mfa_required");
    expect((await tok({ code: "000000" })).json().code).toBe("invalid_code");
    tick();
    const ok = await tok({ code: codeNow(secret) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().access_token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    // Agents without it sign in as before.
    expect((await h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "agent@acme.test", password: PW, client: "android" } })).statusCode).toBe(200);
  });

  it("makes administrators set it up while signing in when the company requires it", async () => {
    const a = client(h.app);
    await a.login("admin@acme.test", PW).then(async (l) => { tick(); await a.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, code: codeNow(secret) }); });
    const agent = client(h.app);
    await agent.login("agent@acme.test", PW);
    expect((await agent.get(`/tenants/${acme}/security`)).status).toBe(403);
    expect((await agent.put(`/tenants/${acme}/security`, { mfa_required_for_admins: true })).status).toBe(403);
    expect((await a.get(`/tenants/${acme}/security`)).body.mfa_required_for_admins).toBe(false);
    expect((await a.put(`/tenants/${acme}/security`, { mfa_required_for_admins: true })).status).toBe(200);
    const sec = (await a.get(`/tenants/${acme}/security`)).body;
    expect(sec.mfa_required_for_admins).toBe(true);
    expect(sec.admins.map((x: { email: string; mfa_enabled: boolean }) => `${x.email}:${x.mfa_enabled}`).sort())
      .toEqual(["admin2@acme.test:false", "admin@acme.test:true"]);
    expect(await actions("security.mfa_policy_changed")).toBe(1);

    // Agents are not affected.
    expect((await client(h.app).login("agent@acme.test", PW)).body).toEqual({ ok: true });
    // A native client cannot do the set-up.
    const nat = await h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "admin2@acme.test", password: PW, client: "desktop" } });
    expect(nat.statusCode).toBe(403);
    expect(nat.json().code).toBe("mfa_setup_required");

    const b = client(h.app);
    const l = await b.login("admin2@acme.test", PW);
    expect(l.body.mfa).toBe("setup");
    expect(l.headers["set-cookie"]).toBeUndefined();
    // A setup token cannot be used as a code step, and the reverse.
    expect((await b.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, code: "000000" })).body.code).toBe("mfa_expired");
    const s = await b.post("/auth/login/mfa/setup", { mfa_token: l.body.mfa_token });
    expect(s.status).toBe(200);
    const bad = await b.post("/auth/login/mfa/setup/confirm", { mfa_token: l.body.mfa_token, code: "000000" });
    expect(bad.status).toBe(401);
    const ok = await b.post("/auth/login/mfa/setup/confirm", { mfa_token: bad.body.mfa_token, code: codeNow(s.body.secret) });
    expect(ok.status).toBe(200);
    expect(ok.body.recovery_codes).toHaveLength(10);
    expect((await b.get("/auth/me")).body.user.email).toBe("admin2@acme.test");
    expect((await b.get("/auth/mfa")).body).toMatchObject({ enrolled: true, required: true });
    // Required: it cannot be turned off by its owner.
    tick();
    expect((await b.post("/auth/mfa/disable", { password: PW, code: codeNow(s.body.secret) })).status).toBe(409);

    // An administrator resets it (lost phone); the next sign-in sets it up again.
    const admin2 = (await b.get("/auth/me")).body.user.id;
    expect((await agent.post(`/tenants/${acme}/users/${admin2}/mfa/reset`)).status).toBe(403);
    expect((await a.post(`/tenants/${acme}/users/${admin2}/mfa/reset`)).status).toBe(204);
    expect((await a.post(`/tenants/${acme}/users/${admin2}/mfa/reset`)).status).toBe(404);
    expect(await actions("auth.mfa_reset")).toBe(1);
    expect((await client(h.app).login("admin2@acme.test", PW)).body.mfa).toBe("setup");
  });

  it("can be turned off when not required, with the password and a code", async () => {
    const a = client(h.app);
    const l = await a.login("admin@acme.test", PW);
    tick();
    expect((await a.post("/auth/login/mfa", { mfa_token: l.body.mfa_token, code: codeNow(secret) })).status).toBe(200);
    expect((await a.put(`/tenants/${acme}/security`, { mfa_required_for_admins: false })).status).toBe(200);
    tick();
    expect((await a.post("/auth/mfa/disable", { password: "wrong", code: codeNow(secret) })).status).toBe(422);
    expect((await a.post("/auth/mfa/disable", { password: PW, code: "000000" })).status).toBe(422);
    expect((await a.post("/auth/mfa/disable", { password: PW, code: codeNow(secret) })).status).toBe(204);
    expect(await actions("auth.mfa_disabled")).toBe(1);
    expect((await client(h.app).login("admin@acme.test", PW)).body).toEqual({ ok: true });
    expect(adminId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
