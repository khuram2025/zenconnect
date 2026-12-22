import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { parseKeyRing } from "../src/lib/at-rest.js";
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
    await root.post(`/tenants/${acme}/extensions`, { extension: "1002", display_name: "Bob" });
    await root.post(`/tenants/${globex}/extensions`, { extension: "1001", display_name: "Gina" });
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'sales', 'Sales', '8001')", [acme]);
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

  it("stores passwords encrypted once that is switched on, with a way back", async () => {
    const stored = async () => (await dbi.admin.query("SELECT password FROM sip_trunk_secrets WHERE trunk_id = $1", [trunk])).rows[0].password as string;
    const status = async () => (await root.get(`/tenants/${acme}/trunks/password-encryption`)).body;
    // pbx-provisioner's side of it, under its own database role (its code is tested in its own folder).
    const reseal = async (from: string, to: string) => {
      await dbi.admin.query("SET ROLE zen_pbx_provisioner");
      try {
        return (await dbi.admin.query("SELECT reseal_trunk_secret($1, $2, $3) AS ok", [trunk, from, to])).rows[0].ok as boolean;
      } finally {
        await dbi.admin.query("RESET ROLE");
      }
    };
    expect(await status()).toEqual({ mode: "off", total: 1, encrypted: 0 });
    h.cfg.trunkSecrets = { mode: "on", keys: parseKeyRing(`t1:${Buffer.alloc(32, 8).toString("base64")}`, "K") };
    try {
      const long = "é".repeat(256); // the longest password the form takes still fits when encrypted
      for (const pw of [long, "s3cret!"]) {
        expect((await root.patch(`/tenants/${acme}/trunks/${trunk}`, { password: pw })).status).toBe(200);
        expect(await stored()).toMatch(/^zcsec1:t1:[A-Za-z0-9_-]+$/);
      }
      expect(await status()).toEqual({ mode: "on", total: 1, encrypted: 1 });
      const fake = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { password: "zcsec1:t1:abc" });
      expect([fake.status, fake.body.errors[0].field]).toEqual([422, "password"]);
      const sealed = await stored();
      expect(await reseal("something else", "s3cret!").catch((e) => e.message)).toContain("one of the two");
      expect(await reseal("zcsec1:t1:old", "s3cret!")).toBe(false); // changed in between: the newer one stays
      expect(await stored()).toBe(sealed);
      h.cfg.trunkSecrets = { ...h.cfg.trunkSecrets, mode: "decrypt" };
      expect(await reseal(sealed, "s3cret!")).toBe(true);
      expect(await status()).toEqual({ mode: "decrypt", total: 1, encrypted: 0 });
      expect((await root.patch(`/tenants/${acme}/trunks/${trunk}`, { password: "s3cret!" })).status).toBe(200);
      expect(await stored()).toBe("s3cret!");
      // The app's own role can neither read a password nor use the provisioner's function.
      await expect(h.db.tenant(acme, (c) => c.query("SELECT reseal_trunk_secret($1, 'zcsec1:x', 'y')", [trunk]))).rejects.toThrow(/permission denied/);
      await expect(h.db.tenant(acme, (c) => c.query("SELECT password FROM sip_trunk_secrets"))).rejects.toThrow(/permission denied/);
    } finally {
      h.cfg.trunkSecrets = { mode: "off", keys: parseKeyRing("", "K") };
    }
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
    const noQ = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345679", target_type: "queue", target_value: "8002" });
    expect(noQ.body.errors[0]).toEqual({ field: "target_value", message: "There is no queue 8002" });
    const otherTenantsQ = await root.post(`/tenants/${globex}/dids`, { e164: "+97142345679", target_type: "queue", target_value: "8001" });
    expect(otherTenantsQ.body.errors[0].field).toBe("target_value");
    const noFlow = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345679", target_type: "ivr", target_value: "main" });
    expect(noFlow.body.errors[0]).toEqual({ field: "target_value", message: "Choose one of your IVR flows" });
    const taken = await root.post(`/tenants/${globex}/dids`, { e164: "+97142345678", target_type: "extension", target_value: "1001" });
    expect(taken.status).toBe(409);
    expect(taken.body.errors[0]).toEqual({ field: "e164", message: "This number is already in use on this system" });
    expect((await root.get(`/tenants/${globex}/dids`)).body.items).toEqual([]);
    const moved = await root.patch(`/tenants/${acme}/dids/${r.body.id}`, { target_type: "queue", target_value: "8001" });
    expect(moved.body).toMatchObject({ target_type: "queue", target_value: "8001" });
  });

  it("dialling settings: defaults until saved, then numbers can be typed the local way", async () => {
    const d0 = await root.get(`/tenants/${acme}/dialing`);
    expect(d0.body).toMatchObject({ configured: false, country_code: null, emergency_numbers: null, default_emergency_numbers: ["112", "911"] });
    // Without a country only international forms work, and +00… from the old form is repaired.
    const local = await root.post(`/tenants/${acme}/dids`, { e164: "04 234 5600", target_type: "extension", target_value: "1001" });
    expect(local.body.errors[0].field).toBe("e164");
    const old = await root.post(`/tenants/${acme}/dids`, { e164: "+00971 4 234 5600", target_type: "extension", target_value: "1001" });
    expect(old.body.e164).toBe("+97142345600");

    h.events.length = 0;
    const bad = await root.put(`/tenants/${acme}/dialing`, { country_code: "0971", national_prefix: "0", international_prefix: "00", emergency_numbers: [], emergency_trunk_id: null, emergency_caller_id: null });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(["country_code", "emergency_numbers"]);
    const saved = await root.put(`/tenants/${acme}/dialing`, {
      country_code: "971", national_prefix: "0", international_prefix: "00", emergency_numbers: null, emergency_trunk_id: trunk, emergency_caller_id: "04 234 5600",
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ configured: true, country_code: "971", emergency_caller_id: "+97142345600", emergency_trunk_id: trunk, default_emergency_numbers: ["999", "998", "997", "112"] });
    expect(h.events).toEqual([expect.objectContaining({ subject: `zc.${acme}.pbx.dialing.updated`, data: { tenant_id: acme } })]);
    // Another tenant still has nothing set.
    expect((await root.get(`/tenants/${globex}/dialing`)).body.configured).toBe(false);

    const n = await root.post(`/tenants/${acme}/dids`, { e164: "(04) 234-5601", target_type: "extension", target_value: "1001" });
    expect(n.body.e164).toBe("+97142345601");
    const intl = await root.patch(`/tenants/${acme}/dids/${n.body.id}`, { e164: "00971 4 234 5602" });
    expect(intl.body.e164).toBe("+97142345602");
    const tr = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { caller_id_number: "042345600", caller_id_name: "Acme Support" });
    expect(tr.body).toMatchObject({ caller_id_number: "+97142345600", caller_id_name: "Acme Support" });
    const inj = await root.patch(`/tenants/${acme}/trunks/${trunk}`, { caller_id_name: 'x" <sip:evil>' });
    expect(inj.body.errors[0].field).toBe("caller_id_name");
    await root.put(`/tenants/${acme}/dialing`, { country_code: "971", national_prefix: "0", international_prefix: "00", emergency_numbers: ["999", "999", "112"], emergency_trunk_id: null, emergency_caller_id: null });
    expect((await root.get(`/tenants/${acme}/dialing`)).body.emergency_numbers).toEqual(["999", "112"]);
    // A country without a local prefix is stored with '' (020 keeps the column NOT NULL).
    const qa = await root.put(`/tenants/${acme}/dialing`, { country_code: "974", national_prefix: null, international_prefix: "00", emergency_numbers: null, emergency_trunk_id: null, emergency_caller_id: null });
    expect(qa.body).toMatchObject({ country_code: "974", national_prefix: "" });
    const qn = await root.post(`/tenants/${acme}/dids`, { e164: "4412 3456", target_type: "extension", target_value: "1001" });
    expect(qn.body.e164).toBe("+97444123456");
    await root.del(`/tenants/${acme}/dids/${qn.body.id}`);
    expect((await root.put(`/tenants/${acme}/dialing`, { national_prefix: "0", international_prefix: "00", emergency_numbers: null, emergency_trunk_id: null, emergency_caller_id: null })).body.errors[0].field).toBe("country_code");
    await root.put(`/tenants/${acme}/dialing`, { country_code: "971", national_prefix: "0", international_prefix: "00", emergency_numbers: null, emergency_trunk_id: null, emergency_caller_id: null });
  });

  it("one caller-ID number per extension; choosing another hands it over", async () => {
    const a = (await root.post(`/tenants/${acme}/dids`, { e164: "+97142345610", target_type: "extension", target_value: "1002", use_as_caller_id: true })).body;
    expect(a.use_as_caller_id).toBe(true);
    h.events.length = 0;
    const b = (await root.post(`/tenants/${acme}/dids`, { e164: "+97142345611", target_type: "extension", target_value: "1002", use_as_caller_id: true })).body;
    expect(b.use_as_caller_id).toBe(true);
    const list = (await root.get(`/tenants/${acme}/dids`)).body.items;
    expect(list.find((d: { id: string }) => d.id === a.id).use_as_caller_id).toBe(false);
    expect(h.events.map((e) => e.subject)).toEqual([`zc.${acme}.pbx.did.created`, `zc.${acme}.pbx.did.updated`]);
    expect(h.events[1]!.data).toMatchObject({ did_id: a.id });
    // Only numbers that ring an extension can be one; moving one elsewhere drops the flag.
    const q = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345612", target_type: "queue", target_value: "8001", use_as_caller_id: true });
    expect(q.body.use_as_caller_id).toBe(false);
    expect((await root.patch(`/tenants/${acme}/dids/${q.body.id}`, { use_as_caller_id: true })).status).toBe(422);
    const moved = await root.patch(`/tenants/${acme}/dids/${b.id}`, { target_type: "queue", target_value: "8001" });
    expect(moved.body.use_as_caller_id).toBe(false);
  });

  it("failover order: listed trunks are tried in order after the default", async () => {
    const backup = (await root.post(`/tenants/${acme}/trunks`, { name: "Backup", host: "203.0.113.20", auth_mode: "ip", inbound_cidrs: ["203.0.113.20"], caller_id_mode: "extension" })).body;
    const third = (await root.post(`/tenants/${acme}/trunks`, { name: "Third", host: "203.0.113.30", auth_mode: "ip", inbound_cidrs: ["203.0.113.30"], caller_id_mode: "extension" })).body;
    const def = (await root.get(`/tenants/${acme}/trunks`)).body.items.find((t: { is_default_outbound: boolean }) => t.is_default_outbound);
    expect((await root.put(`/tenants/${acme}/trunks-failover`, { trunk_ids: [def.id] })).status).toBe(422);
    h.events.length = 0;
    const r = await root.put(`/tenants/${acme}/trunks-failover`, { trunk_ids: [third.id, backup.id] });
    expect(r.status).toBe(200);
    const order = Object.fromEntries(r.body.items.map((t: { name: string; failover_order: number | null }) => [t.name, t.failover_order]));
    expect(order).toMatchObject({ Third: 1, Backup: 2 });
    expect(h.events.map((e) => e.subject)).toEqual([`zc.${acme}.pbx.trunk.updated`, `zc.${acme}.pbx.trunk.updated`]);
    h.events.length = 0;
    const r2 = await root.put(`/tenants/${acme}/trunks-failover`, { trunk_ids: [backup.id] });
    expect(Object.fromEntries(r2.body.items.map((t: { name: string; failover_order: number | null }) => [t.name, t.failover_order]))).toMatchObject({ Third: null, Backup: 1 });
    expect(h.events).toHaveLength(2);
    await root.del(`/tenants/${acme}/trunks/${backup.id}`);
    await root.del(`/tenants/${acme}/trunks/${third.id}`);
  });

  it("deleting a trunk keeps its numbers on any trunk", async () => {
    h.events.length = 0;
    expect((await root.del(`/tenants/${acme}/trunks/${trunk}`)).status).toBe(204);
    expect(h.events.map((e) => e.type)).toEqual(["zc.pbx.trunk.deleted"]);
    const dids = (await root.get(`/tenants/${acme}/dids`)).body.items;
    expect(dids.find((d: { e164: string }) => d.e164 === "+97142345678")).toMatchObject({ trunk_id: null, trunk_name: null });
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
