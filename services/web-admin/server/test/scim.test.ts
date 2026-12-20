import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

type Json = Record<string, any>;
const suite = ADMIN_URL ? describe : describe.skip;
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

/**
 * Directory sync over SCIM 2.0 (P6-05, migration 117, ADR 0035 s13), driven the way Microsoft Entra ID does it:
 * match by userName first, create, PATCH with capitalised ops and "False" strings, groups with members, deprovision.
 */
suite("directory sync (SCIM 2.0)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let key = "";
  let readKey = "";
  let globexKey = "";
  let admin: ReturnType<typeof client>;
  const PW = "Scim-Passw0rd-Long!";

  const scim = async (k: string | null, method: string, path: string, body?: unknown) => {
    const res = await h.app.inject({
      method: method as any, url: `/api/public/scim/v2${path}`,
      headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), ...(body !== undefined ? { "content-type": "application/scim+json" } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, type: String(res.headers["content-type"] ?? "") };
  };
  const user = (userName: string, extra: Json = {}) => ({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName, active: true, externalId: `ext-${userName}`,
    displayName: userName.split("@")[0], emails: [{ primary: true, type: "work", value: userName }], ...extra,
  });
  const roles = async (email: string) => (await dbi.admin.query("SELECT roles, disabled FROM web_users WHERE email = $1", [email])).rows[0];

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, r] of [
      [acme, "admin@acme.test", ["tenant_admin"]], [acme, "old@acme.test", ["supervisor"]], [acme, "aud@acme.test", ["auditor"]],
      [globex, "admin@globex.test", ["tenant_admin"]],
    ] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email, roles: r, password: PW })).status).toBe(201);
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
    key = (await admin.post(`/tenants/${acme}/api-keys`, { name: "Entra ID", scopes: ["directory:write"] })).body.key;
    readKey = (await admin.post(`/tenants/${acme}/api-keys`, { name: "Callbacks", scopes: ["callbacks:read"] })).body.key;
    const g = client(h.app);
    expect((await g.login("admin@globex.test", PW)).status).toBe(200);
    globexKey = (await g.post(`/tenants/${globex}/api-keys`, { name: "Entra ID", scopes: ["directory:write"] })).body.key;
    expect(key && readKey && globexKey).toBeTruthy();
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("needs an API key with directory:write and answers in SCIM's format", async () => {
    const none = await scim(null, "GET", "/Users");
    expect(none.status).toBe(401);
    const wrong = await scim(readKey, "GET", "/Users");
    expect(wrong.status).toBe(403);
    expect(wrong.type).toMatch(/application\/scim\+json/);
    expect(wrong.body).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "403" });
    const cfg = await scim(key, "GET", "/ServiceProviderConfig");
    expect(cfg.status).toBe(200);
    expect(cfg.body.patch.supported).toBe(true);
    expect((await scim(key, "GET", "/Users?filter=title%20co%20%22x%22")).body.scimType).toBe("invalidFilter");
  });

  it("creates people after matching by userName, and lists only the directory's people", async () => {
    const miss = await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "lena@acme.test"')}`);
    expect(miss.body).toMatchObject({ totalResults: 0, Resources: [] });
    const c = await scim(key, "POST", "/Users", user("lena@acme.test", { name: { givenName: "Lena", familyName: "Brooks" }, displayName: "Lena Brooks" }));
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ userName: "lena@acme.test", externalId: "ext-lena@acme.test", displayName: "Lena Brooks", active: true,
      name: { givenName: "Lena", familyName: "Brooks" }, emails: [{ value: "lena@acme.test", primary: true }] });
    expect(await roles("lena@acme.test")).toMatchObject({ roles: ["agent"], disabled: false });
    expect((await scim(key, "POST", "/Users", user("lena@acme.test"))).status).toBe(409);
    const hit = await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "LENA@acme.test"')}`);
    expect(hit.body.totalResults).toBe(1);
    expect((await scim(key, "GET", `/Users?filter=${encodeURIComponent('externalId eq "ext-lena@acme.test"')}`)).body.Resources[0].id).toBe(c.body.id);
    // The plain list holds the directory's people only, not the company's other accounts.
    expect((await scim(key, "GET", "/Users")).body.Resources.map((u: Json) => u.userName)).toEqual(["lena@acme.test"]);
    // Another company's key sees none of them.
    expect((await scim(globexKey, "GET", `/Users/${c.body.id}`)).status).toBe(404);
    const audit = await dbi.admin.query("SELECT action, actor_user_id FROM audit_log WHERE action LIKE 'directory.%'");
    expect(audit.rows).toEqual([{ action: "directory.user_created", actor_user_id: null }]);
  });

  it("takes over a person who already exists with that e-mail at the directory's first change", async () => {
    const found = await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "old@acme.test"')}`);
    expect(found.body.totalResults).toBe(1);
    const id = found.body.Resources[0].id;
    const p = await scim(key, "PATCH", `/Users/${id}`, { schemas: [PATCH], Operations: [
      { op: "Add", path: "externalId", value: "ext-old" }, { op: "Replace", path: "displayName", value: "Omar Old" },
    ] });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ externalId: "ext-old", displayName: "Omar Old" });
    expect((await roles("old@acme.test")).roles).toEqual(["supervisor"]); // roles stay: groups do not set roles yet
    expect((await dbi.admin.query("SELECT 1 FROM audit_log WHERE action = 'directory.user_taken_over'")).rowCount).toBe(1);
  });

  it("disables a person with Entra ID's string booleans and signs them out", async () => {
    const id = (await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "lena@acme.test"')}`)).body.Resources[0].id;
    const lena = client(h.app);
    await dbi.admin.query("UPDATE web_users SET password_hash = (SELECT password_hash FROM web_users WHERE email = 'aud@acme.test') WHERE id = $1", [id]);
    expect((await lena.login("lena@acme.test", PW)).status).toBe(200);
    expect((await lena.get("/auth/me")).status).toBe(200);
    const off = await scim(key, "PATCH", `/Users/${id}`, { schemas: [PATCH], Operations: [{ op: "Replace", path: "active", value: "False" }] });
    expect(off.status).toBe(200);
    expect(off.body.active).toBe(false);
    expect((await lena.get("/auth/me")).status).toBe(401);
    expect((await client(h.app).login("lena@acme.test", PW)).status).not.toBe(200);
    const on = await scim(key, "PATCH", `/Users/${id}`, { schemas: [PATCH], Operations: [{ op: "replace", value: { active: true } }] });
    expect(on.body.active).toBe(true);
    expect((await scim(key, "PATCH", `/Users/${id}`, { schemas: [PATCH], Operations: [{ op: "Replace", path: "active", value: "maybe" }] })).status).toBe(400);
  });

  it("lets groups set roles once the company allows it, and never demotes the last administrator", async () => {
    const lena = (await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "lena@acme.test"')}`)).body.Resources[0].id;
    const adminId = (await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "admin@acme.test"')}`)).body.Resources[0].id;
    const sup = await scim(key, "POST", "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "ZC Supervisors", externalId: "g-sup",
      members: [{ value: lena }] });
    expect(sup.status).toBe(201);
    expect(sup.body.members.map((m: Json) => m.value)).toEqual([lena]);
    expect((await roles("lena@acme.test")).roles).toEqual(["agent"]); // rules off: nothing changes

    // Only administrators set the rules; auditors read them.
    const aud = client(h.app);
    expect((await aud.login("aud@acme.test", PW)).status).toBe(200);
    const ag = await aud.get(`/tenants/${acme}/directory-sync`);
    expect(ag.status, JSON.stringify(ag.body)).toBe(200);
    expect((await aud.put(`/tenants/${acme}/directory-sync`, { manage_roles: true, role_map: [], default_roles: ["agent"] })).status).toBe(403);
    expect((await admin.put(`/tenants/${acme}/directory-sync`, { manage_roles: true, role_map: [{ group: "x", roles: ["owner"] }], default_roles: ["agent"] })).status).toBe(422);
    const put = await admin.put(`/tenants/${acme}/directory-sync`, {
      manage_roles: true, default_roles: ["agent"],
      role_map: [{ group: "zc supervisors", roles: ["supervisor", "agent"] }, { group: "g-admins", roles: ["tenant_admin"] }],
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ manage_roles: true, people: 2, keys_with_scope: 1, scim_path: "/api/public/scim/v2" });
    // The rules apply at once to everyone the directory manages: Lena by her group, the taken-over supervisor
    // (in no group) gets the default roles.
    expect((await roles("lena@acme.test")).roles).toEqual(["supervisor", "agent"]);
    expect((await roles("old@acme.test")).roles).toEqual(["agent"]);
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'directory.roles_changed' AND actor_user_id IS NOT NULL")).rows[0].n).toBe(2);

    // A member added (Entra ID's form) gets the group's roles; removed, back to the default.
    const adm = await scim(key, "POST", "/Groups", { displayName: "Admins", externalId: "g-admins", members: [] });
    expect((await scim(key, "PATCH", `/Groups/${sup.body.id}`, { schemas: [PATCH], Operations: [{ op: "Add", path: "members", value: [{ value: lena }] }] })).status).toBe(204);
    expect((await roles("lena@acme.test")).roles).toEqual(["supervisor", "agent"]);
    expect((await scim(key, "PATCH", `/Groups/${adm.body.id}`, { schemas: [PATCH], Operations: [{ op: "Add", path: "members", value: [{ value: lena }] }] })).status).toBe(204);
    expect((await roles("lena@acme.test")).roles).toEqual(["tenant_admin", "supervisor", "agent"]);
    expect((await scim(key, "PATCH", `/Groups/${sup.body.id}`, { schemas: [PATCH], Operations: [{ op: "Remove", path: `members[value eq "${lena}"]` }] })).status).toBe(204);
    expect((await roles("lena@acme.test")).roles).toEqual(["tenant_admin"]);
    const g = await scim(key, "GET", `/Groups?filter=${encodeURIComponent('displayName eq "zc supervisors"')}&excludedAttributes=members`);
    expect(g.body.totalResults).toBe(1);
    expect(g.body.Resources[0].members).toBeUndefined();

    // The company's own administrator, taken over by the directory and put in no admin group, keeps tenant_admin
    // while they are the last one... here Lena is an administrator too, so the directory may demote them.
    await scim(key, "PATCH", `/Users/${adminId}`, { schemas: [PATCH], Operations: [{ op: "Replace", path: "externalId", value: "ext-admin" }] });
    await scim(key, "PATCH", `/Groups/${sup.body.id}`, { schemas: [PATCH], Operations: [{ op: "Add", path: "members", value: [{ value: adminId }] }] });
    expect((await roles("admin@acme.test")).roles).toEqual(["supervisor", "agent"]);
    // Now Lena is the last administrator: removing her from Admins keeps her role, and disabling her is refused.
    await scim(key, "PATCH", `/Groups/${adm.body.id}`, { schemas: [PATCH], Operations: [{ op: "Remove", path: "members", value: [{ value: lena }] }] });
    expect((await roles("lena@acme.test")).roles).toEqual(["tenant_admin"]);
    expect((await dbi.admin.query("SELECT 1 FROM audit_log WHERE action = 'directory.roles_kept'")).rowCount).toBe(1);
    const refuse = await scim(key, "PATCH", `/Users/${lena}`, { schemas: [PATCH], Operations: [{ op: "Replace", path: "active", value: "False" }] });
    expect(refuse.status).toBe(409);
    expect((await scim(key, "DELETE", `/Users/${lena}`)).status).toBe(409);
    // Deleting the group works out its members' roles again.
    expect((await scim(key, "DELETE", `/Groups/${sup.body.id}`)).status).toBe(204);
    expect((await roles("admin@acme.test")).roles).toEqual(["agent"]);
    expect((await scim(key, "GET", `/Groups/${sup.body.id}`)).status).toBe(404);
  });

  it("deprovisions with DELETE: disabled, no longer the directory's, audited", async () => {
    const c = await scim(key, "POST", "/Users", user("temp@acme.test"));
    expect(c.status).toBe(201);
    expect((await scim(key, "DELETE", `/Users/${c.body.id}`)).status).toBe(204);
    expect((await roles("temp@acme.test")).disabled).toBe(true);
    expect((await scim(key, "GET", `/Users/${c.body.id}`)).status).toBe(404);
    expect((await scim(key, "GET", `/Users?filter=${encodeURIComponent('userName eq "temp@acme.test"')}`)).body.totalResults).toBe(0);
    // (The first administrator is only an agent now: the directory's groups made it so.)
    const n = await dbi.admin.query("SELECT count(*)::int AS n FROM dir_users WHERE tenant_id = $1", [acme]);
    expect(n.rows[0].n).toBe(3); // lena, old (taken over), admin (taken over)
    const a = await dbi.admin.query("SELECT detail FROM audit_log WHERE action = 'directory.user_removed'");
    expect(a.rows[0].detail.email).toBe("temp@acme.test");
  });

  it("refuses an e-mail another company uses and keeps companies apart", async () => {
    const r = await scim(key, "POST", "/Users", user("admin@globex.test"));
    expect(r.status).toBe(409);
    expect(r.body.scimType).toBe("uniqueness");
    expect((await scim(globexKey, "GET", "/Users")).body.totalResults).toBe(0);
    expect((await scim(globexKey, "GET", "/Groups")).body.totalResults).toBe(0);
  });
});
