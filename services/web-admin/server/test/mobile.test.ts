import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { caFingerprint, caPem, newSetupCode, normaliseSetupCode, setupLink } from "../src/routes/mobile.js";

describe("set-up codes", () => {
  it("are 12 unambiguous characters in three groups", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const c = newSetupCode();
      expect(c).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
      seen.add(c);
    }
    expect(seen.size).toBe(500);
  });
  it("accept spaces, dashes and lower case when typed", () => {
    expect(normaliseSetupCode(" 7q4k xn2p-88lm ")).toBe("7Q4KXN2P88LM");
    expect(normaliseSetupCode("7Q4K-XN2P")).toBeNull();
    expect(normaliseSetupCode("7Q4K-XN2P-88L!")).toBeNull();
  });
  it("put the code and fingerprint in the link's fragment, which browsers never send", () => {
    const u = new URL(setupLink("https://192.168.8.81:9443", "7Q4K-XN2P-88LM", "ab".repeat(32)));
    expect(u.origin).toBe("https://192.168.8.81:9443");
    expect(u.pathname).toBe("/app/setup");
    expect(u.search).toBe("");
    const f = new URLSearchParams(u.hash.slice(1));
    expect(f.get("c")).toBe("7Q4KXN2P88LM");
    expect(f.get("fp")).toBe("ab".repeat(32));
    expect(new URL(setupLink("https://x", "AAAA-BBBB-CCCC", null)).hash).toBe("#c=AAAABBBBCCCC");
  });
  it("fingerprint the CA certificate's DER", () => {
    let dir = "";
    try {
      dir = mkdtempSync(join(tmpdir(), "zc-ca-"));
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=Test CA", "-days", "2",
        "-keyout", join(dir, "k.pem"), "-out", join(dir, "ca.pem")], { stdio: "ignore" });
    } catch {
      return; // no openssl on this machine
    }
    const pem = readFileSync(join(dir, "ca.pem"));
    expect(caFingerprint(join(dir, "ca.pem"))).toBe(createHash("sha256").update(new X509Certificate(pem).raw).digest("hex"));
    expect(caPem(join(dir, "ca.pem"))).toContain("BEGIN CERTIFICATE");
    expect(caPem(join(dir, "k.pem"))).toBeNull(); // a key is not a certificate
    expect(caFingerprint(join(dir, "missing.pem"))).toBeNull();
    expect(caFingerprint(null)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * The phone app's QR set-up (migration 125): codes work once, for one person, until they end; only administrators set
 * up other people; the app gets a bearer token like a password sign-in; every phone is listed and can be signed out on
 * its own; companies cannot see each other's codes or phones.
 */
suite("Phone app set-up by QR code (migration 125)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let admin: ReturnType<typeof client>;
  let agent: ReturnType<typeof client>;
  let otherAdmin: ReturnType<typeof client>;
  const ids: Record<string, string> = {};
  const PW = "Mobile-Passw0rd!";
  const phone = { device_name: "Sara's Galaxy S24", platform: "android", app_version: "1.0.0", os_version: "Android 15" };

  /** A call with the phone app's bearer token. */
  const bearer = async (token: string, method: "GET" | "POST" | "PATCH", url: string, body?: unknown) => {
    const res = await h.app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  // Sign-ins allow 10 a minute from one address: the fake clock moves 7 s before each one.
  let t = Date.UTC(2026, 11, 17, 9, 0, 0);
  const tick = (ms = 7_000) => vi.setSystemTime((t += ms));
  /** Redeems a code from a fresh client (no cookie), like a phone would. */
  const redeem = (code: string, extra: Record<string, unknown> = {}) => {
    tick();
    return client(h.app).post("/auth/mobile-setup", { code, ...phone, ...extra });
  };
  const tokenSignIn = (body: Record<string, unknown>) => {
    tick();
    return client(h.app).post("/auth/token", body);
  };
  const count = async (action: string) => Number((await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = $1", [action])).rows[0].n);

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, roles] of [[acme, "admin@acme.test", ["tenant_admin"]], [acme, "sara@acme.test", ["agent"]], [acme, "omar@acme.test", ["agent"]], [globex, "admin@globex.test", ["tenant_admin"]]] as const) {
      const r = await root.post(`/tenants/${tid}/users`, { email, display_name: email.split("@")[0], roles, password: PW });
      expect(r.status).toBe(201);
      ids[email] = r.body.id;
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
    agent = client(h.app);
    expect((await agent.login("sara@acme.test", PW)).status).toBe(200);
    otherAdmin = client(h.app);
    expect((await otherAdmin.login("admin@globex.test", PW)).status).toBe(200);
  }, 120_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
    await dbi?.drop();
  });

  it("makes a code for a person, shows it once, and keeps only its hash", async () => {
    const r = await admin.post(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`, {});
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ user_id: ids["sara@acme.test"], email: "sara@acme.test", valid_minutes: 10, ca_fingerprint: null });
    expect(r.body.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(r.body.setup_url).toContain("/app/setup#c=");
    expect(r.headers["cache-control"]).toBe("no-store");
    const life = (await dbi.admin.query("SELECT extract(epoch FROM expires_at - created_at)::int AS s FROM mobile_setup_codes WHERE user_id = $1", [ids["sara@acme.test"]])).rows[0].s;
    expect(life).toBe(600);
    const rows = (await dbi.admin.query("SELECT code_hash FROM mobile_setup_codes WHERE user_id = $1", [ids["sara@acme.test"]])).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(r.body.code.replace(/-/g, ""));
    const w = await admin.get(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`);
    expect(w.body.waiting.expires_at).toBe(r.body.expires_at);
    expect(JSON.stringify(w.body)).not.toContain(r.body.code);
  });

  it("signs the phone in once with the code; the token works like a password sign-in", async () => {
    const code = (await admin.post(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`, {})).body.code as string;
    const ok = await redeem(code.toLowerCase().replace(/-/g, " "));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: "Bearer", user: { email: "sara@acme.test", tenant_id: acme } });
    expect(ok.body.device_id).toMatch(/^[0-9a-f-]{36}$/);
    const me = await bearer(ok.body.access_token, "GET", "/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe("sara@acme.test");
    // Used once only, whatever the spelling.
    expect((await redeem(code)).status).toBe(401);
    expect((await redeem(code)).body.code).toBe("setup_code_invalid");
    expect(await count("auth.mobile_setup_used")).toBe(1);
    const dev = (await admin.get(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-devices`)).body.devices;
    expect(dev).toHaveLength(1);
    expect(dev[0]).toMatchObject({ id: ok.body.device_id, name: phone.device_name, platform: "android", set_up_by: "qr", signed_in: true, app_version: "1.0.0" });
  });

  it("refuses wrong, cancelled, replaced and out-of-date codes with one answer", async () => {
    const sara = ids["sara@acme.test"];
    expect((await redeem("AAAA-BBBB-CCCC")).status).toBe(401);
    expect((await redeem("short")).status).toBe(422);
    const first = (await admin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, {})).body.code;
    const second = (await admin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, {})).body.code;
    expect((await redeem(first)).status).toBe(401); // a new code cancels the earlier one
    expect((await admin.del(`/tenants/${acme}/users/${sara}/mobile-setup`)).status).toBe(204);
    expect((await redeem(second)).status).toBe(401);
    expect((await admin.get(`/tenants/${acme}/users/${sara}/mobile-setup`)).body.waiting).toBeNull();
    const third = (await admin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, {})).body.code;
    await dbi.admin.query("UPDATE mobile_setup_codes SET created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND cancelled_at IS NULL");
    expect((await redeem(third)).status).toBe(401);
    // A disabled person's code does nothing.
    const fourth = (await admin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, {})).body.code;
    expect((await admin.patch(`/tenants/${acme}/users/${sara}`, { disabled: true })).status).toBe(200);
    expect((await redeem(fourth)).status).toBe(401);
    expect((await admin.patch(`/tenants/${acme}/users/${sara}`, { disabled: false })).status).toBe(200);
    expect((await redeem(fourth)).status).toBe(200);
    expect((await redeem(fourth, { platform: "windows" })).status).toBe(422);
  });

  it("lets people set up only their own phone, and administrators anyone in their company", async () => {
    const sara = ids["sara@acme.test"];
    const own = await agent.post(`/tenants/${acme}/users/${sara}/mobile-setup`, { valid_minutes: 1440 });
    expect(own.status).toBe(201);
    expect(own.body.valid_minutes).toBe(10); // only administrators make 24-hour codes
    expect((await agent.post(`/tenants/${acme}/users/${ids["omar@acme.test"]}/mobile-setup`, {})).status).toBe(404);
    expect((await agent.get(`/tenants/${acme}/users/${ids["omar@acme.test"]}/mobile-devices`)).status).toBe(404);
    expect((await agent.post(`/tenants/${acme}/mobile-setup/sheets`, { user_ids: [sara] })).status).toBe(403);
    // Another company sees nothing of Acme's.
    expect((await otherAdmin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, {})).status).toBe(404);
    expect((await otherAdmin.post(`/tenants/${globex}/users/${sara}/mobile-setup`, {})).status).toBe(404);
    expect((await otherAdmin.get(`/tenants/${globex}/users/${sara}/mobile-devices`)).body.devices).toEqual([]);
    expect((await admin.post(`/tenants/${acme}/users/${sara}/mobile-setup`, { valid_minutes: 30 })).status).toBe(422);
  });

  it("prints 24-hour sheets for several people, skipping anyone outside the company", async () => {
    const r = await admin.post(`/tenants/${acme}/mobile-setup/sheets`, { user_ids: [ids["sara@acme.test"], ids["omar@acme.test"], ids["admin@globex.test"]] });
    expect(r.status).toBe(201);
    expect(r.body.valid_minutes).toBe(1440);
    expect(r.body.sheets.map((s: { email: string }) => s.email).sort()).toEqual(["omar@acme.test", "sara@acme.test"]);
    const omar = r.body.sheets.find((s: { email: string }) => s.email === "omar@acme.test");
    expect((await redeem(omar.code, { via: "code", platform: "ios", device_name: "Omar's iPhone" })).status).toBe(200);
    const dev = (await admin.get(`/tenants/${acme}/users/${ids["omar@acme.test"]}/mobile-devices`)).body.devices;
    expect(dev[0]).toMatchObject({ platform: "ios", set_up_by: "code" });
  });

  it("signs one phone out from the console, leaving the person's other sessions", async () => {
    const omar = ids["omar@acme.test"];
    const code = (await admin.post(`/tenants/${acme}/users/${omar}/mobile-setup`, {})).body.code;
    const a = (await redeem(code, { device_name: "Omar's Pixel" })).body;
    const pw = await tokenSignIn({ email: "omar@acme.test", password: PW, client: "mobile", ...phone, device_name: "Omar's tablet" });
    expect(pw.status).toBe(200);
    expect(pw.body.device_id).toBeTruthy();
    expect((await tokenSignIn({ email: "omar@acme.test", password: PW, client: "mobile" })).status).toBe(422);
    const devs = (await admin.get(`/tenants/${acme}/users/${omar}/mobile-devices`)).body.devices;
    expect(devs.find((d: { name: string }) => d.name === "Omar's tablet")).toMatchObject({ set_up_by: "password", signed_in: true });
    expect((await admin.post(`/tenants/${acme}/users/${omar}/mobile-devices/${a.device_id}/sign-out`)).status).toBe(204);
    expect((await bearer(a.access_token, "GET", "/auth/me")).status).toBe(401);
    expect((await bearer(pw.body.access_token, "GET", "/auth/me")).status).toBe(200);
    expect((await admin.get(`/tenants/${acme}/users/${omar}/mobile-devices`)).body.devices.find((d: { id: string }) => d.id === a.device_id).signed_in).toBe(false);
    expect(await count("admin.mobile_device_signed_out")).toBe(1);
    // The phone signing itself out is shown too.
    expect((await bearer(pw.body.access_token, "POST", "/auth/token/revoke")).status).toBe(204);
    expect((await admin.get(`/tenants/${acme}/users/${omar}/mobile-devices`)).body.devices.find((d: { id: string }) => d.id === pw.body.device_id).signed_in).toBe(false);
    expect((await otherAdmin.post(`/tenants/${globex}/users/${omar}/mobile-devices/${a.device_id}/sign-out`)).status).toBe(404);
  });

  it("serves no CA when none is configured", async () => {
    expect((await client(h.app).get("/mobile/ca.pem")).status).toBe(404);
  });

  it("stores the phone's call-quality test for the console", async () => {
    const code = (await agent.post(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`, {})).body.code;
    const t = (await redeem(code, { device_name: "Sara test phone" })).body;
    const res = { score: 4.4, rtt_ms: 48, jitter_ms: 3, loss_pct: 0, codec: "opus", network: "wifi" };
    expect((await bearer(t.access_token, "POST", "/me/mobile-device/test", res)).status).toBe(204);
    expect((await bearer(t.access_token, "POST", "/me/mobile-device/test", { score: 9 })).status).toBe(422);
    expect((await agent.post("/me/mobile-device/test", res)).status).toBe(409); // a browser is not a phone
    const d = (await agent.get(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-devices`)).body.devices.find((x: { id: string }) => x.id === t.device_id);
    expect(d.last_test).toEqual(res);
    expect(d.last_test_at).toBeTruthy();
  });

  it("lets the phone rename itself, and only a phone", async () => {
    const code = (await agent.post(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`, {})).body.code;
    const t = (await redeem(code, { device_name: "Phone" })).body;
    expect((await bearer(t.access_token, "PATCH", "/me/mobile-device", { device_name: "Sara's Galaxy S24" })).status).toBe(204);
    expect((await bearer(t.access_token, "PATCH", "/me/mobile-device", { device_name: "" })).status).toBe(422);
    expect((await agent.patch("/me/mobile-device", { device_name: "x" })).status).toBe(409);
    const d = (await agent.get(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-devices`)).body.devices.find((x: { id: string }) => x.id === t.device_id);
    expect(d.name).toBe("Sara's Galaxy S24");
  });

  it("keeps the phone listed when a password change gives it a new token", async () => {
    const code = (await agent.post(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-setup`, {})).body.code;
    const t = (await redeem(code, { device_name: "Sara keeps this" })).body;
    const NEW = "Mobile-Passw0rd-2!";
    const ch = await bearer(t.access_token, "POST", "/auth/password", { current_password: PW, new_password: NEW });
    expect(ch.status).toBe(200);
    expect((await bearer(t.access_token, "GET", "/auth/me")).status).toBe(401);
    expect((await bearer(ch.body.access_token, "GET", "/auth/me")).status).toBe(200);
    const d = (await admin.get(`/tenants/${acme}/users/${ids["sara@acme.test"]}/mobile-devices`)).body.devices.find((x: { id: string }) => x.id === t.device_id);
    expect(d.signed_in).toBe(true);
    expect((await bearer(ch.body.access_token, "POST", "/me/mobile-device/test", { score: 4 })).status).toBe(204);
  });
});
