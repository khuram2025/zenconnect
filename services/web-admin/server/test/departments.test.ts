import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("departments, ring groups and paging groups (migrations 033/034)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  const ext: Record<string, string> = {};
  const usr: Record<string, string> = {};
  let sales = "";
  let schedule = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [n, name] of [["1001", "Sara"], ["1002", "Omar"], ["1003", "Lina"], ["1000", "Reception"]]) {
      ext[n!] = (await root.post(`/tenants/${acme}/extensions`, { extension: n, display_name: name })).body.id;
    }
    for (const [n, name] of [["1001", "Sara"], ["1002", "Omar"], ["1003", "Lina"]]) {
      usr[n!] = (await root.post(`/tenants/${acme}/users`, {
        email: `${name!.toLowerCase()}@acme.test`, display_name: name, roles: ["agent"], sip_subscriber_id: ext[n!], password: "Blue-Kettle-81",
      })).body.id;
    }
    // a shared business-hours schedule (018), Sunday-Thursday 08:00-17:00 Riyadh, National Day off
    schedule = (await h.db.tenant(acme, (c) => c.query(
      `INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by)
       VALUES ($1, 'Office', 'Asia/Riyadh', $2, $3, 'test', 'test') RETURNING id`,
      [acme, JSON.stringify([{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }]),
       JSON.stringify([{ name: "National Day", date: "2026-09-23", recurring: "yearly" }])]))).rows[0].id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("creates a department with members, hours and receptionist, and announces it", async () => {
    h.events.length = 0;
    const r = await root.post(`/tenants/${acme}/departments`, {
      name: "Sales", color: "#2563eb", hours_mode: "schedule", schedule_id: schedule, operator_extension: "1000",
      closed_dest: { type: "voicemail", value: "1000" }, holiday_dest: { type: "operator" }, record_calls: true,
      members: [{ user_id: usr["1001"], role: "manager" }, { user_id: usr["1002"] }],
    });
    expect(r.status).toBe(201);
    sales = r.body.id;
    expect(r.body).toMatchObject({ name: "Sales", hours_mode: "schedule", schedule_name: "Office", operator_extension: "1000", record_calls: true });
    expect(r.body.members.map((m: any) => [m.extension, m.role])).toEqual([["1001", "manager"], ["1002", "member"]]);
    expect(r.body.rights.manager).toContain("manage_members");
    expect(r.body.rights.member).toEqual(["view_members", "view_presence"]);
    expect(h.events.find((e) => e.type === "zc.pbx.group.updated")?.data).toMatchObject({ kind: "department", action: "created", id: sales });

    const dup = await root.post(`/tenants/${acme}/departments`, { name: "sales" });
    expect(dup.status).toBe(422);
    const bad = await root.post(`/tenants/${acme}/departments`, { name: "X", hours_mode: "schedule", closed_dest: { type: "operator" }, operator_extension: "9999" });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: any) => e.field).sort()).toEqual(["operator_extension", "schedule_id"]);
  });

  it("supports sub-departments that follow the parent's hours, and refuses loops", async () => {
    const sub = await root.post(`/tenants/${acme}/departments`, { name: "Inside sales", parent_id: sales, hours_mode: "parent" });
    expect(sub.status).toBe(201);
    expect(sub.body.hours_schedule).toBe("Office");
    const loop = await root.patch(`/tenants/${acme}/departments/${sales}`, { parent_id: sub.body.id });
    expect(loop.status).toBe(422);
    const parent = await root.get(`/tenants/${acme}/departments/${sales}`);
    expect(parent.body.sub_departments.map((d: any) => d.name)).toEqual(["Inside sales"]);
    expect((await root.del(`/tenants/${acme}/departments/${sub.body.id}`)).status).toBe(204);
  });

  it("keeps tenants apart", async () => {
    const other = await h.db.tenant(globex, (c) => c.query("SELECT count(*)::int AS n FROM departments"));
    expect(other.rows[0].n).toBe(0);
    expect((await root.get(`/tenants/${globex}/departments/${sales}`)).status).toBe(404);
  });

  it("lets a department manager manage members but not make managers; members only see their own department", async () => {
    const sara = client(h.app);
    expect((await sara.login("sara@acme.test", "Blue-Kettle-81")).status).toBe(200);
    const add = await sara.post(`/tenants/${acme}/departments/${sales}/members`, { user_ids: [usr["1003"]], role: "receptionist" });
    expect(add.status).toBe(200);
    expect(add.body.members.find((m: any) => m.extension === "1003").role).toBe("receptionist");
    expect((await sara.post(`/tenants/${acme}/departments/${sales}/members`, { user_ids: [usr["1003"]], role: "manager" })).status).toBe(403);
    expect((await sara.patch(`/tenants/${acme}/departments/${sales}`, { operator_extension: "1002" })).status).toBe(200);
    expect((await sara.patch(`/tenants/${acme}/departments/${sales}`, { name: "Renamed" })).status).toBe(403);
    expect((await sara.post(`/tenants/${acme}/departments`, { name: "Mine" })).status).toBe(403);

    const omar = client(h.app);
    expect((await omar.login("omar@acme.test", "Blue-Kettle-81")).status).toBe(200);
    expect((await omar.del(`/tenants/${acme}/departments/${sales}/members/${usr["1003"]}`)).status).toBe(403);
    const mine = await omar.get(`/tenants/${acme}/departments/mine`);
    expect(mine.body.items).toHaveLength(1);
    expect(mine.body.items[0]).toMatchObject({ name: "Sales", role: "member", pickup_code: "*8" });
    expect(mine.body.items[0].colleagues.map((c: any) => c.extension).sort()).toEqual(["1001", "1003"]);
    const other = await root.post(`/tenants/${acme}/departments`, { name: "Finance" });
    expect((await omar.get(`/tenants/${acme}/departments/${other.body.id}`)).status).toBe(404);
    expect((await omar.get(`/tenants/${acme}/departments`)).body.items.map((d: any) => d.name)).toEqual(["Sales"]);

    // custom rights: members may not see each other in Finance
    await root.post(`/tenants/${acme}/departments/${other.body.id}/members`, { user_ids: [usr["1002"]] });
    await root.patch(`/tenants/${acme}/departments/${other.body.id}`, { rights: { member: [] } });
    const fin = (await omar.get(`/tenants/${acme}/departments/mine`)).body.items.find((d: any) => d.name === "Finance");
    expect(fin).toMatchObject({ rights: [], colleagues: [] });
    await root.del(`/tenants/${acme}/departments/${other.body.id}`);
  });

  let rg = "";
  it("creates ring groups with ordered members and refuses numbers already in use", async () => {
    const r = await root.post(`/tenants/${acme}/ring-groups`, {
      name: "Sales line", number: "6200", department_id: sales, strategy: "round_robin", ring_seconds: 15, rounds: 2,
      caller_id_prefix: "Sales: ", members: [{ extension_id: ext["1002"] }, { extension_id: ext["1001"] }, { external_number: "+966501234567" }],
      no_answer_dest: { type: "voicemail", value: "1000" },
    });
    expect(r.status).toBe(201);
    rg = r.body.id;
    expect(r.body).toMatchObject({ number: "6200", hours_mode: "department", department_name: "Sales", strategy: "round_robin" });
    expect(r.body.members.map((m: any) => m.extension ?? m.external_number)).toEqual(["1002", "1001", "+966501234567"]);

    // A free 80xx number can belong to a group. A real queue still reserves its own number.
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1,'support','Support','8001')", [acme]);
    const pilot = await root.post(`/tenants/${acme}/ring-groups`, { name: "Pilot", number: "8020" });
    expect(pilot.status).toBe(201);
    expect((await root.del(`/tenants/${acme}/ring-groups/${pilot.body.id}`)).status).toBe(204);
    for (const n of ["1001", "6200", "8001", "3001", "7001"]) {
      const x = await root.post(`/tenants/${acme}/ring-groups`, { name: "X", number: n });
      expect(x.status, n).toBe(422);
    }
    const chk = await root.get(`/tenants/${acme}/group-numbers/check?number=6200`);
    expect(chk.body).toMatchObject({ free: false });
    expect((await root.get(`/tenants/${acme}/group-numbers/check?number=6200&ring_group_id=${rg}`)).body.free).toBe(true);
    // an extension can no longer take the ring group's number
    expect((await root.post(`/tenants/${acme}/extensions`, { extension: "6200", display_name: "Clash" })).status).toBe(422);
    const self = await root.patch(`/tenants/${acme}/ring-groups/${rg}`, { no_answer_dest: { type: "ring_group", value: "6200" } });
    expect(self.status).toBe(422);
  });

  it("previews routing by the department's office hours", async () => {
    // Sunday 2026-12-06 10:00 Riyadh = 07:00Z: open
    const open = await root.get(`/tenants/${acme}/ring-groups/${rg}/preview?at=2026-12-06T07:00:00Z`);
    expect(open.body).toMatchObject({ hours: "open", action: "ring", destination: { type: "voicemail", value: "1000" } });
    // Friday: closed -> department closed rule
    const closed = await root.get(`/tenants/${acme}/ring-groups/${rg}/preview?at=2026-12-04T07:00:00Z`);
    expect(closed.body).toMatchObject({ hours: "closed", destination: { type: "voicemail", value: "1000" } });
    // National Day: holiday -> operator
    const hol = await root.get(`/tenants/${acme}/ring-groups/${rg}/preview?at=2026-09-23T07:00:00Z`);
    expect(hol.body).toMatchObject({ hours: "holiday", destination: { type: "operator" } });
  });

  it("lets a member list but not edit groups; a manager can", async () => {
    const omar = client(h.app);
    await omar.login("omar@acme.test", "Blue-Kettle-81");
    expect((await omar.get(`/tenants/${acme}/ring-groups`)).body.items.map((g: any) => g.number)).toEqual(["6200"]);
    expect((await omar.patch(`/tenants/${acme}/ring-groups/${rg}`, { ring_seconds: 30 })).status).toBe(403);
    const sara = client(h.app);
    await sara.login("sara@acme.test", "Blue-Kettle-81");
    const ok = await sara.patch(`/tenants/${acme}/ring-groups/${rg}`, { ring_seconds: 30, members: [{ extension_id: ext["1001"] }] });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ring_seconds: 30, version: 2 });
    expect(ok.body.members).toHaveLength(1);
  });

  it("creates paging groups and checks who may call them", async () => {
    h.events.length = 0;
    const p = await root.post(`/tenants/${acme}/paging-groups`, {
      name: "Sales floor", number: "6300", department_id: sales, mode: "page", allowed_callers: "department",
      members: [ext["1001"], ext["1002"]],
    });
    expect(p.status).toBe(201);
    expect(p.body.members.map((m: any) => m.extension)).toEqual(["1001", "1002"]);
    expect(h.events.find((e) => e.type === "zc.pbx.group.updated")?.data).toMatchObject({ kind: "paging_group", number: "6300" });
    const bad = await root.post(`/tenants/${acme}/paging-groups`, { name: "Y", number: "6200", allowed_callers: "department" });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: any) => e.field).sort()).toEqual(["allowed_callers", "number"]);
    const list = await root.get(`/tenants/${acme}/paging-groups`);
    expect(list.body.items[0]).toMatchObject({ number: "6300", member_list: "1001, 1002" });
  });

  it("removing a department leaves its groups without one", async () => {
    expect((await root.del(`/tenants/${acme}/departments/${sales}`)).status).toBe(204);
    const g = await root.get(`/tenants/${acme}/ring-groups/${rg}`);
    expect(g.body.department_id).toBeNull();
  });
});
