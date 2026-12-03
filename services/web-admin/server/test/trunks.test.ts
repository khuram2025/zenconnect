import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { cidrError } from "../src/routes/trunks.js";

describe("trunk carrier address check", () => {
  it("accepts networks and single addresses, refuses host bits and junk", () => {
    expect(cidrError("203.0.113.0/24")).toBeNull();
    expect(cidrError("203.0.113.7")).toBeNull();
    expect(cidrError("2001:db8::/32")).toBeNull();
    expect(cidrError("203.0.113.7/24")).toMatch(/host bits/);
    expect(cidrError("203.0.113.0/33")).toMatch(/prefix/);
    expect(cidrError("carrier.example")).toMatch(/not an IP/);
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("SIP trunks and DID numbers (ADR 0014)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  let trunk = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    await root.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Alice" });
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("creates a registering trunk; the password is stored but never returned", async () => {
    h.events.length = 0;
    const r = await root.post(`/tenants/${acme}/trunks`, {
      name: "Main carrier", host: "sip.carrier.example", username: "acme01", password: "s3cret!",
      caller_id_number: "+97142345678", is_default_outbound: true, outbound_prefix: "9",
    });
    expect(r.status).toBe(201);
    trunk = r.body.id;
    expect(r.body).toMatchObject({ has_password: true, register: true, port: 5060, codecs: ["PCMA", "PCMU"], status: null, did_count: 0 });
    expect(JSON.stringify(r.body)).not.toContain("s3cret");
    expect(h.events.map((e) => [e.subject, e.data])).toEqual([[`zc.${acme}.pbx.trunk.created`, { trunk_id: trunk }]]);
    const pw = await dbi.admin.query("SELECT password FROM sip_trunk_secrets WHERE trunk_id = $1", [trunk]);
    expect(pw.rows[0].password).toBe("s3cret!");
    const a = await dbi.admin.query("SELECT action FROM audit_log WHERE target = $1 ORDER BY id", [`sip_trunk/${trunk}`]);
    expect(a.rows.map((x) => x.action)).toEqual(["pbx.trunk_created", "trunk.secret_set"]);
  });

  it("maps database rules to form fields", async () => {
    const noUser = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example", caller_id_mode: "extension" });
    expect(noUser.status).toBe(422);
    expect(noUser.body.errors).toEqual([expect.objectContaining({ field: "username" })]);
    const ipNoCidr = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example", auth_mode: "ip", caller_id_mode: "passthrough" });
    expect(ipNoCidr.body.errors[0].field).toBe("inbound_cidrs");
    const badCidr = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example", auth_mode: "ip", inbound_cidrs: ["10.0.0.1/8"], caller_id_mode: "passthrough" });
    expect(badCidr.body.errors[0].field).toBe("inbound_cidrs.0");
    const noCid = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example", username: "u" });
    expect(noCid.body.errors[0].field).toBe("caller_id_number");
    const both = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example" });
    expect(both.body.errors.map((e: any) => e.field)).toEqual(["username", "caller_id_number"]);
    const toIp = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { auth_mode: "ip" });
    expect(toIp.body.errors.map((e: any) => e.field)).toEqual(["inbound_cidrs"]);
    const dupName = await root.post(`/tenants/${acme}/trunks`, { name: "Main carrier", host: "b.example", username: "u", caller_id_mode: "extension" });
    expect(dupName.status).toBe(409);
    expect(dupName.body.errors[0].field).toBe("name");
    const dupPrefix = await root.post(`/tenants/${acme}/trunks`, { name: "B", host: "b.example", username: "u", caller_id_mode: "extension", outbound_prefix: "9" });
    expect(dupPrefix.body.errors[0].field).toBe("outbound_prefix");
  });

  it("an IP trunk never registers, and a new default replaces the old one", async () => {
    const r = await root.post(`/tenants/${acme}/trunks`, {
      name: "Backup", host: "203.0.113.10", auth_mode: "ip", register: true, inbound_cidrs: ["203.0.113.0/28"],
      caller_id_mode: "passthrough", is_default_outbound: true,
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ register: false, inbound_cidrs: ["203.0.113.0/28"], is_default_outbound: true, has_password: false });
    const list = (await root.get(`/tenants/${acme}/trunks`)).body.items;
    expect(list.filter((t: any) => t.is_default_outbound).map((t: any) => t.name)).toEqual(["Backup"]);
    const back = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { is_default_outbound: true });
    expect(back.body.is_default_outbound).toBe(true);
    await root.del(`/tenants/${acme}/trunks/${r.body.id}`);
  });

  it("updates fields, clears the password, and shows status written by the PBX", async () => {
    h.events.length = 0;
    const r = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { port: 5080, codecs: ["G722", "PCMA"], password: null });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ port: 5080, codecs: ["G722", "PCMA"], has_password: false });
    expect(h.events.map((e) => e.type)).toEqual(["zc.pbx.trunk.updated"]);
    await dbi.admin.query("INSERT INTO sip_trunk_status (trunk_id, tenant_id, state, last_error) VALUES ($1, $2, 'failed', '403 Forbidden')", [trunk, acme]);
    const g = await root.get(`/tenants/${acme}/trunks/${trunk}`);
    expect(g.body.status).toMatchObject({ state: "failed", last_error: "403 Forbidden" });
  });

  it("routes numbers to real targets; a number belongs to one tenant", async () => {
    h.events.length = 0;
    const r = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345678", trunk_id: trunk, target_type: "extension", target_value: "1001" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ trunk_name: "Main carrier", enabled: true });
    expect(h.events[0]).toMatchObject({ subject: `zc.${acme}.pbx.did.created`, data: { did_id: r.body.id, e164: "+97142345678" } });
    const noExt = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345679", target_type: "voicemail", target_value: "1999" });
    expect(noExt.body.errors[0].field).toBe("target_value");
    const badQ = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345679", target_type: "queue", target_value: "sales" });
    expect(badQ.body.errors[0].field).toBe("target_value");
    const taken = await root.post(`/tenants/${globex}/dids`, { e164: "+97142345678", target_type: "ivr", target_value: "main" });
    expect(taken.status).toBe(409);
    expect(taken.body.errors[0]).toEqual({ field: "e164", message: "This number is already in use on this system" });
    expect((await root.get(`/tenants/${globex}/dids`)).body.items).toEqual([]);
    const moved = await root.patch(`/tenants/${acme}/dids/${r.body.id}`, { target_type: "queue", target_value: "8001" });
    expect(moved.body).toMatchObject({ target_type: "queue", target_value: "8001" });
  });

  it("deleting a trunk keeps its numbers on any trunk", async () => {
    h.events.length = 0;
    expect((await root.del(`/tenants/${acme}/trunks/${trunk}`)).status).toBe(204);
    expect(h.events.map((e) => e.type)).toEqual(["zc.pbx.trunk.deleted"]);
    const dids = (await root.get(`/tenants/${acme}/dids`)).body.items;
    expect(dids).toEqual([expect.objectContaining({ e164: "+97142345678", trunk_id: null, trunk_name: null })]);
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM sip_trunk_secrets")).rows[0].n).toBe(0);
  });

  it("supervisors read, agents are refused", async () => {
    await root.post(`/tenants/${acme}/users`, { email: "sup@acme.test", display_name: "Sup", roles: ["supervisor"], password: "Super-Passw0rd!" });
    const s = client(h.app);
    expect((await s.login("sup@acme.test", "Super-Passw0rd!")).status).toBe(200);
    expect((await s.get(`/tenants/${acme}/trunks`)).status).toBe(200);
    expect((await s.post(`/tenants/${acme}/dids`, { e164: "+97142345670", target_type: "ivr", target_value: "x" })).status).toBe(403);
  });
});
