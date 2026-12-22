import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

// Plan phase 6: the move-over importer end to end on a throw-away database. Stand-ins for the queue and
// phone menu services write the rows those services would; every export file is synthetic.
const file = (name: string) => ({ name, content: readFileSync(resolve(import.meta.dirname, "fixtures/switchover", name), "utf8") });
const suite = ADMIN_URL ? describe : describe.skip;

suite("moving over from 3CX", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let stub: Server;
  let acme = "";
  let globex = "";
  const PW = "Move-Over-Passw0rd!";
  const who: Record<string, ReturnType<typeof client>> = {};
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let menusDown = false;

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, role] of [[acme, "admin@acme.test", "tenant_admin"], [acme, "sup@acme.test", "supervisor"], [acme, "dev@acme.test", "developer"], [globex, "admin@globex.test", "tenant_admin"]] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email, roles: [role], password: PW })).status).toBe(201);
      who[email] = client(h.app);
      await who[email]!.login(email, PW);
    }
    // Someone who already works here with an extension from the file.
    stub = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d)).on("end", async () => {
        const body = raw ? JSON.parse(raw) : undefined;
        const path = req.url!.replace(`/api/v1/tenants/${acme}/`, "");
        calls.push({ method: req.method!, path, body });
        const send = (status: number, out: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out)); };
        const q = async (sql: string, args: unknown[]) => (await dbi.admin.query(sql, args)).rows[0];
        try {
          if (menusDown && path.startsWith("ivr/")) return send(503, { title: "Not ready" });
          if (path === "agents" && req.method === "GET") return send(200, { items: (await dbi.admin.query("SELECT a.id, s.username AS extension FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id")).rows, next_cursor: null });
          if (path === "agents") return send(201, await q("INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) SELECT tenant_id, id, display_name FROM sip_subscribers WHERE tenant_id = $1 AND username = $2 RETURNING id", [acme, body.extension]));
          if (path === "queues") return send(201, await q("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, $2, $3, $4) RETURNING id", [acme, body.name, body.display_name, body.number]));
          if (path.startsWith("queues/")) return send(200, {});
          if (path === "ivr/flows") return send(201, await q("INSERT INTO ivr_flows (tenant_id, name, created_by) VALUES ($1, $2, 'test') RETURNING id", [acme, body.name]));
          if (path.endsWith("/publish")) return send(200, {});
          if (path.startsWith("ivr/numbers/")) return send(201, await q("INSERT INTO ivr_numbers (tenant_id, number, flow_id, name, created_by, updated_by) VALUES ($1, $2, $3, $4, 'test', 'test') RETURNING id", [acme, path.slice(12), body.flow_id, body.name]));
          send(404, { title: "No such path" });
        } catch (e) { send(409, { code: "conflict", detail: (e as Error).message }); }
      });
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    process.env.ACD_URL = process.env.IVR_STUDIO_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  }, 120_000);
  afterAll(async () => {
    delete process.env.ACD_URL; delete process.env.IVR_STUDIO_URL;
    stub?.close();
    await h?.close();
    await dbi?.drop();
  });

  const base = () => `/tenants/${acme}/switchover`;
  const count = async () => (await dbi.admin.query("SELECT (SELECT count(*) FROM sip_subscribers)::int AS ext, (SELECT count(*) FROM web_users)::int AS users, (SELECT count(*) FROM acd_queues)::int AS queues, (SELECT count(*) FROM ring_groups)::int AS groups, (SELECT count(*) FROM ivr_numbers)::int AS menus")).rows[0];
  let id = "";
  let seen: any;

  it("is for company administrators only", async () => {
    for (const w of ["sup@acme.test", "dev@acme.test", "admin@globex.test"]) {
      expect([403, 404]).toContain((await who[w]!.get(base())).status);
      expect([403, 404]).toContain((await who[w]!.post(base(), { files: [file("3cx-users.csv")] })).status);
    }
  });

  it("previews without creating anything, and keeps no secret", async () => {
    const before = await count();
    const r = await who["admin@acme.test"]!.post(base(), { files: [file("3cx-users.csv"), file("3cx-system.json")] });
    expect(r.status).toBe(201);
    seen = r.body;
    id = seen.id;
    expect(seen).toMatchObject({ vendor: "3cx", status: "ready", checklist: [], results: [] });
    expect(seen.preview.counts).toMatchObject({ person: { create: 6 }, queue: { create: 3 }, group: { create: 1 }, menu: { create: 2 } });
    expect(await count()).toEqual(before);
    expect(calls).toEqual([]);
    const stored = JSON.stringify((await dbi.admin.query("SELECT * FROM system_imports")).rows);
    expect(stored).not.toMatch(/not-read|0000"/);
  });

  it("keeps one company's import away from another", async () => {
    const other = who["admin@globex.test"]!;
    expect((await other.get(`/tenants/${globex}/switchover`)).body.items).toEqual([]);
    expect((await other.get(`/tenants/${globex}/switchover/${id}`)).status).toBe(404);
    expect((await other.post(`/tenants/${globex}/switchover/${id}/apply`, { revision: seen.preview.revision })).status).toBe(404);
  });

  it("takes choices, and refuses items that aren't in the import", async () => {
    const me = who["admin@acme.test"]!;
    const r = await me.patch(`${base()}/${id}`, { items: { "person:12": { include: false }, "queue:800": { number: "8050" } } });
    expect(r.status).toBe(200);
    expect(r.body.preview.items.find((i: any) => i.id === "queue:800").number).toBe("8050");
    expect(r.body.preview.items.find((i: any) => i.id === "menu:810").details).toContain("1: Sales (8050)");
    expect((await me.patch(`${base()}/${id}`, { items: { "person:9999": { include: false } } })).status).toBe(422);
    // the refused change left nothing behind
    seen = (await me.get(`${base()}/${id}`)).body;
    expect(seen.preview.items.find((i: any) => i.id === "person:12").action).toBe("skip");
  });

  it("refuses to create anything when the company changed since the preview", async () => {
    const me = who["admin@acme.test"]!;
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'late', 'Late', '8050')", [acme]);
    const before = await count();
    const r = await me.post(`${base()}/${id}/apply`, { revision: seen.preview.revision });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("preview_changed");
    const again = (await me.get(`${base()}/${id}`)).body;
    const blocked = await me.post(`${base()}/${id}/apply`, { revision: again.preview.revision });
    expect(blocked.body.code).toBe("items_blocked");
    expect(await count()).toEqual(before);
    expect(calls).toEqual([]);
    await me.patch(`${base()}/${id}`, { items: { "queue:800": { number: "" } } });
  });

  it("creates people, queues and groups, and says which menus are missing while their service is down", async () => {
    menusDown = true;
    const me = who["admin@acme.test"]!;
    seen = (await me.get(`${base()}/${id}`)).body;
    const r = await me.post(`${base()}/${id}/apply`, { revision: seen.preview.revision });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("partial");
    expect(r.body.results.filter((x: any) => !x.ok).map((x: any) => x.kind)).toEqual(["menu", "menu"]);
    expect(await count()).toMatchObject({ ext: 5, queues: 4, groups: 1, menus: 0 });
    // first passwords: in this answer, and nowhere else
    expect(r.body.passwords.map((p: any) => p.email).sort()).toEqual(["amal@example.com", "bruno@example.com", "chen@example.com"]);
    expect((await me.get(`${base()}/${id}`)).body.passwords).toBeUndefined();
    const pw = r.body.passwords[1];
    expect(JSON.stringify((await dbi.admin.query("SELECT * FROM system_imports")).rows)).not.toContain(pw.initial_password);
    const bruno = client(h.app);
    expect((await bruno.login(pw.email, pw.initial_password)).status).toBe(200);

    const roles = (await dbi.admin.query("SELECT DISTINCT roles FROM web_users WHERE email LIKE '%@example.com'")).rows;
    expect(roles).toEqual([{ roles: ["agent"] }]); // the file's "system_owner" gives nothing
    const sales = calls.find((c) => c.path === "queues" && c.body.display_name === "Sales")!.body;
    expect(sales).toMatchObject({ number: "8000", strategy: "ring_all", ring_timeout_seconds: 25, max_wait_seconds: 90, recording: "opt_out", supervisor_extensions: ["101"] });
    expect(sales.members).toHaveLength(2);
    const g = (await dbi.admin.query("SELECT g.*, (SELECT array_agg(s.username ORDER BY m.position) FROM ring_group_members m JOIN sip_subscribers s ON s.id = m.subscriber_id WHERE m.ring_group_id = g.id) AS members FROM ring_groups g")).rows[0];
    expect(g).toMatchObject({ number: "600", strategy: "hunt", ring_seconds: 15, members: ["101", "104"], no_answer_dest: { type: "extension", value: "102" } });
    expect(h.events.filter((e) => e.subject === `zc.${acme}.pbx.extension.created`)).toHaveLength(5);
    // unanswered Sales calls go to Amal's voicemail; the night line waits for its menu
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body.overflow.type).sort()).toEqual(["queue", "voicemail"]);
    expect(r.body.results.find((x: any) => x.name === "Night line").detail).toMatch(/Set where unanswered calls go by hand/);
  });

  it("finishes the rest on the next try without making anything twice", async () => {
    menusDown = false;
    calls.length = 0;
    const me = who["admin@acme.test"]!;
    seen = (await me.get(`${base()}/${id}`)).body;
    expect(seen.preview.counts).toMatchObject({ person: { create: 0, exists: 5 }, queue: { create: 0, exists: 3 }, menu: { create: 2 } });
    const r = await me.post(`${base()}/${id}/apply`, { revision: seen.preview.revision });
    expect(r.body).toMatchObject({ status: "done", preview: null, passwords: [] });
    expect(r.body.results.every((x: any) => x.ok)).toBe(true);
    expect(await count()).toMatchObject({ ext: 5, queues: 4, groups: 1, menus: 2 });
    expect(calls.some((c) => c.path === "queues")).toBe(false);
    // once it is done, the copy of the old directory is gone
    expect((await dbi.admin.query("SELECT source FROM system_imports")).rows[0].source).toBeNull();
    expect((await me.post(`${base()}/${id}/apply`, { revision: "x" })).body.code).toBe("import_closed");
  });

  it("gives a move-over checklist whose ticks are kept", async () => {
    const me = who["admin@acme.test"]!;
    const c = (await me.get(`${base()}/${id}`)).body.checklist;
    expect(c.map((s: any) => s.id)).toEqual(["passwords", "roles", "phones", "queues", "menus", "hours", "lines", "numbers", "emergency", "recording", "pilot", "switch"]);
    expect(c.find((s: any) => s.id === "numbers").detail).toContain("+15550100199");
    expect((await me.post(`${base()}/${id}/checklist`, { step: "hours", done: true })).status).toBe(200);
    expect((await me.get(`${base()}/${id}`)).body.checklist.find((s: any) => s.id === "hours").done).toBe(true);
    expect((await me.post(`${base()}/${id}/checklist`, { step: "nope", done: true })).status).toBe(422);
  });

  it("notes who imported what, without names or addresses of the people", async () => {
    const rows = (await dbi.admin.query("SELECT action, detail FROM audit_log WHERE action LIKE 'admin.system_import%' ORDER BY id")).rows;
    expect(rows.map((r) => r.action)).toEqual(["admin.system_import_read", "admin.system_import_applied", "admin.system_import_applied"]);
    expect(JSON.stringify(rows)).not.toContain("example.com");
  });

  it("forgets an import on request, keeping what it created", async () => {
    const me = who["admin@acme.test"]!;
    const before = await count();
    expect((await me.del(`${base()}/${id}`)).status).toBe(204);
    expect((await me.get(`${base()}/${id}`)).status).toBe(404);
    expect(await count()).toEqual(before);
  });

  it("answers a file it can't read with a reason", async () => {
    const r = await who["admin@acme.test"]!.post(base(), { files: [{ name: "old.xml", content: "<Tenant/>" }] });
    expect(r.status).toBe(422);
    expect(r.body.detail).toMatch(/^old.xml: XML files, such as a 3CX backup, can't be read/);
  });
});
