import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { RetentionKeeper } from "../src/routes/retention.js";

const suite = ADMIN_URL ? describe : describe.skip;
const TOOLS = resolve(import.meta.dirname, "../../../../tests/tools");

function script(name: string, vars: Record<string, string>): string {
  return readFileSync(resolve(TOOLS, name), "utf8")
    .split("\n").filter((l) => !l.startsWith("\\")).join("\n")
    .replace(/:'([a-z]+)'/g, (_, k: string) => `'${vars[k]!.replace(/'/g, "''")}'`);
}

/**
 * Retention per data store (P6-06, migration 108): nothing happens until a period is set; 'report' only counts;
 * 'apply' deletes old finished conversations, campaign records and callback requests and masks numbers in old
 * call records, leaving recent and unfinished rows and other companies alone; the daily job runs each store
 * once and records every run.
 */
suite("Data retention per store (P6-06)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  const PW = "Retention-Passw0rd!";
  const V = { phone: "+15550194321", email: "pat.retain@example.test", name: "Pat Retain" };
  let admin: ReturnType<typeof client>;
  let sup: ReturnType<typeof client>;
  const one = async (sql: string, args: unknown[]) => (await dbi.admin.query(sql, args)).rows[0];

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["sup@acme.test", ["supervisor"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
    sup = client(h.app);
    expect((await sup.login("sup@acme.test", PW)).status).toBe(200);
    for (const [tid, tag] of [[acme, "r1"], [globex, "r2"]]) {
      await dbi.admin.query(script("privacy_seed.sql", { tid: tid!, tag: tag!, ...V }));
      await dbi.admin.query(script("retention_age.sql", { tid: tid!, tag: tag! }));
    }
    // Globex keeps one year of messages and removes what is older (the daily job below).
    await dbi.admin.query(`INSERT INTO privacy_retention (tenant_id, store, days, mode) VALUES ($1, 'messages', 365, 'apply')`, [globex]);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("only company admins see and change retention, within 30 to 3660 days", async () => {
    expect((await sup.get(`/tenants/${acme}/privacy/retention`)).status).toBe(403);
    expect((await admin.get(`/tenants/${globex}/privacy/retention`)).status).toBe(404);
    const r = await admin.get(`/tenants/${acme}/privacy/retention`);
    expect(r.status).toBe(200);
    expect(r.body.stores.map((s: { store: string; days: null }) => [s.store, s.days])).toEqual([
      ["messages", null], ["call_records", null], ["campaign_records", null], ["callback_requests", null]]);
    expect(r.body.other.map((s: { store: string; days: number }) => [s.store, s.days])).toEqual([
      ["transcripts", 90], ["recordings", 365], ["reports", 400], ["voicemail", 30]]);
    expect((await admin.put(`/tenants/${acme}/privacy/retention/messages`, { days: 7 })).status).toBe(422);
    expect((await admin.put(`/tenants/${acme}/privacy/retention/audit_log`, { days: 365 })).status).toBe(404);
    expect((await sup.put(`/tenants/${acme}/privacy/retention/messages`, { days: 365 })).status).toBe(403);
  });

  it("a preview counts what is past the period and changes nothing", async () => {
    const r = await admin.post(`/tenants/${acme}/privacy/retention/run`, { store: "messages", days: 365 });
    expect(r.status).toBe(200);
    expect(r.body.items[0]).toMatchObject({ store: "messages", mode: "report", days: 365, trigger: "manual", counts: { conversations: 1, reminders: 1 } });
    // Nothing is past 2 years.
    const later = await admin.post(`/tenants/${acme}/privacy/retention/run`, { store: "messages", days: 730 });
    expect(later.body.items[0].counts).toEqual({ conversations: 0, reminders: 0 });
    expect(await one("SELECT count(*)::int AS n FROM chn_conversations WHERE tenant_id = $1", [acme])).toEqual({ n: 1 });
    // A store with no period and no preview days cannot run; removal needs a saved period.
    expect((await admin.post(`/tenants/${acme}/privacy/retention/run`, { store: "messages" })).status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/privacy/retention/run`, { store: "messages", days: 365, apply: true })).status).toBe(422);
  });

  it("'report' never removes; 'apply' removes old finished rows only", async () => {
    for (const s of ["messages", "call_records", "campaign_records", "callback_requests"]) {
      const p = await admin.put(`/tenants/${acme}/privacy/retention/${s}`, { days: 365 });
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({ store: s, days: 365, mode: "report" });
    }
    expect((await admin.post(`/tenants/${acme}/privacy/retention/run`, { store: "messages", apply: true })).status).toBe(409);
    const rep = await admin.post(`/tenants/${acme}/privacy/retention/run`, {});
    expect(rep.body.items.map((x: { counts: object }) => x.counts)).toEqual([
      { conversations: 1, reminders: 1 },
      { call_records: 2, billing_rows: 1, queue_contacts: 2, call_surveys: 1 },
      { campaign_records: 1 },
      { callback_requests: 1 },
    ]);
    // All stores to 'apply', then run everything.
    for (const s of ["messages", "call_records", "campaign_records", "callback_requests"]) {
      expect((await admin.put(`/tenants/${acme}/privacy/retention/${s}`, { days: 365, mode: "apply" })).status).toBe(200);
    }
    const other = await dbi.admin.query(
      `SELECT (SELECT count(*) FROM chn_conversations WHERE tenant_id = $1) c, (SELECT count(*) FROM dialer_records WHERE tenant_id = $1) d,
              (SELECT string_agg(caller_id_number, ',' ORDER BY id) FROM cdrs WHERE tenant_id = $1) n`, [globex]);
    const run = await admin.post(`/tenants/${acme}/privacy/retention/run`, { apply: true });
    expect(run.status).toBe(200);
    expect(run.body.items.map((x: { mode: string }) => x.mode)).toEqual(["apply", "apply", "apply", "apply"]);
    expect(run.body.items[0].counts).toEqual({ conversations: 1, reminders: 1 });

    // Messages: the old closed chat and its messages are gone; the scheduled reminder stays.
    expect(await one(`SELECT (SELECT count(*) FROM chn_conversations WHERE tenant_id = $1)::int AS c,
                             (SELECT count(*) FROM chn_messages WHERE tenant_id = $1)::int AS m,
                             (SELECT string_agg(status, ',') FROM chn_reminders WHERE tenant_id = $1) AS r`, [acme]))
      .toEqual({ c: 0, m: 0, r: "scheduled" });
    // Calls: old numbers masked, extensions and today's call kept whole.
    const calls = await dbi.admin.query(`SELECT caller_id_number, destination_number, dialed_e164 FROM cdrs WHERE tenant_id = $1 ORDER BY id`, [acme]);
    expect(calls.rows).toEqual([
      { caller_id_number: "5550******", destination_number: "8001", dialed_e164: null },
      { caller_id_number: "1001", destination_number: "0015550******", dialed_e164: "+15550******" },
      { caller_id_number: "+15550194321", destination_number: "8001", dialed_e164: null },
    ]);
    expect(await one("SELECT dialed_e164 FROM call_charges WHERE tenant_id = $1", [acme])).toEqual({ dialed_e164: "+15550******" });
    expect((await dbi.admin.query("SELECT caller_number, caller_name FROM acd_contacts WHERE tenant_id = $1", [acme])).rows)
      .toEqual([{ caller_number: "+15550******", caller_name: null }, { caller_number: "+15550******", caller_name: null }]);
    expect(await one("SELECT caller_number FROM csat_responses WHERE tenant_id = $1", [acme])).toEqual({ caller_number: "+15550******" });
    // Campaigns: the finished record goes with its attempt; the pending one stays. Callbacks: the completed one goes.
    expect(await one(`SELECT (SELECT string_agg(status, ',') FROM dialer_records WHERE tenant_id = $1) AS r,
                             (SELECT count(*) FROM dialer_attempts WHERE tenant_id = $1)::int AS a,
                             (SELECT count(*) FROM api_callback_requests WHERE tenant_id = $1)::int AS cb,
                             (SELECT count(*) FROM dialer_dnc WHERE tenant_id = $1)::int AS dnc`, [acme]))
      .toEqual({ r: "pending", a: 0, cb: 0, dnc: 1 });
    // Globex untouched.
    const after = await dbi.admin.query(
      `SELECT (SELECT count(*) FROM chn_conversations WHERE tenant_id = $1) c, (SELECT count(*) FROM dialer_records WHERE tenant_id = $1) d,
              (SELECT string_agg(caller_id_number, ',' ORDER BY id) FROM cdrs WHERE tenant_id = $1) n`, [globex]);
    expect(after.rows).toEqual(other.rows);
    // A second run finds nothing more (masked numbers are not masked again).
    const again = await admin.post(`/tenants/${acme}/privacy/retention/run`, { apply: true });
    expect(again.body.items[1].counts).toEqual({ call_records: 0, billing_rows: 0, queue_contacts: 0, call_surveys: 0 });
  });

  it("the daily job runs each store once per day in its mode and records it", async () => {
    const keeper = new RetentionKeeper(h.db, 3);
    const first = await keeper.runAll();
    const byTenant = (t: string) => first.filter((x) => x.tenant_id === t).map((x) => [x.run.store, x.run.mode, x.run.trigger]);
    expect(byTenant(globex)).toEqual([["messages", "apply", "schedule"]]);
    expect(byTenant(acme)).toHaveLength(4);
    expect(first.find((x) => x.tenant_id === globex)!.run.counts).toEqual({ conversations: 1, reminders: 1 });
    expect(await one("SELECT count(*)::int AS n FROM chn_conversations WHERE tenant_id = $1", [globex])).toEqual({ n: 0 });
    expect(await keeper.runAll()).toEqual([]);
  });

  it("settings, runs and changes are listed and audited", async () => {
    const r = await admin.get(`/tenants/${acme}/privacy/retention`);
    expect(r.body.stores.every((s: { days: number; mode: string; last_run: { trigger: string } }) =>
      s.days === 365 && s.mode === "apply" && s.last_run.trigger === "schedule")).toBe(true);
    expect(r.body.runs.length).toBeGreaterThanOrEqual(10);
    expect(r.body.runs.some((x: { requested_by?: string }) => "requested_by" in x)).toBe(false);
    const logs = await dbi.admin.query(
      `SELECT action, count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action LIKE 'privacy.retention%' GROUP BY 1 ORDER BY 1`, [acme]);
    expect(logs.rows).toEqual([
      { action: "privacy.retention_applied", n: 12 },
      { action: "privacy.retention_changed", n: 8 },
      { action: "privacy.retention_report", n: 6 },
    ]);
    // No customer number in any run record.
    expect(await one("SELECT count(*)::int AS n FROM privacy_retention_runs WHERE counts::text LIKE '%5550194321%'", [])).toEqual({ n: 0 });
  });
});
