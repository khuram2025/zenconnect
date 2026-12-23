import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { loadConfig } from "../src/config.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("deployment setting", () => {
  it("defaults to a one-company appliance and refuses unknown values", () => {
    expect(loadConfig({}).deployment).toBe("appliance");
    expect(loadConfig({ ZC_DEPLOYMENT: "multi" }).deployment).toBe("multi");
    expect(loadConfig({ ZC_SITE_COMPANY: " Acme " }).siteCompany).toBe("acme");
    expect(() => loadConfig({ ZC_DEPLOYMENT: "saas" })).toThrow(/appliance/);
  });
});

suite("appliance: one company per install", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  const creds = { email: "root@zc.test", password: "Root-Passw0rd!" };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi, { deployment: "appliance" });
    await bootstrapAdmin(h.db, creds.email, creds.password);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("asks for setup until the company exists, and tells the sign-in page so without a session", async () => {
    const pub = await client(h.app).get("/site");
    expect(pub.status).toBe(200);
    expect(pub.body).toEqual({ deployment: "appliance", company: null, setup_needed: true });
    const me = await root.get("/auth/me");
    expect(me.body.tenants).toEqual([]);
    expect(me.body.site).toEqual({ deployment: "appliance", company_id: null, setup_needed: true });
  });

  it("lets only the system admin run setup", async () => {
    expect((await client(h.app).post("/site/setup", {})).status).toBe(401);
  });

  it("validates setup and checks the admin password", async () => {
    const bad = await root.post("/site/setup", { name: "A", slug: "Bad", sip_domain: "x", admin: { email: "nope", display_name: "", password: "" } });
    expect(bad.status).toBe(422);
    const shortPw = await root.post("/site/setup", { name: "Acme", slug: "acme", sip_domain: "acme.test", admin: { email: "it@acme.test", display_name: "IT", password: "123" } });
    expect(shortPw.status).toBe(422);
    const taken = await root.post("/site/setup", { name: "Acme", slug: "acme", sip_domain: "acme.test", admin: { email: creds.email, display_name: "IT", password: "Harbour-Passw0rd!" } });
    expect(taken.status).toBe(422);
    // Nothing was created by the failed attempts.
    expect((await root.get("/site")).body.setup_needed).toBe(true);
  });

  let acme = "";
  it("creates the company and its admin, and continues signed in as that admin", async () => {
    const c = client(h.app);
    expect((await c.login(creds.email, creds.password)).status).toBe(200);
    const r = await c.post("/site/setup", { name: "Acme Corp", slug: "acme", sip_domain: "acme.test", admin: { email: "IT@acme.test", display_name: "IT Admin", password: "Harbour-Passw0rd!" } });
    expect(r.status).toBe(201);
    acme = r.body.company.id;
    const me = await c.get("/auth/me");
    expect(me.body.user.email).toBe("it@acme.test");
    expect(me.body.user.tenant_id).toBe(acme);
    expect(me.body.user.roles).toEqual(["tenant_admin", "supervisor"]);
    expect(me.body.site).toEqual({ deployment: "appliance", company_id: acme, setup_needed: false });
    expect(h.events.some((e) => e.type.endsWith("tenant.created") && e.data.tenant_id === acme)).toBe(true);
    // The company admin is a normal company account, so it can hold an extension.
    const ext = await c.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "IT Admin", sip_password: "Ext-1001-pw" });
    expect(ext.status).toBe(201);
    expect((await c.patch(`/tenants/${acme}/users/${me.body.user.id}`, { sip_subscriber_id: ext.body.id })).status).toBe(200);
    // Setup runs once.
    expect((await root.post("/site/setup", { name: "Other", slug: "other", sip_domain: "other.test", admin: { email: "x@other.test", display_name: "X", password: "Other-Passw0rd!" } })).status).toBe(409);
  });

  it("refuses a second company", async () => {
    const r = await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("one_company");
  });

  it("greets people on the sign-in page and shows the system admin only this company", async () => {
    expect((await client(h.app).get("/site")).body).toEqual({ deployment: "appliance", company: { name: "Acme Corp", slug: "acme" }, setup_needed: false });
    const me = await root.get("/auth/me");
    expect(me.body.tenants.map((t: any) => t.id)).toEqual([acme]);
    expect(me.body.site.company_id).toBe(acme);
  });

  it("signs in with an extension and no company code, in the browser and in the apps", async () => {
    const c = client(h.app);
    const r = await c.post("/auth/login", { extension: "1001", password: "Harbour-Passw0rd!" });
    expect(r.status).toBe(200);
    expect((await c.get("/auth/me")).body.user.extension).toBe("1001");
    const t = await client(h.app).post("/auth/token", { extension: "1001", password: "Harbour-Passw0rd!", client: "android" });
    expect(t.status).toBe(200);
    expect(t.body.site.company_id).toBe(acme);
    // A company code still works (older apps send one) and a wrong one still fails.
    expect((await client(h.app).post("/auth/login", { extension: "1001", tenant: "acme", password: "Harbour-Passw0rd!" })).status).toBe(200);
    expect((await client(h.app).post("/auth/login", { extension: "1001", tenant: "globex", password: "Harbour-Passw0rd!" })).status).toBe(401);
    expect((await client(h.app).post("/auth/login", { extension: "1001", password: "wrong" })).status).toBe(401);
  });
});

suite("appliance with several companies already in the database", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;

  beforeAll(async () => {
    dbi = await freshDatabase();
    // As on a lab install that was set up before appliance mode: two companies exist.
    await dbi.admin.query("INSERT INTO tenants (slug, name, sip_domain, created_at) VALUES ('acme', 'Acme', 'acme.test', now() - interval '1 day'), ('globex', 'Globex', 'globex.test', now())");
    h = await makeApp(dbi, { deployment: "appliance", siteCompany: "globex" });
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("uses ZC_SITE_COMPANY when set", async () => {
    expect((await client(h.app).get("/site")).body.company.slug).toBe("globex");
  });

  it("falls back to the oldest company", async () => {
    const h2 = await makeApp(dbi, { deployment: "appliance" });
    try {
      expect((await client(h2.app).get("/site")).body.company.slug).toBe("acme");
    } finally {
      await h2.close();
    }
  });

  it("answers multi-company installs with no company", async () => {
    const h3 = await makeApp(dbi, { deployment: "multi" });
    try {
      expect((await client(h3.app).get("/site")).body).toEqual({ deployment: "multi", company: null, setup_needed: false });
    } finally {
      await h3.close();
    }
  });
});
