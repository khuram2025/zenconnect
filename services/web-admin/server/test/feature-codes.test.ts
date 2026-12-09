import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

// Feature codes per company (migrations 048/049, routes/feature-codes.ts). Synthetic companies only.
suite("feature codes (migrations 048/049)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  const base = () => `/tenants/${acme}/feature-codes`;
  const code = (body: any, key: string) => body.features.find((f: any) => f.key === key)?.code ?? null;

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const n of ["1000", "1001", "1002", "1999"]) {
      expect((await root.post(`/tenants/${acme}/extensions`, { extension: n, display_name: `Ext ${n}` })).status).toBe(201);
    }
    expect((await root.post(`/tenants/${globex}/extensions`, { extension: "1001", display_name: "G" })).status).toBe(201);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("a company without settings has the ZenConnect codes", async () => {
    const r = await root.get(base());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ profile: "zenconnect", version: 0, operator_extension: null, hotdesk_sessions: [] });
    expect(code(r.body, "voicemail_access")).toBe("*98");
    expect(code(r.body, "voicemail_deposit")).toBe("*99");
    expect(code(r.body, "pickup_directed")).toBe("**");
    expect(code(r.body, "park_auto")).toBe("*70");
    expect(code(r.body, "hotdesk")).toBeNull();
    expect(r.body.features.find((f: any) => f.key === "hotdesk").defaults).toEqual({ zenconnect: null, "3cx": "*77*" });
  });

  it("checks a proposal without saving it", async () => {
    let r = await root.post(`${base()}/check`, { profile: "3cx" });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.codes.find((c: any) => c.key === "voicemail_access").code).toBe("6666");

    r = await root.post(`${base()}/check`, {
      profile: "3cx",
      codes: { voicemail_access: "1001", status: "*9", park_slot: "*2", operator: "999", billing_code: "*#", nonsense: "*1" },
      operator_extension: "4444",
    });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    const by = Object.fromEntries(r.body.problems.map((p: any) => [p.key, p.problem]));
    expect(by).toMatchObject({
      voicemail_access: "number_in_use",   // extension 1001
      operator: "emergency_number",        // 999
      billing_code: "bad_code",
      nonsense: "unknown_feature",
      operator_extension: "unknown_operator",
    });
    expect(r.body.errors.map((e: any) => e.field)).toContain("codes.voicemail_access");
    expect((await root.get(base())).body.version).toBe(0);
  });

  it("finds codes that overlap or take a reserved number", async () => {
    const problems = async (profile: string, codes: Record<string, string | null>) =>
      (await root.post(`${base()}/check`, { profile, codes })).body.problems.map((p: any) => [p.key, p.problem]);
    // *9 + status digit matches *98, the ZenConnect voicemail code
    expect(await problems("zenconnect", { status: "*9" })).toEqual([["voicemail_access", "overlap"]]);
    // an exact code next to a code with a digit after it: *0 and *0<slot> never match the same string
    expect(await problems("3cx", { acd_login: "*0" })).toEqual([]);
    expect(await problems("3cx", { acd_login: "*05" })).toEqual([["park_slot", "overlap"]]);
    // *5 takes a number of 2+ digits: *51 is fine, *512 is also "hide caller ID, dial 12"
    expect(await problems("3cx", { acd_login: "*51" })).toEqual([]);
    expect(await problems("3cx", { acd_login: "*512" })).toEqual([["hide_caller_id", "overlap"]]);
    // *99 + extension stays the phone system's voicemail target
    expect(await problems("3cx", { acd_logout: "*991234" })).toEqual([["acd_logout", "system_number"]]);
    expect(await problems("3cx", { voicemail_access: "8000" })).toEqual([["voicemail_access", "system_number"]]);
    expect(await problems("3cx", { voicemail_access: "3001" })).toEqual([["voicemail_access", "system_number"]]);
    expect(await problems("3cx", { voicemail_access: "112" })).toEqual([["voicemail_access", "emergency_number"]]);
    // 70xx are park orbits only while the ZenConnect park code is on
    expect(await problems("zenconnect", { voicemail_access: "7001" })).toEqual([["voicemail_access", "system_number"]]);
    expect(await problems("3cx", { voicemail_access: "7001" })).toEqual([]);
    expect(await problems("3cx", { hotdesk: "*7" })).toEqual([]);
    // *6 + extension is fine next to *62 (one digit); *62 itself is the queue log-in code
    expect(await problems("3cx", { hotdesk: "*6" })).toEqual([]);
    expect(await problems("3cx", { hotdesk: "*62" })).toEqual([["hotdesk", "overlap"]]);
  });

  it("switches a company to the 3CX codes and announces it", async () => {
    h.events.length = 0;
    const r = await root.put(base(), { profile: "3cx", operator_extension: "1000", version: 0 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ profile: "3cx", version: 1, operator_extension: "1000" });
    const want = { voicemail_access: "6666", voicemail_deposit: "*4", operator: "0", park_slot: "*0", unpark_slot: "*1",
      pickup_directed: "*20*", status: "*3", acd_login: "*62", acd_logout: "*63", hide_caller_id: "*5", billing_code: "**",
      hotdesk: "*77*", park_auto: null, pickup_group: "*8" };
    for (const [k, v] of Object.entries(want)) expect(code(r.body, k), k).toBe(v);
    expect(h.events.find((e) => e.type === "zc.pbx.routing.updated")?.data).toMatchObject({ tenant_id: acme, what: "feature_codes" });
    const a = await dbi.admin.query("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'feature_codes.updated'", [acme]);
    expect(a.rowCount).toBe(1);
  });

  it("keeps the other company's codes", async () => {
    const r = await root.get(`/tenants/${globex}/feature-codes`);
    expect(r.body.profile).toBe("zenconnect");
    expect(code(r.body, "voicemail_access")).toBe("*98");
    // RLS: a company sees only its own settings
    const n = await h.db.tenant(globex, (c) => c.query("SELECT count(*)::int AS n FROM pbx_feature_settings"));
    expect(n.rows[0].n).toBe(0);
    const v = await h.db.tenant(globex, (c) => c.query("SELECT DISTINCT tenant_id FROM pbx_feature_codes_v"));
    expect(v.rows.map((x: any) => x.tenant_id)).toEqual([globex]);
    // 6666 is free in the other company
    expect((await root.post(`/tenants/${globex}/extensions`, { extension: "6666", display_name: "G6" })).status).toBe(201);
  });

  it("refuses a number that is a feature code, and a code that is a number", async () => {
    const r = await root.post(`/tenants/${acme}/extensions`, { extension: "6666", display_name: "Clash" });
    expect(r.status).toBe(409);
    await expect(h.db.tenant(acme, (c) => c.query(
      "INSERT INTO ring_groups (tenant_id, name, number) VALUES ($1, 'Clash', '6666')", [acme]))).rejects.toMatchObject({
      code: "23505", constraint: "zc_feature_code_number" });
    const p = await root.put(base(), { profile: "3cx", codes: { voicemail_access: "1999" }, operator_extension: "1000" });
    expect(p.status).toBe(422);
    expect(p.body.errors).toEqual([expect.objectContaining({ field: "codes.voicemail_access" })]);
    // the table refuses it even without the API (trigger)
    await expect(h.db.tenant(acme, (c) => c.query(
      `UPDATE pbx_feature_settings SET codes = '{"voicemail_access": "1999"}' WHERE tenant_id = $1`, [acme]))).rejects.toMatchObject({
      code: "23514", constraint: "pbx_feature_codes_valid" });
  });

  it("uses optimistic locking", async () => {
    const r = await root.put(base(), { profile: "3cx", operator_extension: "1000", version: 0 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("version_conflict");
    const ok = await root.put(base(), { profile: "3cx", codes: { hide_caller_id: null, voicemail_access: "*97" },
      operator_extension: "1000", status_map: { "5": "dnd" }, version: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
    expect(code(ok.body, "hide_caller_id")).toBeNull();
    expect(code(ok.body, "voicemail_access")).toBe("*97");
    expect(ok.body.status_map["5"]).toBe("dnd");
    expect(ok.body.status_map["0"]).toBe("available");
    expect((await root.put(base(), { profile: "3cx", status_map: { "5": "party" } })).status).toBe(422);
  });

  it("maps 3 to lunch and 4 to business trip when the company asks for it (063)", async () => {
    const before = await root.get(base());
    expect(before.body.status_map).toMatchObject({ "3": "away", "4": "out_of_office" });   // defaults unchanged
    const ok = await root.put(base(), { profile: "3cx", codes: before.body.overrides, operator_extension: "1000",
      status_map: { "5": "dnd", "3": "lunch", "4": "business_trip" }, version: before.body.version });
    expect(ok.status).toBe(200);
    expect(ok.body.status_map).toMatchObject({ "3": "lunch", "4": "business_trip", "1": "away", "0": "available" });
    // the database refuses unknown statuses on its own too
    await expect(dbi.admin.query(`UPDATE pbx_feature_settings SET status_map = '{"3": "siesta"}' WHERE tenant_id = $1`, [acme]))
      .rejects.toMatchObject({ code: "23514" });
    // put back what the next tests expect
    const back = await root.put(base(), { profile: "3cx", codes: before.body.overrides, operator_extension: "1000",
      status_map: { "5": "dnd" }, version: ok.body.version });
    expect(back.status).toBe(200);
  });

  it("lets the phone system set a status and keep hot-desk sessions, nothing more", async () => {
    const q = (sql: string, args: unknown[] = []) => dbi.admin.query(sql, args);
    await q("SET ROLE zen_pbx_provisioner");
    try {
      expect((await q("SELECT pbx_feature_set_status($1, '1001', 'dnd') AS v", [acme])).rows[0].v).toBe(1);
      expect((await q("SELECT pbx_feature_set_status($1, '1001', 'away') AS v", [acme])).rows[0].v).toBe(2);
      expect((await q("SELECT pbx_feature_set_status($1, '7777', 'away') AS v", [acme])).rows[0].v).toBeNull();
      await expect(q("SELECT pbx_feature_set_status($1, '1001', 'party')", [acme])).rejects.toMatchObject({ code: "22023" });
      expect((await q("SELECT pbx_feature_set_status($1, '1001', 'lunch') AS v", [acme])).rows[0].v).toBe(3);
      expect((await q("SELECT pbx_feature_set_status($1, '1001', 'business_trip') AS v", [acme])).rows[0].v).toBe(4);
      expect((await q("SELECT pbx_feature_set_status($1, '1001', 'away') AS v", [acme])).rows[0].v).toBe(5);
      await expect(q("UPDATE extension_settings SET ring_seconds = 5")).rejects.toThrow(/permission denied/);
      await q(`INSERT INTO pbx_hotdesk_sessions (tenant_id, desk_subscriber_id, user_subscriber_id)
               SELECT $1, d.id, u.id FROM sip_subscribers d, sip_subscribers u
                WHERE d.tenant_id = $1 AND u.tenant_id = $1 AND d.username = '1999' AND u.username = '1002'`, [acme]);
    } finally {
      await q("RESET ROLE");
    }
    const s = await q(`SELECT x.manual_status FROM extension_settings x JOIN sip_subscribers s ON s.id = x.subscriber_id
                        WHERE s.tenant_id = $1 AND s.username = '1001'`, [acme]);
    expect(s.rows[0].manual_status).toBe("away");
    const r = await root.get(base());
    expect(r.body.hotdesk_sessions).toEqual([expect.objectContaining({ desk: "1999", extension: "1002" })]);
    expect((await root.del(`${base()}/hotdesk/1999`)).status).toBe(204);
    expect((await root.del(`${base()}/hotdesk/1999`)).status).toBe(404);
    // billing codes land in the CDR table
    const col = await q("SELECT 1 FROM information_schema.columns WHERE table_name = 'cdrs' AND column_name = 'billing_code'");
    expect(col.rowCount).toBe(1);
  });

  it("goes back to the ZenConnect codes", async () => {
    expect((await root.del(base())).status).toBe(204);
    const r = await root.get(base());
    expect(r.body).toMatchObject({ profile: "zenconnect", version: 0 });
    expect(code(r.body, "voicemail_access")).toBe("*98");
    expect((await root.post(`/tenants/${acme}/extensions`, { extension: "6666", display_name: "Now free" })).status).toBe(201);
  });
});
