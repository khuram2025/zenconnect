import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { parseRatesCsv, patternToE164, splitTokens, tokenError } from "../src/routes/call-rules.js";
import { CallPolicyForwarder } from "../src/live/call-policy.js";

describe("call rule tokens and CSV", () => {
  it("reads 3CX-style lists", () => {
    expect(splitTokens("0-3, 5,6 +,00")).toEqual(["0-3", "5", "6", "+", "00"]);
    expect(tokenError("0-3", "prefix")).toBeNull();
    expect(tokenError("+9665", "prefix")).toBeNull();
    expect(tokenError("5-3", "prefix")).toMatch(/not a prefix/);
    expect(tokenError("13-15", "length")).toBeNull();
    expect(tokenError("15-13", "length")).toMatch(/not a length/);
    expect(tokenError("1000-1099", "ext")).toBeNull();
    expect(tokenError("100-1099", "ext")).toMatch(/not an extension/);
  });
  it("turns typed patterns into +E.164", () => {
    const d = { country_code: "971", national_prefix: "0", international_prefix: "00" };
    expect(patternToE164("0501234567", d)).toBe("+971501234567");
    expect(patternToE164("05*", d)).toBe("+9715*");
    expect(patternToE164("00447*", d)).toBe("+447*");
    expect(patternToE164("+882*", d)).toBe("+882*");
  });
  it("parses rate sheets", () => {
    const { rows, errors } = parseRatesCsv("Prefix,Description,Per Minute,Connection Fee,First Increment,Next Increment\n44,UK,0.5,0.1,30,6\n00971,UAE,0.2,,60,60\n+,Rest,1\nbad,x,y\n");
    expect(errors).toEqual([{ line: 5, message: expect.stringContaining("prefix") }]);
    expect(rows.map((r) => [r.prefix, r.per_minute, r.connection_fee, r.first_increment, r.next_increment])).toEqual([
      ["+44", 0.5, 0.1, 30, 6], ["+971", 0.2, 0, 60, 60], ["+", 1, 0, 60, 60],
    ]);
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("call rules, permissions, rates and quotas (030-032)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  let trunk = "";
  let backup = "";
  const base = () => `/tenants/${acme}/call-rules`;
  const cdr = (o: Record<string, unknown>) => dbi.admin.query(
    `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, end_stamp, duration, billsec,
                       hangup_cause, dialed_e164, caller_extension, call_class, trunk_id, route_tag)
     VALUES ($1, gen_random_uuid(), $2, $3, 'acme.test', now(), now(), $4, $4, 'NORMAL_CLEARING', $5, $6, $7, $8, $9) RETURNING id`,
    [o.tenant ?? acme, o.ext ?? "1001", o.dest ?? o.e164, o.billsec ?? 60, o.e164 ?? null, o.ext ?? "1001", o.class ?? null, o.trunk ?? null, o.route ?? null],
  );

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const e of ["1001", "1002", "1003"]) await root.post(`/tenants/${acme}/extensions`, { extension: e, display_name: `E${e}` });
    await root.post(`/tenants/${globex}/extensions`, { extension: "1001", display_name: "G" });
    await dbi.admin.query("INSERT INTO tenant_dialing (tenant_id, country_code) VALUES ($1, '971'), ($2, '971')", [acme, globex]);
    trunk = (await root.post(`/tenants/${acme}/trunks`, { name: "Main", host: "sip.carrier.example", username: "u1", caller_id_number: "+97142345678", is_default_outbound: true })).body.id;
    backup = (await root.post(`/tenants/${acme}/trunks`, { name: "Backup", host: "sip2.carrier.example", username: "u2", caller_id_number: "+97142345679" })).body.id;
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'sales', 'Sales', '8001')", [acme]);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("seeds profiles and UAE classes on first look", async () => {
    const p = await root.get(`${base()}/profiles`);
    expect(p.status).toBe(200);
    expect(p.body.items.map((x: any) => [x.name, x.is_default]).sort()).toEqual([
      ["Internal only", false], ["International", true], ["Local and mobile", false], ["National", false], ["Unrestricted", false],
    ].sort());
    // the default allows international calls but not premium-rate or high-risk numbers (040)
    const t0 = async (number: string) => (await root.post(`${base()}/test`, { extension: "1001", number })).body;
    expect(await t0("00447700900000")).toMatchObject({ allow: true, class: "international", profile_name: "International" });
    expect(await t0("+8821234567")).toMatchObject({ allow: false, reason: "class_not_allowed", class: "high_risk" });
    // the rest of these tests use the stricter "National" as the default
    const nat = p.body.items.find((x: any) => x.name === "National").id;
    expect((await root.patch(`${base()}/profiles/${nat}`, { is_default: true })).body).toMatchObject({ is_default: true });
    const c = await root.get(`${base()}/classes`);
    expect(c.body.items).toContainEqual(expect.objectContaining({ class: "mobile", prefix: "+9715" }));
    expect(c.body.items).toContainEqual(expect.objectContaining({ class: "high_risk", prefix: "+882" }));
  });

  it("tests numbers with no rules: today's routing, national profile", async () => {
    const t = async (ext: string | null, number: string) => (await root.post(`${base()}/test`, { extension: ext, number })).body;
    expect(await t("1001", "999")).toMatchObject({ allow: true, reason: "emergency" });
    const defaults = (await dbi.admin.query("SELECT default_emergency_numbers('966') AS sa, default_emergency_numbers('971') AS ae, default_emergency_numbers(NULL) AS other")).rows[0];
    expect(defaults).toEqual({ sa: ["999", "998", "997", "112", "911"], ae: ["999", "998", "997", "112"], other: ["112", "911"] });
    expect(await t("1001", "1002")).toMatchObject({ allow: true, reason: "internal" });
    expect(await t("1001", "0501234567")).toMatchObject({ allow: true, class: "mobile", e164: "+971501234567", routes: [{ trunk_id: trunk }] });
    expect(await t("1001", "00447700900000")).toMatchObject({ allow: false, reason: "class_not_allowed", class: "international" });
    expect(await t("1001", "12345")).toMatchObject({ allow: false, reason: "address_incomplete" });
  });

  it("creates, orders and refuses bad outbound rules; announces routing changes", async () => {
    h.events.length = 0;
    const bad = await root.post(`${base()}/outbound`, { name: "X", prefixes: "5-3", routes: [{ trunk_id: trunk }] });
    expect(bad.status).toBe(422);
    expect(bad.body.errors[0]).toMatchObject({ field: "prefixes", message: expect.stringContaining("not a prefix") });
    expect((await root.post(`${base()}/outbound`, { name: "No routes" })).status).toBe(422);
    const sa = await root.post(`${base()}/outbound`, {
      name: "Saudi mobile", prefixes: "009665, +9665", lengths: "13-14", from_extensions: "1001-1002",
      routes: [{ trunk_id: trunk, strip: 2, prepend: "+" }, { trunk_id: backup }],
    });
    expect(sa.status).toBe(201);
    expect(sa.body).toMatchObject({ priority: 10, prefixes: ["009665", "+9665"], lengths: ["13-14"], routes: [
      { position: 1, trunk_name: "Main", strip: 2, prepend: "+" }, { position: 2, trunk_name: "Backup", strip: 0 }] });
    const all = await root.post(`${base()}/outbound`, { name: "Everything else", routes: [{ trunk_id: trunk }] });
    const blk = await root.post(`${base()}/outbound`, { name: "No satellite", prefixes: "00882,+882", action: "block", block_message: "Satellite numbers are not allowed" });
    expect(blk.body.routes).toEqual([]);
    expect(h.events.filter((e) => e.subject === `zc.${acme}.pbx.routing.updated`)).toHaveLength(3);
    // block first
    const ord = await root.put(`${base()}/outbound-order`, { ids: [blk.body.id, sa.body.id, all.body.id] });
    expect(ord.status).toBe(200);
    expect((await root.put(`${base()}/outbound-order`, { ids: [blk.body.id] })).status).toBe(409);
    const list = await root.get(`${base()}/outbound`);
    expect(list.body.items.map((r: any) => [r.name, r.priority])).toEqual([["No satellite", 10], ["Saudi mobile", 20], ["Everything else", 30]]);

    const t = async (ext: string, number: string) => (await root.post(`${base()}/test`, { extension: ext, number })).body;
    expect(await t("1001", "00882123456")).toMatchObject({ allow: false, reason: "rule_block", rule_name: "No satellite" });
    // Saudi mobile for 1001 and 1002 only; the route strips 00 and adds +
    await root.put(`${base()}/assignments/extensions/1001`, { profile_id: (await root.get(`${base()}/profiles`)).body.items.find((p: any) => p.name === "International").id });
    expect(await t("1001", "00966501234567")).toMatchObject({
      allow: true, rule_name: "Saudi mobile", class: "international", e164: "+966501234567",
      routes: [{ position: 1, number: "+966501234567" }, { position: 2, number: "00966501234567" }],
    });
    // 1003 is not in the rule: falls to "Everything else", and the National profile refuses Saudi numbers
    expect(await t("1003", "00966501234567")).toMatchObject({ allow: false, rule_name: "Everything else", reason: "class_not_allowed" });
    // a company with enabled rules and no match: refused
    await root.patch(`${base()}/outbound/${all.body.id}`, { enabled: false });
    expect(await t("1003", "0501234567")).toMatchObject({ allow: false, reason: "no_rule" });
    await root.patch(`${base()}/outbound/${all.body.id}`, { enabled: true });
    // editing routes
    const ed = await root.patch(`${base()}/outbound/${sa.body.id}`, { routes: [{ trunk_id: backup, prepend: "9" }] });
    expect(ed.body.routes).toEqual([expect.objectContaining({ position: 1, trunk_name: "Backup", prepend: "9", strip: 0 })]);
    expect((await root.del(`${base()}/outbound/${blk.body.id}`)).status).toBe(204);
  });

  it("uses departments for rules, profiles and quotas", async () => {
    const dep = (await dbi.admin.query("INSERT INTO departments (tenant_id, name) VALUES ($1, 'Labor') RETURNING id", [acme])).rows[0].id;
    const sub = (await dbi.admin.query("SELECT id FROM sip_subscribers WHERE tenant_id = $1 AND username = '1003'", [acme])).rows[0].id;
    const u = (await dbi.admin.query(
      `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
       VALUES ($1, 'labor@acme.test', 'Labor user', '$argon2id$x', '{agent}', $2) RETURNING id`, [acme, sub])).rows[0].id;
    await dbi.admin.query("INSERT INTO department_members (department_id, user_id, tenant_id) VALUES ($1, $2, $3)", [dep, u, acme]);
    const opts = (await root.get(`${base()}/options`)).body;
    expect(opts.departments).toEqual([{ id: dep, name: "Labor" }]);
    const intl = (await root.get(`${base()}/profiles`)).body.items.find((p: any) => p.name === "International").id;
    expect((await root.put(`${base()}/assignments/departments/${dep}`, { profile_id: intl })).status).toBe(200);
    const a = (await root.get(`${base()}/assignments`)).body;
    expect(a.extensions.find((x: any) => x.extension === "1003")).toMatchObject({ own_profile_id: null, effective_profile_id: intl });
    const r = await root.post(`${base()}/outbound`, { name: "Labor Saudi", priority: 1, prefixes: "00966", from_department_ids: [dep], routes: [{ trunk_id: backup }] });
    expect(r.status).toBe(201);
    const t = (await root.post(`${base()}/test`, { extension: "1003", number: "00966501234567" })).body;
    expect(t).toMatchObject({ allow: true, rule_name: "Labor Saudi", profile_name: "International" });
    expect((await root.post(`${base()}/test`, { extension: "1002", number: "00966501234567" })).body.rule_name).not.toBe("Labor Saudi");
    await root.del(`${base()}/outbound/${r.body.id}`);
    await root.put(`${base()}/assignments/departments/${dep}`, { profile_id: null });
  });

  it("validates rewrite rules", async () => {
    expect((await root.post(`${base()}/rewrites`, { name: "x", direction: "out", pattern: "^(+", replacement: "$1" })).status).toBe(422);
    expect((await root.post(`${base()}/rewrites`, { name: "x", direction: "out", pattern: "^0(.*)$", replacement: "abc" })).status).toBe(422);
    const r = await root.post(`${base()}/rewrites`, { name: "Local to E.164", direction: "in", trunk_id: trunk, pattern: "^0([1-9][0-9]+)$", replacement: "+971$1" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ direction: "in", trunk_id: trunk, priority: 10 });
  });

  it("creates inbound rules with schedules, callers and targets", async () => {
    const did = await root.post(`/tenants/${acme}/dids`, { e164: "+97142345600", trunk_id: trunk, target_type: "extension", target_value: "1001" });
    expect(did.status).toBe(201);
    const didId = did.body.id;
    const sched = (await dbi.admin.query(
      `INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, created_by, updated_by)
       VALUES ($1, 'Office', 'Asia/Dubai', '[{"days":["mon","tue","wed","thu","fri"],"open":"08:00","close":"17:00"}]', 'x', 'x') RETURNING id`, [acme])).rows[0].id;
    const noSched = await root.post(`${base()}/inbound`, { name: "After hours", schedule_state: "closed", target_type: "voicemail", target_value: "1001" });
    expect(noSched.status).toBe(422);
    expect(noSched.body.errors[0].field).toBe("schedule_id");
    const ah = await root.post(`${base()}/inbound`, { name: "After hours", did_ids: [didId], schedule_id: sched, schedule_state: "not_open", target_type: "queue", target_value: "8001" });
    expect(ah.status).toBe(201);
    expect(ah.body).toMatchObject({ schedule_name: "Office", target_type: "queue", priority: 10 });
    const vip = await root.post(`${base()}/inbound`, { name: "VIP", caller_match: "numbers", caller_patterns: ["0501234567", "+9665*"], target_type: "external", target_value: "0559876543" });
    expect(vip.status).toBe(201);
    expect(vip.body).toMatchObject({ caller_patterns: ["+971501234567", "+9665*"], target_value: "+971559876543", schedule_id: null });
    expect((await root.post(`${base()}/inbound`, { name: "Bad", target_type: "extension", target_value: "4444" })).status).toBe(422);
    const anon = await root.post(`${base()}/inbound`, { name: "Anonymous", caller_match: "anonymous", target_type: "reject", target_value: "1001" });
    expect(anon.body).toMatchObject({ target_value: null });
    await root.put(`${base()}/inbound-order`, { ids: [anon.body.id, vip.body.id, ah.body.id] });
    expect((await root.get(`${base()}/inbound`)).body.items.map((r: any) => r.name)).toEqual(["Anonymous", "VIP", "After hours"]);
  });

  it("keeps number lists in E.164 and applies outbound blocks and allows", async () => {
    const b = await root.post(`${base()}/numbers`, { direction: "out", kind: "block", pattern: "0501111111", note: "nuisance" });
    expect(b.body).toMatchObject({ pattern: "+971501111111" });
    expect((await root.post(`${base()}/test`, { extension: "1002", number: "0501111111" })).body).toMatchObject({ allow: false, reason: "number_blocked" });
    await root.post(`${base()}/numbers`, { direction: "out", kind: "allow", pattern: "+4420*", note: "London office" });
    // 1003 (National) may call the London office, not other UK numbers
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "00442071234567" })).body).toMatchObject({ allow: true, number_allow_listed: true });
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "00447700900000" })).body).toMatchObject({ allow: false, reason: "class_not_allowed" });
    expect((await root.post(`${base()}/numbers`, { direction: "in", kind: "block", pattern: "05*" })).body.pattern).toBe("+9715*");
  });

  it("prices calls from rate tables with increments and per-trunk tables", async () => {
    const t = await root.post(`${base()}/rate-tables`, { name: "Carrier A" });
    expect(t.body).toMatchObject({ is_default: true, currency: "AED" });
    const imp = await root.post(`${base()}/rate-tables/${t.body.id}/import`, { csv: "prefix,per_minute,connection_fee,first_increment,next_increment\n+,1.0,0,60,60\n+44,0.5,0.1,30,6\n+9715,0.3,0,1,1\n" });
    expect(imp.body).toEqual({ imported: 3, replaced: false });
    const t2 = await root.post(`${base()}/rate-tables`, { name: "Backup carrier" });
    await root.post(`${base()}/rate-tables/${t2.body.id}/rates`, { prefix: "+", per_minute: 2 });
    await root.put(`${base()}/trunk-rates/${backup}`, { rate_table_id: t2.body.id });

    const c1 = (await cdr({ ext: "1002", e164: "+447700900000", billsec: 61, class: "international", trunk })).rows[0].id;
    const c2 = (await cdr({ ext: "1002", e164: "+971501234567", billsec: 61, class: "mobile", trunk })).rows[0].id;
    const c3 = (await cdr({ ext: "1002", e164: "+971501234567", billsec: 10, class: "mobile", trunk: backup })).rows[0].id;
    // older dial plans: no dialled number column; guessed from the destination and the trunk prefix
    const c4 = (await cdr({ ext: "1002", dest: "0501234567", billsec: 30 })).rows[0].id;
    const ch = await dbi.admin.query("SELECT cdr_id, dialed_e164, billed_seconds, cost::float AS cost, rate_prefix FROM call_charges ORDER BY cdr_id");
    expect(ch.rows).toEqual([
      { cdr_id: c1, dialed_e164: "+447700900000", billed_seconds: 66, cost: 0.65, rate_prefix: "+44" },
      { cdr_id: c2, dialed_e164: "+971501234567", billed_seconds: 61, cost: 0.305, rate_prefix: "+9715" },
      { cdr_id: c3, dialed_e164: "+971501234567", billed_seconds: 60, cost: 2, rate_prefix: "+" },
      { cdr_id: c4, dialed_e164: "+971501234567", billed_seconds: 30, cost: 0.15, rate_prefix: "+9715" },
    ]);
    // internal calls and unanswered calls are not priced
    await cdr({ ext: "1002", dest: "1001", billsec: 30 });
    await cdr({ ext: "1002", e164: "+447700900000", billsec: 0 });
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM call_charges")).rows[0].n).toBe(4);
    const rep = await root.get(`${base()}/report?from=${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 3600e3).toISOString())}&group_by=class`);
    expect(rep.body.rows.map((r: any) => [r.key, r.calls, Number(r.cost)])).toEqual([["mobile", 3, 2.455], ["international", 1, 0.65]]);
    const csv = await root.get(`${base()}/rate-tables/${t.body.id}/rates.csv`);
    expect(String(csv.body)).toContain("+44,,0.50000,0.10000,30,6,0");

    // a price change, then pricing the window again: charges and totals follow, nothing counted twice
    const before = (await dbi.admin.query("SELECT calls, cost::float AS cost FROM call_usage WHERE tenant_id = $1 AND subject_type = 'extension' AND subject_id = '1002' AND period = 'month' AND call_class = 'international'", [acme])).rows[0];
    expect(before).toEqual({ calls: 1, cost: 0.65 });
    await root.post(`${base()}/rate-tables/${t.body.id}/rates`, { prefix: "+44", per_minute: 1, first_increment: 60, next_increment: 60 });
    const win = { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() };
    expect((await root.post(`${base()}/reprice`, win)).body).toEqual({ priced: 4 });
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM call_charges")).rows[0].n).toBe(4);
    const after = await dbi.admin.query("SELECT subject_type, calls, cost::float AS cost FROM call_usage WHERE tenant_id = $1 AND subject_id IN ('1002', '') AND period = 'month' AND call_class = 'international' ORDER BY 1", [acme]);
    expect(after.rows).toEqual([{ subject_type: "company", calls: 1, cost: 2 }, { subject_type: "extension", calls: 1, cost: 2 }]);
  });

  it("warns, then blocks at a quota, and an admin can lift the block", async () => {
    h.events.length = 0;
    const q = await root.post(`${base()}/quotas`, { name: "1003 daily", subject_type: "extension", subject_id: "1003", period: "day", max_cost: 1 });
    expect(q.status).toBe(201);
    expect((await root.post(`${base()}/quotas`, { name: "none", subject_type: "company", period: "day" })).status).toBe(422);
    expect((await root.post(`${base()}/quotas`, { name: "bad ext", subject_type: "extension", subject_id: "9999", period: "day", max_minutes: 5 })).status).toBe(422);
    await cdr({ ext: "1003", e164: "+971501234567", billsec: 170, class: "mobile", trunk }); // 0.85
    let alerts = (await root.get(`${base()}/alerts`)).body;
    expect(alerts.items.map((a: any) => a.kind)).toEqual(["quota_warning"]);
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "0501234567" })).body.allow).toBe(true);
    await cdr({ ext: "1003", e164: "+971501234567", billsec: 60, class: "mobile", trunk }); // 1.15
    alerts = (await root.get(`${base()}/alerts`)).body;
    expect(alerts.items.map((a: any) => a.kind)).toEqual(["quota_reached", "quota_warning"]);
    expect(alerts.unacknowledged).toBe(2);
    const blocked = (await root.post(`${base()}/test`, { extension: "1003", number: "0501234567" })).body;
    expect(blocked).toMatchObject({ allow: false, reason: "blocked_quota" });
    // others are not affected; emergency never is
    expect((await root.post(`${base()}/test`, { extension: "1002", number: "0501234567" })).body.allow).toBe(true);
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "999" })).body.allow).toBe(true);
    const quotas = (await root.get(`${base()}/quotas`)).body.items;
    expect(quotas[0]).toMatchObject({ name: "1003 daily", used_seconds: "230" });
    expect(Number(quotas[0].used_cost)).toBeCloseTo(1.15);
    // the forwarder publishes the alerts and the routing change
    const fwd = new CallPolicyForwarder({} as never, h.db, h.bus);
    await fwd.onNotify(JSON.stringify({ tenant_id: acme, block_id: blocked.block.id, kind: "blocked" }));
    await fwd.sweep();
    expect(h.events.filter((e) => e.subject === `zc.${acme}.callpolicy.alert`).map((e) => e.data.kind).sort()).toEqual(["quota_reached", "quota_warning"]);
    expect(h.events.some((e) => e.subject === `zc.${acme}.pbx.routing.updated`)).toBe(true);
    const blocks = (await root.get(`${base()}/blocks`)).body.items;
    expect(blocks[0]).toMatchObject({ reason: "quota", subject_id: "1003", active: true, quota_name: "1003 daily" });
    expect((await root.post(`${base()}/blocks/${blocks[0].id}/lift`)).status).toBe(200);
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "0501234567" })).body.allow).toBe(true);
    // lifted for this period: more calls do not block again until the next one
    await cdr({ ext: "1003", e164: "+971501234567", billsec: 60, class: "mobile", trunk });
    expect((await root.post(`${base()}/test`, { extension: "1003", number: "0501234567" })).body.allow).toBe(true);
    expect((await root.post(`${base()}/alerts/ack`, {})).body.acknowledged).toBeGreaterThan(0);
  });

  it("fraud guard blocks international calls for the company", async () => {
    await root.put(`${base()}/settings`, { fraud_intl_calls_per_hour: 2, fraud_action: "block" });
    await cdr({ ext: "1001", e164: "+8821234567", billsec: 20, class: "high_risk", trunk });
    await cdr({ ext: "1001", e164: "+447700900001", billsec: 20, class: "international", trunk });
    const kinds = (await root.get(`${base()}/alerts`)).body.items.map((a: any) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(["fraud_high_risk", "fraud_intl_rate"]));
    expect((await root.post(`${base()}/test`, { extension: "1001", number: "00966501234567" })).body).toMatchObject({ allow: false, reason: "blocked_fraud" });
    // national calls continue
    expect((await root.post(`${base()}/test`, { extension: "1001", number: "0501234567" })).body.allow).toBe(true);
  });

  it("manual blocks, settings checks and tenant isolation", async () => {
    const b = await root.post(`${base()}/blocks`, { subject_type: "extension", subject_id: "1002", message: "Investigating" });
    expect(b.status).toBe(201);
    expect((await root.post(`${base()}/test`, { extension: "1002", number: "0501234567" })).body.reason).toBe("blocked_manual");
    expect((await root.put(`${base()}/settings`, { time_zone: "Mars/Base" })).status).toBe(422);
    expect((await root.put(`${base()}/settings`, { time_zone: "Asia/Riyadh", currency: "SAR" })).body).toMatchObject({ time_zone: "Asia/Riyadh", currency: "SAR" });
    // globex sees none of acme's data
    const g = `/tenants/${globex}/call-rules`;
    expect((await root.get(`${g}/outbound`)).body.items).toEqual([]);
    expect((await root.get(`${g}/blocks`)).body.items).toEqual([]);
    expect((await root.get(`${g}/alerts`)).body.items).toEqual([]);
    // globex has no trunk
    expect((await root.post(`${g}/test`, { extension: "1001", number: "0501234567" })).body).toMatchObject({ allow: false, reason: "no_route" });
    const u = await dbi.admin.query("SELECT count(*)::int AS n FROM call_usage WHERE tenant_id = $1", [globex]);
    expect(u.rows[0].n).toBe(0);
  });
});
