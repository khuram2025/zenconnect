import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("spoken language of the phone system (migration 158)", () => {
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
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("is English until an administrator changes it, for that company only", async () => {
    expect((await root.get(`/tenants/${acme}/spoken-language`)).body).toEqual({ language: "en" });
    expect((await root.put(`/tenants/${acme}/spoken-language`, { language: "ar" })).body).toEqual({ language: "ar" });
    expect((await root.get(`/tenants/${acme}/spoken-language`)).body).toEqual({ language: "ar" });
    expect((await root.get(`/tenants/${globex}/spoken-language`)).body).toEqual({ language: "en" });
    expect((await root.put(`/tenants/${acme}/spoken-language`, { language: "fr" })).status).toBe(422);
    const log = await dbi.admin.query("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'spoken_language.updated'", [acme]);
    expect(log.rows).toEqual([{ detail: { language: "ar" } }]);
  });

  it("is an administrator's setting", async () => {
    for (const [email, roles, read, write] of [["sup@acme.test", ["supervisor"], 200, 403], ["agent@acme.test", ["agent"], 403, 403]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email, roles, password: "Team-Passw0rd!" })).status).toBe(201);
      const c = client(h.app);
      await c.login(email, "Team-Passw0rd!");
      expect((await c.get(`/tenants/${acme}/spoken-language`)).status).toBe(read);
      expect((await c.put(`/tenants/${acme}/spoken-language`, { language: "en" })).status).toBe(write);
    }
  });

  it("is readable by the provisioner, with each person's language and time zone and nothing more", async () => {
    const c = dbi.admin;
    try {
      await c.query("SET ROLE zen_pbx_provisioner");
      expect((await c.query("SELECT language FROM pbx_spoken_language")).rows).toEqual([{ language: "ar" }]);
      await c.query("SELECT sip_subscriber_id, language, time_zone FROM web_users");
      await expect(c.query("SELECT display_name FROM web_users")).rejects.toThrow(/permission denied/);
    } finally {
      await c.query("RESET ROLE");
    }
  });
});
