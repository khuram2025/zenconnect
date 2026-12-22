import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { parseKeyRing } from "../src/lib/at-rest.js";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, linkDir, linkFile, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("web-admin API against PostgreSQL with RLS", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("bootstrap creates the first platform admin only once", async () => {
    const r = await h.db.platform((c) => c.query("SELECT auth_bootstrap_admin('second@zc.test', 'X', '$argon2id$x') AS created"));
    expect(r.rows[0].created).toBe(false);
  });

  it("rejects bad credentials without revealing which part was wrong", async () => {
    const c = client(h.app);
    const a = await c.login("root@zc.test", "wrong-password");
    const b = await c.login("nobody@zc.test", "wrong-password");
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.detail).toBe(b.body.detail);
  });

  it("requires the CSRF header on state-changing calls", async () => {
    const r = await h.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "a@b.c", password: "x" } });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body).code).toBe("csrf");
  });

  it("sets an HttpOnly SameSite=Strict session cookie", async () => {
    const r = await client(h.app).login("root@zc.test", "Root-Passw0rd!");
    expect(String(r.headers["set-cookie"])).toMatch(/zc_session=.*HttpOnly.*SameSite=Strict/i);
  });

  it("validates tenant input with field errors", async () => {
    const r = await root.post("/platform/tenants", { name: "X", slug: "Bad Slug", sip_domain: "nodot" });
    expect(r.status).toBe(422);
    expect(r.body.errors.map((e: any) => e.field).sort()).toEqual(["name", "sip_domain", "slug"]);
    const dup = await root.post("/platform/tenants", { name: "Acme again", slug: "acme", sip_domain: "other.test" });
    expect(dup.status).toBe(409);
    // Console links are /<short name>/<page>, so names the console uses itself are refused.
    const reserved = await root.post("/platform/tenants", { name: "Platform Co", slug: "platform", sip_domain: "platform.test" });
    expect(reserved.status).toBe(422);
    expect(reserved.body.errors.map((e: any) => e.field)).toEqual(["slug"]);
  });

  it("creates an extension with HA1 only, returns the password once and publishes an event", async () => {
    const r = await root.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Alice" });
    expect(r.status).toBe(201);
    expect(r.body.sip_password).toMatch(/^[A-Za-z0-9]{20}$/);
    const row = (await dbi.admin.query("SELECT ha1, ha1b FROM sip_subscribers WHERE username = '1001'")).rows[0];
    const { createHash } = await import("node:crypto");
    expect(row.ha1).toBe(createHash("md5").update(`1001:acme.test:${r.body.sip_password}`).digest("hex"));
    const list = await root.get(`/tenants/${acme}/extensions`);
    expect(JSON.stringify(list.body)).not.toContain(r.body.sip_password);
    expect(JSON.stringify(list.body)).not.toContain(row.ha1);
    const ev = h.events.find((e) => e.type === "zc.pbx.extension.created");
    expect(ev?.subject).toBe(`zc.${acme}.pbx.extension.created`);
    expect(JSON.stringify(ev)).not.toMatch(/password|ha1/);
  });

  it("resets an extension's SIP password to a custom one of 5+ characters, or a generated one", async () => {
    const made = await root.post(`/tenants/${acme}/extensions`, { extension: "1050", display_name: "Custom", sip_password: "abc12" });
    expect(made.status).toBe(201);
    expect(made.body.sip_password).toBeUndefined();
    expect(made.body.custom_password).toBe(true);
    const { createHash } = await import("node:crypto");
    const ha1 = async () => (await dbi.admin.query("SELECT ha1 FROM sip_subscribers WHERE username = '1050'")).rows[0].ha1;
    expect(await ha1()).toBe(createHash("md5").update("1050:acme.test:abc12").digest("hex"));
    const id = made.body.id;

    const short = await root.post(`/tenants/${acme}/extensions/${id}/reset_password`, { sip_password: "abcd" });
    expect(short.status).toBe(422);
    expect(short.body.errors[0].field).toBe("sip_password");
    expect((await root.post(`/tenants/${acme}/extensions/${id}/reset_password`, { sip_password: "has space" })).status).toBe(422);
    expect((await root.post(`/tenants/${acme}/extensions`, { extension: "1051", display_name: "Bad", sip_password: "1234" })).status).toBe(422);

    const custom = await root.post(`/tenants/${acme}/extensions/${id}/reset_password`, { sip_password: "Desk#9" });
    expect(custom.status).toBe(200);
    expect(custom.body).toEqual({ extension: "1050", domain: "acme.test", custom_password: true });
    expect(await ha1()).toBe(createHash("md5").update("1050:acme.test:Desk#9").digest("hex"));

    const gen = await root.post(`/tenants/${acme}/extensions/${id}/reset_password`);
    expect(gen.body.sip_password).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(await ha1()).toBe(createHash("md5").update(`1050:acme.test:${gen.body.sip_password}`).digest("hex"));

    // A linked user's sign-in password can be set to a custom one too, and they can then change it themselves.
    const u = await root.post(`/tenants/${acme}/users`, { email: "custom@acme.test", display_name: "Custom", roles: ["agent"], sip_subscriber_id: id });
    expect((await root.post(`/tenants/${acme}/users/${u.body.id}/reset_password`, { password: "hello" })).status).toBe(422);
    const set = await root.post(`/tenants/${acme}/users/${u.body.id}/reset_password`, { password: "Blue-Kettle-81" });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ custom: true });
    const person = client(h.app);
    expect((await person.login("custom@acme.test", "Blue-Kettle-81")).status).toBe(200);
    expect((await person.post("/auth/password", { current_password: "Blue-Kettle-81", new_password: "five5" })).status).toBe(422);
    expect((await person.post("/auth/password", { current_password: "Blue-Kettle-81", new_password: "Green-Lamp-42" })).status).toBe(204);
    expect((await client(h.app).login("custom@acme.test", "Green-Lamp-42")).status).toBe(200);
    expect((await root.post(`/tenants/${acme}/users/${u.body.id}/reset_password`)).body.initial_password).toMatch(/^[A-Za-z0-9]{16}$/);

    await root.del(`/tenants/${acme}/users/${u.body.id}`);
    await root.del(`/tenants/${acme}/extensions/${id}`);
  });

  it("creates tenant users, who see only their own tenant", async () => {
    const ext = (await root.get(`/tenants/${acme}/extensions`)).body.items[0];
    const u = await root.post(`/tenants/${acme}/users`, { email: "Agent@Acme.test", display_name: "Agent A", roles: ["agent"], sip_subscriber_id: ext.id });
    expect(u.status).toBe(201);
    expect(u.body.email).toBe("agent@acme.test");
    expect(u.body.extension).toBe("1001");
    await root.post(`/tenants/${globex}/users`, { email: "boss@globex.test", display_name: "Globex Admin", roles: ["tenant_admin"], password: "Harbour-Passw0rd!" });

    const agent = client(h.app);
    expect((await agent.login("agent@acme.test", u.body.initial_password)).status).toBe(200);
    const me = await agent.get("/auth/me");
    expect(me.body.tenants.map((t: any) => t.id)).toEqual([acme]);
    expect(me.body.user.extension).toBe("1001");
    // Another tenant does not exist for this user (404, not 403, so ids are not confirmed).
    expect((await agent.get(`/tenants/${globex}/extensions`)).status).toBe(404);
    // Agents cannot administer.
    expect((await agent.post(`/tenants/${acme}/extensions`, { extension: "1002", display_name: "x" })).status).toBe(403);
    expect((await agent.get("/platform/tenants")).status).toBe(403);
  });

  it("keeps tenant admins inside their tenant", async () => {
    const g = client(h.app);
    expect((await g.login("boss@globex.test", "Harbour-Passw0rd!")).status).toBe(200);
    const users = await g.get(`/tenants/${globex}/users`);
    expect(users.body.items.map((u: any) => u.email)).toEqual(["boss@globex.test"]);
    expect((await g.get(`/tenants/${acme}/users`)).status).toBe(404);
    // Cannot link another tenant's extension (composite FK) even by guessing its id.
    const acmeExt = (await root.get(`/tenants/${acme}/extensions`)).body.items[0].id;
    const bad = await g.post(`/tenants/${globex}/users`, { email: "x@globex.test", display_name: "X", roles: ["agent"], sip_subscriber_id: acmeExt });
    expect(bad.status).toBe(422);
    // Cannot demote or disable themselves.
    const self = users.body.items[0];
    expect((await g.patch(`/tenants/${globex}/users/${self.id}`, { roles: ["agent"] })).status).toBe(422);
  });

  it("enforces RLS in the database itself, not only in the API", async () => {
    const run = (tid: string | null, sql: string) =>
      tid ? h.db.tenant(tid, (c) => c.query(sql)) : h.db.platform((c) => c.query(sql));
    expect((await run(null, "SELECT * FROM web_users")).rowCount).toBe(0);
    expect((await run(null, "SELECT * FROM tenants")).rowCount).toBe(0);
    expect((await run(globex, "SELECT * FROM web_users")).rows.map((r) => r.email)).toEqual(["boss@globex.test"]);
    expect((await run(globex, "SELECT * FROM sip_subscribers")).rowCount).toBe(0);
    // Platform admins (tenant_id NULL) are never visible to a tenant session.
    expect((await run(acme, "SELECT * FROM web_users WHERE tenant_id IS NULL")).rowCount).toBe(0);
    // Inserting into another tenant is refused by WITH CHECK.
    await expect(run(globex, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles) VALUES ('${acme}', 'evil@x.y', 'E', '$argon2id$x', '{agent}')`)).rejects.toThrow(/row-level security/);
    // The audit log is append-only for the app.
    await expect(run(acme, "DELETE FROM audit_log")).rejects.toThrow(/permission denied/);
  });

  it("platform functions refuse callers who are not platform admins", async () => {
    const agentId = (await dbi.admin.query("SELECT id FROM web_users WHERE email = 'agent@acme.test'")).rows[0].id;
    await expect(h.db.platform((c) => c.query("SELECT * FROM platform_list_tenants($1)", [agentId]))).rejects.toThrow(/not a platform admin/);
    // auth_find_user exposes only what sign-in needs.
    const cols = (await h.db.platform((c) => c.query("SELECT * FROM auth_find_user('agent@acme.test')"))).fields.map((f) => f.name);
    expect(cols.sort()).toEqual(["disabled", "id", "password_hash", "roles", "tenant_id"]);
  });

  it("disabling a user ends their session on the next request", async () => {
    const c = client(h.app);
    await root.post(`/tenants/${acme}/users`, { email: "temp@acme.test", display_name: "Temp", roles: ["agent"], password: "Brief-Passw0rd!" });
    expect((await c.login("temp@acme.test", "Brief-Passw0rd!")).status).toBe(200);
    expect((await c.get("/auth/me")).status).toBe(200);
    const id = (await dbi.admin.query("SELECT id FROM web_users WHERE email = 'temp@acme.test'")).rows[0].id;
    expect((await root.patch(`/tenants/${acme}/users/${id}`, { disabled: true })).status).toBe(200);
    expect((await c.get("/auth/me")).status).toBe(401);
    // The console's start-up check says "not signed in" without an error status.
    expect((await c.get("/auth/session")).status).toBe(204);
    expect((await root.get("/auth/session")).body.user.email).toBeTruthy();
  });

  it("signs native clients in with a bearer token that works without cookie or CSRF header", async () => {
    const raw = (method: "GET" | "POST", url: string, headers: Record<string, string> = {}, payload?: unknown) =>
      h.app.inject({ method, url: `/api/v1${url}`, headers, ...(payload !== undefined ? { payload: payload as any } : {}) });
    const login = (body: Record<string, unknown>) => raw("POST", "/auth/token", { "x-requested-with": "zenconnect" }, body);

    // Unknown client kinds and wrong passwords are refused; the 401 is the same as /auth/login's.
    expect((await login({ email: "agent@acme.test", password: "x", client: "toaster" })).statusCode).toBe(422);
    const bad = await login({ email: "temp2@acme.test", password: "wrong", client: "android" });
    expect(bad.statusCode).toBe(401);
    expect(JSON.parse(bad.body).code).toBe("invalid_credentials");

    const ext = await root.post(`/tenants/${acme}/extensions`, { extension: "1009", display_name: "Ext Agent" });
    expect(ext.status).toBe(201);
    const made = await root.post(`/tenants/${acme}/users`, { email: "ext@acme.test", display_name: "Ext Agent", roles: ["agent"], password: "Ext-Passw0rd!", sip_subscriber_id: ext.body.id });
    expect(made.status).toBe(201);
    const ok = await login({ email: "ext@acme.test", password: "Ext-Passw0rd!", client: "chrome-extension", device_name: "Chrome on test" });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["set-cookie"]).toBeUndefined();
    expect(ok.headers["cache-control"]).toBe("no-store");
    const t = JSON.parse(ok.body);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 30 * 86400, user: { email: "ext@acme.test", tenant_id: acme, extension: "1009", roles: ["agent"] } });
    expect(t.tenants.map((x: any) => x.id)).toEqual([acme]);
    const auth = { authorization: `Bearer ${t.access_token}` };

    // Reads and writes work with the bearer alone (no cookie, no X-Requested-With).
    expect(JSON.parse((await raw("GET", "/auth/me", auth)).body).user.extension).toBe("1009");
    expect((await raw("GET", `/tenants/${acme}/agent/sip`, auth)).statusCode).toBe(200);
    expect((await raw("POST", "/auth/password", auth, { current_password: "wrong", new_password: "x" })).statusCode).toBe(422);
    // Still tenant-scoped like the cookie session.
    expect((await raw("GET", `/tenants/${globex}/extensions`, auth)).statusCode).toBe(404);
    // A malformed or unknown bearer is no sign-in, and cookie rules (CSRF) apply again.
    expect((await raw("GET", "/auth/me", { authorization: "Bearer not-a-real-token-at-all-000" })).statusCode).toBe(401);
    expect((await raw("POST", "/auth/token/revoke", { authorization: "Bearer ???" })).statusCode).toBe(403);
    // A bearer request ignores a cookie, so a valid cookie cannot ride along on a bad bearer.
    const cookieUser = client(h.app);
    await cookieUser.login("root@zc.test", "Root-Passw0rd!");
    const viaCookie = await cookieUser.get("/auth/me", { authorization: "Bearer not-a-real-token-at-all-000" });
    expect(viaCookie.status).toBe(401);

    // Revoking ends that token only.
    expect((await raw("POST", "/auth/token/revoke", auth)).statusCode).toBe(204);
    expect((await raw("GET", "/auth/me", auth)).statusCode).toBe(401);
  });

  it("ends a bearer session when the user is disabled", async () => {
    await root.post(`/tenants/${acme}/users`, { email: "gone@acme.test", display_name: "Gone", roles: ["agent"], password: "Left-Passw0rd!" });
    const r = await h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { email: "gone@acme.test", password: "Left-Passw0rd!", client: "android" } });
    const auth = { authorization: `Bearer ${JSON.parse(r.body).access_token}` };
    expect((await h.app.inject({ url: "/api/v1/auth/me", headers: auth })).statusCode).toBe(200);
    const id = (await dbi.admin.query("SELECT id FROM web_users WHERE email = 'gone@acme.test'")).rows[0].id;
    expect((await root.patch(`/tenants/${acme}/users/${id}`, { disabled: true })).status).toBe(200);
    expect((await h.app.inject({ url: "/api/v1/auth/me", headers: auth })).statusCode).toBe(401);
  });

  it("writes audit entries for admin actions", async () => {
    const r = await root.get(`/tenants/${acme}/audit`);
    const actions = r.body.items.map((i: any) => i.action);
    expect(actions).toEqual(expect.arrayContaining(["pbx.extension_created", "admin.user_created", "admin.user_updated"]));
  });

  it("serves health, readiness and JWKS", async () => {
    expect((await h.app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect(JSON.parse((await h.app.inject({ url: "/readyz" })).body).status).toBe("ok");
    const jwks = JSON.parse((await h.app.inject({ url: "/api/v1/auth/jwks.json" })).body);
    expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA" });
  });
});

suite("live wallboard and agent desktop (simulated)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let tid = "";
  // Signed-in clients shared by the tests below (sign-in is rate limited to 10 a minute).
  let alice: ReturnType<typeof client>;
  let rootC: ReturnType<typeof client>;

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi, { simulate: true });
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    await root.login(creds.email, creds.password);
    tid = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [e, n] of [["1001", "Alice"], ["1002", "Bob"], ["1003", "Cara"], ["1004", "Dev"]]) {
      await root.post(`/tenants/${tid}/extensions`, { extension: e, display_name: n });
    }
    const ext = (await root.get(`/tenants/${tid}/extensions`)).body.items[0];
    await root.post(`/tenants/${tid}/users`, { email: "alice@acme.test", display_name: "Alice", roles: ["agent"], sip_subscriber_id: ext.id, password: "Agent-One-Passw0rd!" });
    alice = client(h.app);
    await alice.login("alice@acme.test", "Agent-One-Passw0rd!");
    rootC = root;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("shows an agent colleagues' states, but no queue they do not answer", async () => {
    const s = await alice.get(`/tenants/${tid}/live/snapshot`);
    expect(s.status).toBe(200);
    expect(s.body.agents.map((a: any) => a.extension)).toEqual(["1001", "1002", "1003", "1004"]);
    expect(s.body.queues).toEqual([]);
    for (const c of s.body.calls) expect(c.agent_extension).toBe("1001");
  });

  it("returns a warmed-up snapshot with queues and agents", async () => {
    const c = rootC;
    const s = await c.get(`/tenants/${tid}/live/snapshot`);
    expect(s.status).toBe(200);
    expect(s.body.simulated).toBe(true);
    expect(s.body.agents.map((a: any) => a.extension)).toEqual(["1001", "1002", "1003", "1004"]);
    expect(s.body.queues.reduce((n: number, q: any) => n + q.offered, 0)).toBeGreaterThan(0);
  });

  it("lets an agent change state and only control their own calls", async () => {
    const c = alice;
    const busy = h.live.agent(tid, "1001");
    if (busy?.state === "busy" || busy?.state === "ringing") return; // simulator already gave Alice a call
    const r = await c.post(`/tenants/${tid}/agent/control`, { action: "set_state", state: "away" });
    expect(r.status).toBe(202);
    expect(h.live.agent(tid, "1001")?.state).toBe("away");
    expect((await c.post(`/tenants/${tid}/agent/control`, { action: "set_state", state: "away", extension: "1002" })).status).toBe(403);
  });

  it("gives the softphone login only for the caller's own extension, never cached", async () => {
    const c = alice;
    const r = await c.get(`/tenants/${tid}/agent/sip`);
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const db = (await dbi.admin.query("SELECT ha1 FROM sip_subscribers WHERE username = '1001' AND domain = 'acme.test'")).rows[0];
    expect(r.body).toMatchObject({ extension: "1001", sip_domain: "acme.test", ha1: String(db.ha1).trim() });
    expect(r.body.password).toBeUndefined();
    // The media relay is offered only when one is set up, with a login of its own for each person.
    expect(r.body).not.toHaveProperty("ice_servers");
    h.cfg.turn = { urls: ["turn:relay.test:3478"], secret: "test-relay-secret" };
    try {
      const [ice] = (await c.get(`/tenants/${tid}/agent/sip`)).body.ice_servers;
      expect(ice.urls).toEqual(["turn:relay.test:3478"]);
      expect(ice.username).toMatch(/^\d{10}:[0-9a-f-]{36}$/);
      expect(JSON.stringify(ice)).not.toContain("test-relay-secret");
    } finally {
      h.cfg.turn = null;
    }
    // A platform admin with no extension of their own gets nothing, even in this tenant.
    const root = rootC;
    expect((await root.get(`/tenants/${tid}/agent/sip`)).status).toBe(422);
    // Signed-out callers get nothing.
    expect((await client(h.app).get(`/tenants/${tid}/agent/sip`)).status).toBe(401);
  });

  it("proxies tenant calls to a service with a token minted for the user", async () => {
    const seen: Array<{ method: string; url: string; auth: string; body: string; ctype: string }> = [];
    const fake: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body, ctype: String(req.headers["content-type"] ?? "") });
        if (req.url === "/healthz") return res.writeHead(200).end("{}");
        res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json", "x-internal": "secret" });
        res.end(JSON.stringify({ items: [{ id: "q1", name: "sales" }], next_cursor: null }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const port = (fake.address() as { port: number }).port;
    process.env.ACD_URL = `http://127.0.0.1:${port}`;
    delete process.env.IVR_STUDIO_URL;
    try {
      const c = alice;
      const r = await c.get(`/svc/acd/tenants/${tid}/queues?limit=5`);
      expect(r.status).toBe(200);
      expect(r.body.items[0].name).toBe("sales");
      expect(r.headers["x-internal"]).toBeUndefined();
      const last = seen.at(-1)!;
      expect(last.url).toBe(`/api/v1/tenants/${tid}/queues?limit=5`);
      const { payload } = await jwtVerify(last.auth.replace("Bearer ", ""), createLocalJWKSet(h.issuer.jwks() as any), { issuer: "zenconnect", audience: "acd" });
      expect(payload).toMatchObject({ tid, roles: ["agent"], ext: "1001" });

      const p = await c.post(`/svc/acd/tenants/${tid}/skills`, { name: "lang_ar" });
      expect(p.status).toBe(201);
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ name: "lang_ar" });
      // A DELETE that says JSON but sends nothing (curl -H 'Content-Type: application/json') has no body.
      const empty = await h.app.inject({ method: "DELETE", url: `/api/v1/svc/acd/tenants/${tid}/skills/s1`, headers: { ...alice.headers(), "content-type": "application/json" } });
      expect(empty.statusCode).toBe(200);
      expect(seen.at(-1)).toMatchObject({ method: "DELETE", body: "" });
      const broken = await h.app.inject({ method: "POST", url: `/api/v1/svc/acd/tenants/${tid}/skills`, headers: { ...alice.headers(), "content-type": "application/json" }, payload: "{nope" });
      expect(broken.statusCode).toBe(400);
      // CSRF header is still required through the proxy.
      expect((await c.post(`/svc/acd/tenants/${tid}/skills`, { name: "x" }, { "x-requested-with": "" })).status).toBe(403);

      // Another tenant, a tenant-less path, traversal, unknown and missing services.
      expect((await c.get(`/svc/acd/tenants/00000000-0000-4000-8000-000000000000/queues`)).status).toBe(404);
      expect((await c.get(`/svc/acd/admin/everything`)).status).toBe(403);
      expect([403, 404]).toContain((await c.get(`/svc/acd/tenants/${tid}/../../healthz`)).status);
      expect([403, 404]).toContain((await c.get(`/svc/acd/tenants/${tid}/%2e%2e/%2e%2e/healthz`)).status);
      expect((await c.get(`/svc/acd/tenants/${tid}/queues%3Fx=1`)).status).toBe(404);
      expect(seen.some((x) => x.url.includes("healthz") && x.auth !== "undefined")).toBe(false);
      expect((await c.get(`/svc/nope/tenants/${tid}/x`)).status).toBe(404);
      const missing = await c.get(`/svc/ivr-studio/tenants/${tid}/flows`);
      expect(missing.status).toBe(503);
      expect(missing.body.code).toBe("service_not_installed");
      expect((await client(h.app).get(`/svc/acd/tenants/${tid}/queues`)).status).toBe(401);

      const list = await c.get(`/services`);
      expect(list.body.items).toEqual(expect.arrayContaining([{ name: "acd", available: true }, { name: "ivr-studio", available: false }]));
    } finally {
      delete process.env.ACD_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("streams collab's live events and passes file uploads through as bytes", async () => {
    const seen: Array<{ url: string; auth: string; ctype: string; body: Buffer }> = [];
    const fake: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen.push({ url: req.url!, auth: String(req.headers.authorization), ctype: String(req.headers["content-type"] ?? ""), body: Buffer.concat(chunks) });
        if (req.url!.includes("/stream")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "hello", data: { connection_id: "c1" } })}\n\n`);
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ type: "presence.changed", data: { user_id: "u" } })}\n\n`);
            res.end();
          }, 30);
          return;
        }
        if (req.url!.includes("/files")) {
          res.writeHead(201, { "content-type": "application/json" });
          return res.end(JSON.stringify({ size: Buffer.concat(chunks).length }));
        }
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.COLLAB_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const c = alice;
      const r = await c.get(`/svc/collab/tenants/${tid}/stream?client=web`);
      expect(r.status).toBe(200);
      expect(String(r.headers["content-type"])).toContain("text/event-stream");
      const text = Buffer.from(r.body as Buffer).toString("utf8");
      expect(text).toContain('"type":"hello"');
      expect(text).toContain('"type":"presence.changed"');
      const last = seen.at(-1)!;
      expect(last.url).toBe(`/api/v1/tenants/${tid}/stream?client=web`);
      const { payload } = await jwtVerify(last.auth.replace("Bearer ", ""), createLocalJWKSet(h.issuer.jwks() as any), { issuer: "zenconnect", audience: "collab" });
      expect(payload).toMatchObject({ tid, sub: expect.any(String) });

      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
      const up = await c.post(`/svc/collab/tenants/${tid}/conversations/00000000-0000-4000-8000-000000000001/files?filename=a.png`, png, { "content-type": "image/png" });
      expect(up.status).toBe(201);
      expect(seen.at(-1)!.ctype).toBe("image/png");
      expect(seen.at(-1)!.body.equals(png)).toBe(true);
      // Signed-out callers and other tenants get no stream.
      expect((await client(h.app).get(`/svc/collab/tenants/${tid}/stream`)).status).toBe(401);
      expect((await c.get(`/svc/collab/tenants/00000000-0000-4000-8000-000000000000/stream`)).status).toBe(404);
    } finally {
      delete process.env.COLLAB_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("lists running preview campaigns to agents, asking the dialer as itself", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const fake: Server = createServer((req, res) => {
      seen.push({ url: req.url!, auth: String(req.headers.authorization) });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        items: [
          { id: "c1", name: "renewals", mode: "preview", status: "running", preview_seconds: 30, dispositions: [{ code: "success", label: "Sale" }], caller_id_number: "+97142345600", pacing: { x: 1 } },
          { id: "c2", name: "blast", mode: "predictive", status: "running" },
        ],
        next_cursor: null,
      }));
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.DIALER_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const r = await alice.get(`/tenants/${tid}/agent/preview_campaigns`);
      expect(r.status).toBe(200);
      expect(r.body.items).toEqual([{ id: "c1", name: "renewals", description: null, queue_number: null, preview_seconds: 30, preview_auto_dial: false, dispositions: [{ code: "success", label: "Sale" }] }]);
      expect(seen[0]!.url).toBe(`/api/v1/tenants/${tid}/campaigns?status=running&limit=200`);
      const { payload } = await jwtVerify(seen[0]!.auth.replace("Bearer ", ""), createLocalJWKSet(h.issuer.jwks() as any), { issuer: "zenconnect", audience: "dialer" });
      expect(payload).toMatchObject({ sub: "service:web-admin", tid, roles: [], act: { sub: expect.any(String) } });
      expect((await alice.get(`/tenants/00000000-0000-4000-8000-000000000000/agent/preview_campaigns`)).status).toBe(404);
    } finally {
      delete process.env.DIALER_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("serves a service's own UI same-origin, framable only by the console", async () => {
    const fake: Server = createServer((req, res) => {
      const seen = req.url!;
      if (seen === "/healthz") return res.writeHead(200).end("{}");
      if (seen === "/studio/index.html") return res.writeHead(200, { "content-type": "text/html" }).end('<html><head><script type="module" src="app.js"></script></head></html>');
      if (seen === "/studio/app.js") return res.writeHead(200).end("console.log(1)");
      if (seen.endsWith("/reject")) return res.writeHead(401, { "content-type": "application/json" }).end("{}");
      if (seen.startsWith("/api/v1/tenants/")) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: seen }));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.IVR_STUDIO_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const c = alice;
      const page = await c.get("/svc-ui/ivr-studio/index.html");
      expect(page.status).toBe(200);
      expect(page.headers["x-frame-options"]).toBe("SAMEORIGIN");
      expect(String(page.headers["content-security-policy"])).toContain("frame-ancestors 'self'");
      expect(String(page.body)).toContain('<script src="zc-console.js"></script>');
      const cfg = await c.get("/svc-ui/ivr-studio/zc-console.js");
      expect(String(cfg.body)).toBe('window.ZC_IVR_API_BASE = "/api/v1/svc/ivr-studio";\n');
      expect((await c.get("/svc-ui/ivr-studio/app.js")).status).toBe(200);
      // Only the listed files, only services with a UI, only for signed-in users.
      expect((await c.get("/svc-ui/ivr-studio/secret.json")).status).toBe(404);
      expect((await c.get("/svc-ui/acd/index.html")).status).toBe(404);
      expect((await client(h.app).get("/svc-ui/ivr-studio/index.html")).status).toBe(401);
      // The rest of the console still refuses to be framed.
      expect((await c.get("/auth/me")).headers["x-frame-options"]).toBe("DENY");
      // The UI's own API form (<base>/api/v1/tenants/...) goes through the same proxy rules.
      const r = await c.get(`/svc/ivr-studio/api/v1/tenants/${tid}/ivr/flows`);
      expect(r.body.url).toBe(`/api/v1/tenants/${tid}/ivr/flows`);
      // A service rejecting the console's token is a 502, never a 401 that would sign the user out.
      const rej = await c.get(`/svc/ivr-studio/tenants/${tid}/ivr/reject`);
      expect(rej.status).toBe(502);
      expect(rej.body.code).toBe("service_auth_failed");
      expect((await c.get(`/svc/ivr-studio/api/v1/tenants/00000000-0000-4000-8000-000000000000/ivr/flows`)).status).toBe(404);
    } finally {
      delete process.env.IVR_STUDIO_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("adds a short AI gateway service token to report questions, for supervisors only", async () => {
    const seen: Array<{ url: string; gw?: string }> = [];
    const fake: Server = createServer((req, res) => {
      if (req.url === "/healthz") return res.writeHead(200).end("{}");
      seen.push({ url: req.url!, gw: req.headers["x-ai-gateway-token"] as string | undefined });
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end('{"status":"answered"}'));
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.REPORTING_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const ask = `/svc/reporting/tenants/${tid}/reporting/analytics/ask`;
            // An agent's request goes through (reporting refuses it) but carries no gateway token, even if it sends one.
      await alice.post(ask, { question: "calls today?" }, { "x-requested-with": "zenconnect", "x-ai-gateway-token": "forged" });
      expect(seen.at(-1)!.gw).toBeUndefined();
      const root = rootC;
      await root.post(ask, { question: "calls today?" });
      const gw = seen.at(-1)!.gw!;
      const { payload } = await jwtVerify(gw, createLocalJWKSet(h.issuer.jwks() as any), { issuer: "zenconnect", audience: "ai-gateway" });
      expect(payload).toMatchObject({ sub: "service:reporting", tid, roles: [] });
      expect((payload as any).act.sub).toBeTruthy();
      expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(60);
      // Other reporting paths never get one.
      await root.get(`/svc/reporting/tenants/${tid}/reporting/standard`);
      expect(seen.at(-1)!.gw).toBeUndefined();
    } finally {
      delete process.env.REPORTING_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("lets only platform admins reach the AI gateway's site settings, and marks them in tenant calls", async () => {
    const seen: Array<{ method: string; url: string; auth: string }> = [];
    const fake: Server = createServer((req, res) => {
      if (req.url === "/healthz") return res.writeHead(200).end("{}");
      seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization) });
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end('{"items":[]}'));
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.AI_GATEWAY_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    const claims = async () => {
      const tok = seen.at(-1)!.auth.replace(/^Bearer /, "");
      return (await jwtVerify(tok, createLocalJWKSet(h.issuer.jwks() as any), { issuer: "zenconnect", audience: "ai-gateway" })).payload as any;
    };
    try {
      const root = rootC;
      expect((await root.get("/svc/ai-gateway/ai/platform/credentials")).status).toBe(200);
      expect(seen.at(-1)!.url).toBe("/api/v1/ai/platform/credentials");
      expect(await claims()).toMatchObject({ roles: ["platform_admin"] });
      expect((await root.post("/svc/ai-gateway/ai/platform/credentials", { name: "Site", provider: "openrouter", api_key: "k" })).status).toBe(200);
      expect(seen.at(-1)!.method).toBe("POST");
      // A platform admin acting in a tenant is marked as such for the gateway.
      await root.get(`/svc/ai-gateway/tenants/${tid}/ai/settings`);
      expect((await claims()).roles).toEqual(expect.arrayContaining(["platform_admin", "tenant_admin"]));
      // Tenant users: their own roles only, and no site paths.
      const n = seen.length;
      expect((await alice.get("/svc/ai-gateway/ai/platform/credentials")).status).toBe(403);
      expect((await alice.post("/svc/ai-gateway/ai/platform/settings", { tasks: {} })).status).toBe(403);
      expect(seen.length).toBe(n);
      await alice.get(`/svc/ai-gateway/tenants/${tid}/ai/settings`);
      expect((await claims()).roles).toEqual(["agent"]);
      // The catalog is readable by anyone signed in, read-only.
      expect((await alice.get("/svc/ai-gateway/ai/catalog")).status).toBe(200);
      expect((await alice.post("/svc/ai-gateway/ai/catalog", {})).status).toBe(403);
    } finally {
      delete process.env.AI_GATEWAY_URL;
      await new Promise((r) => fake.close(r));
    }
  });

  it("plays recordings only to the right people, from the tenant's own folder, with ranges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-rec-"));
    const fsDir = "/var/lib/freeswitch/recordings";
    mkdirSync(join(dir, "acme.test", "20261203"), { recursive: true });
    mkdirSync(join(dir, "other.test", "20261203"), { recursive: true });
    const wav = Buffer.concat([Buffer.from("RIFF0000WAVE"), Buffer.alloc(988, 7)]);
    writeFileSync(join(dir, "acme.test", "20261203", "a.wav"), wav);
    writeFileSync(join(dir, "other.test", "20261203", "b.wav"), wav);
    // Two ways out of the tenant's folder: a symlinked file, and a linked folder (a junction on Windows).
    const fileLink = linkFile(join(dir, "other.test", "20261203", "b.wav"), join(dir, "acme.test", "20261203", "link.wav"));
    linkDir(join(dir, "other.test", "20261203"), join(dir, "acme.test", "linked"));
    const cdr = async (path: string | null, from: string, to: string) =>
      (await dbi.admin.query(
        `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, end_stamp, duration, billsec, recording_path)
         VALUES ($1, gen_random_uuid(), $2, $3, now(), now(), 10, 8, $4) RETURNING id::text`,
        [tid, from, to, path],
      )).rows[0].id as string;
    const own = await cdr(`${fsDir}/acme.test/20261203/a.wav`, "+97150000", "1001");
    const others = await cdr(`${fsDir}/acme.test/20261203/a.wav`, "+97150000", "1002");
    const foreign = await cdr(`${fsDir}/other.test/20261203/b.wav`, "+97150000", "1001");
    const link = await cdr(`${fsDir}/acme.test/20261203/link.wav`, "+97150000", "1001");
    const dirLink = await cdr(`${fsDir}/acme.test/linked/b.wav`, "+97150000", "1001");
    const escape = await cdr(`${fsDir}/acme.test/../other.test/20261203/b.wav`, "+97150000", "1001");
    const none = await cdr(null, "+97150000", "1001");
    const url = (id: string) => `/tenants/${tid}/cdrs/${id}/recording`;
    
    h.cfg.recordingsDir = null;
    expect((await alice.get(url(own))).body.code).toBe("recordings_unavailable");
    h.cfg.recordingsDir = dir;
    try {
      const full = await alice.get(url(own));
      expect(full.status).toBe(200);
      expect(full.headers["content-type"]).toBe("audio/wav");
      expect(full.headers["cache-control"]).toBe("private, no-store");
      expect(Buffer.compare(full.body, wav)).toBe(0);
      const part = await alice.get(url(own), { range: "bytes=100-199" });
      expect(part.status).toBe(206);
      expect(part.headers["content-range"]).toBe(`bytes 100-199/${wav.length}`);
      expect(part.body.length).toBe(100);
      expect((await alice.get(url(own), { range: "bytes=5000-" })).status).toBe(416);

      // An agent hears only calls their extension was on.
      expect((await alice.get(url(others))).status).toBe(403);
      // Files outside the tenant's own folder are refused, including through a symlink or "..".
      for (const id of [foreign, dirLink, escape, ...(fileLink ? [link] : [])]) expect((await alice.get(url(id))).body.code).toBe("recording_missing");
      expect((await alice.get(url(none))).body.code).toBe("not_recorded");
      expect((await alice.get(url("999999"))).status).toBe(404);
      expect((await alice.get(`/tenants/${tid}/cdrs/abc/recording`)).status).toBe(404);
      expect((await client(h.app).get(url(own))).status).toBe(401);

      // Encrypted by the recordings service (docs/adr/0167): the same audio, ranges and rules; without the key, a clear answer.
      const v = JSON.parse(readFileSync(new URL("../../../recordings/internal/recfile/testdata/vector.json", import.meta.url), "utf8"));
      const audio = Buffer.from("ZenConnect recording. ".repeat(4000));
      mkdirSync(join(dir, "acme.test", "20261222"), { recursive: true });
      writeFileSync(join(dir, v.Rel), Buffer.from(v.File, "base64"));
      const enc = await cdr(`${fsDir}/${v.Rel}`, "+97150000", "1001");
      expect((await alice.get(url(enc))).body.code).toBe("recording_locked");
      h.cfg.recordingKeys = parseKeyRing(v.Keys, "RECORDING_KEYS");
      const whole = await alice.get(url(enc));
      expect([whole.status, whole.headers["content-length"]]).toEqual([200, String(audio.length)]);
      expect(Buffer.compare(whole.body, audio)).toBe(0);
      const mid = await alice.get(url(enc), { range: "bytes=65500-65599" });
      expect([mid.status, mid.headers["content-range"]]).toEqual([206, `bytes 65500-65599/${audio.length}`]);
      expect(Buffer.compare(mid.body, audio.subarray(65_500, 65_600))).toBe(0);
      expect((await alice.get(url(enc), { range: `bytes=${audio.length}-` })).status).toBe(416);
      writeFileSync(join(dir, v.Rel), Buffer.from(v.File, "base64").subarray(0, 5000));
      expect((await alice.get(url(enc))).body.code).toBe("recording_damaged");

      // A supervisor-level user (the platform admin here) hears any call in the tenant.
      const root = rootC;
      expect((await root.get(url(others))).status).toBe(200);
      const log = await dbi.admin.query("SELECT action, target FROM audit_log WHERE tenant_id = $1 AND action LIKE 'recording.%'", [tid]);
      expect(log.rows).toEqual(expect.arrayContaining([{ action: "recording.played", target: `cdr:${own}` }, { action: "recording.played", target: `cdr:${others}` }]));
      // Ranged follow-up requests are not logged again.
      expect(log.rows.filter((r: any) => r.target === `cdr:${own}`)).toHaveLength(1);

      // The same file by call id (screens that start from a transcript or a QA evaluation).
      const uuidOf = async (id: string) => (await dbi.admin.query("SELECT call_uuid::text FROM cdrs WHERE id = $1", [id])).rows[0].call_uuid as string;
      const byCall = (u: string) => `/tenants/${tid}/calls/${u}/recording`;
      const ownCall = await alice.get(byCall(await uuidOf(own)));
      expect(ownCall.status).toBe(200);
      expect(Buffer.compare(ownCall.body, wav)).toBe(0);
      expect((await alice.get(byCall(await uuidOf(others)))).status).toBe(403);
      expect((await alice.get(byCall(await uuidOf(none)))).body.code).toBe("not_recorded");
      expect((await alice.get(byCall(await uuidOf(foreign)))).body.code).toBe("recording_missing");
      expect((await alice.get(byCall("00000000-0000-4000-8000-000000000000"))).status).toBe(404);
      expect((await alice.get(byCall("not-a-uuid"))).status).toBe(404);
      const restrict = (v: boolean) => dbi.admin.query(
        "UPDATE web_users SET recording_playback_allowed=$1 WHERE tenant_id=$2 AND email='alice@acme.test'", [v, tid]);
      await restrict(false);
      try {
        expect((await alice.get(url(own), { range: "bytes=0-99" })).status).toBe(403);
        expect((await alice.get(byCall(await uuidOf(own)) + "?download=1")).status).toBe(403);
        expect((await root.get(url(own))).status).toBe(200);
      } finally {
        await restrict(true);
      }
    } finally {
      h.cfg.recordingsDir = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates click-to-call and reports a missing phone system", async () => {
    const c = alice;
    expect((await c.post(`/tenants/${tid}/agent/dial`, { to: "call me; rm -rf" })).status).toBe(422);
    const r = await c.post(`/tenants/${tid}/agent/dial`, { to: "+971501234567" });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("phone_system_unavailable");
  });
});
