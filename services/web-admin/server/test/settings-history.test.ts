import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

// Settings history (migration 094, P6-13): a console change is recorded with the signed-in user, so the
// System page can say who changed what. The ops service reads cfg_changes; this checks web-admin's side.
suite("settings history records who changed a setting (094)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let rootId = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    rootId = (await dbi.admin.query("SELECT id FROM web_users WHERE email = $1", [creds.email])).rows[0].id;
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("stores the user on the change and nothing for work outside a request", async () => {
    const res = await root.post(`/tenants/${acme}/departments`, { name: "Sales" });
    expect(res.status).toBe(201);
    const rows = (await dbi.admin.query(
      "SELECT op, actor_user, new_row->>'name' AS name FROM cfg_changes WHERE tenant_id = $1 AND table_name = 'departments'", [acme])).rows;
    expect(rows).toEqual([{ op: "insert", actor_user: rootId, name: "Sales" }]);

    // A background transaction (no request) records no user.
    await h.db.tenant(acme, (c) => c.query("UPDATE departments SET name = 'Sales team' WHERE tenant_id = $1", [acme]));
    const bg = (await dbi.admin.query(
      "SELECT actor_user, changed FROM cfg_changes WHERE tenant_id = $1 AND op = 'update' AND table_name = 'departments'", [acme])).rows;
    expect(bg).toEqual([{ actor_user: null, changed: ["name"] }]);
  });
});
