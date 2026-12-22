import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { makeEvent } from "../src/events/envelope.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("trunk health, quality and event log (028)", () => {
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
    trunk = (await root.post(`/tenants/${acme}/trunks`, { name: "Main", host: "sip.carrier.example", username: "u1", caller_id_mode: "extension", max_channels: 30 })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  const cdr = (o: { dir: string; answered: boolean; billsec?: number; sip?: number; pdd?: number; mos?: number; jitter?: number; loss?: number; ago?: string }) =>
    dbi.admin.query(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec,
                         hangup_cause, trunk_id, direction, sip_code, pdd_ms, mos, jitter_ms, loss_pct)
       VALUES ($1, gen_random_uuid(), '+97142345678', '+97150111222', now() - $2::interval, CASE WHEN $3 THEN now() - $2::interval END,
               now() - $2::interval, $4, $4, 'NORMAL_CLEARING', $5, $6, $7, $8, $9, $10, $11)`,
      [acme, o.ago ?? "0 minutes", o.answered, o.billsec ?? 0, trunk, o.dir, o.sip ?? (o.answered ? 200 : 486), o.pdd ?? null, o.mos ?? null, o.jitter ?? null, o.loss ?? null],
    );

  it("creating and editing a trunk writes config events", async () => {
    await root.patch(`/tenants/${acme}/trunks/${trunk}`, { max_cps: 5, password: "x" });
    const r = await root.get(`/tenants/${acme}/trunks/${trunk}/events`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((e: any) => [e.kind, e.detail])).toEqual([
      ["config_changed", "Settings changed: max_cps, password"],
      ["config_changed", "Created"],
    ]);
  });

  it("health: totals, ASR, ACD, PDD, MOS and worst calls from cdrs", async () => {
    await cdr({ dir: "inbound", answered: true, billsec: 60, mos: 4.3, jitter: 3, loss: 0 });
    await cdr({ dir: "outbound", answered: true, billsec: 120, pdd: 1800, mos: 3.1, jitter: 40, loss: 4 });
    await cdr({ dir: "outbound", answered: false, sip: 503, pdd: 2200 });
    await cdr({ dir: "outbound", answered: true, billsec: 30, ago: "3 days" });
    const r = await root.get(`/tenants/${acme}/trunks/${trunk}/health?range=24h`);
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ attempted: 3, answered: 2, inbound: 1, outbound: 2, acd_sec: 90, asr: 66.7, mos_avg: 3.7, poor_calls: 1, pdd_p50_ms: 2000 });
    expect(r.body.series).toHaveLength(25);
    expect(r.body.sip_codes).toEqual([{ sip_code: 503, calls: 1 }]);
    expect(r.body.worst_calls[0]).toMatchObject({ mos: 3.1, loss_pct: 4 });
    expect(r.body.limits).toEqual({ total: 30, inbound: null, outbound: null });
    expect(r.body.live).toBeNull();
    const week = await root.get(`/tenants/${acme}/trunks/${trunk}/health?range=7d`);
    expect(week.body.totals.attempted).toBe(4);
  });

  it("uptime from up/down events; phone-side events show in the log", async () => {
    await dbi.admin.query(
      `INSERT INTO trunk_events (tenant_id, trunk_id, at, kind, severity, detail) VALUES
         ($1, $2, now() - interval '30 hours', 'up', 'info', NULL),
         ($1, $2, now() - interval '6 hours', 'down', 'error', 'OPTIONS timeout'),
         ($1, $2, now() - interval '3 hours', 'up', 'info', NULL)`,
      [acme, trunk],
    );
    const r = await root.get(`/tenants/${acme}/trunks/${trunk}/health`);
    expect(r.body.uptime_pct).toBe(87.5);
    const errs = await root.get(`/tenants/${acme}/trunks/${trunk}/events?severity=error`);
    expect(errs.body.items.map((e: any) => e.detail)).toEqual(["OPTIONS timeout"]);
    const page = await root.get(`/tenants/${acme}/trunks/${trunk}/events?limit=2`);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.next_cursor).toBeTruthy();
  });

  it("live channels come from the phone system's usage event and go stale", async () => {
    const ev = makeEvent({ tenantId: acme, domain: "pbx", event: "trunk.usage", data: { trunks: [{ trunk_id: trunk, in: 3, out: 2 }] } });
    h.bus.publishLocal(ev.subject, ev.envelope);
    const r = await root.get(`/tenants/${acme}/trunks-usage`);
    expect(r.body.reporting).toBe(true);
    expect(r.body.items[0].live).toMatchObject({ in: 3, out: 2, total: 5 });
    expect((await root.get(`/tenants/${acme}/trunks/${trunk}/health`)).body.live.total).toBe(5);
  });

  it("isolates live trunk history, returns the last answer and keeps old replies distinct", async () => {
    await dbi.admin.query("UPDATE sip_trunks SET enabled=true WHERE id=$1",[trunk]);
    await dbi.admin.query(`INSERT INTO trunk_samples(tenant_id,trunk_id,state,detail,code,rtt_ms)
      VALUES ($1,$2,'up','answered',200,23)`,[acme,trunk]);
    await dbi.admin.query(`INSERT INTO trunk_samples(tenant_id,trunk_id,state,detail,link)
      VALUES ($1,$2,'down','link down',false)`,[acme,trunk]);
    const result=await root.get(`/tenants/${acme}/trunk-monitor`);
    expect(result.status).toBe(200);
    expect(result.body.items[0]).toMatchObject({trunk_id:trunk,code:200,rtt_ms:23,
      history:[expect.objectContaining({state:"down",link:false,code:null}),expect.objectContaining({state:"up"})]});
    expect(result.body.items[0].inbound_at).toBeTruthy();
    expect(result.body.items[0].outbound_at).toBeTruthy();
    expect((await root.get(`/tenants/${globex}/trunk-monitor`)).body.items).toEqual([]);
    await dbi.admin.query("UPDATE sip_trunks SET enabled=false WHERE id=$1",[trunk]);
    expect((await root.get(`/tenants/${acme}/trunk-monitor`)).body.items).toEqual([]);
    await dbi.admin.query("UPDATE sip_trunks SET enabled=true WHERE id=$1",[trunk]);
  });

  it("a trunk that carried calls is not down: the feed says when it last did, and when it was last up", async () => {
    await cdr({ dir: "inbound", answered: false, ago: "2 hours" });
    const read = async () => (await root.get(`/tenants/${acme}/trunk-monitor`)).body.items[0];
    const r = await read();
    expect(Date.now() - Date.parse(r.last_call_at)).toBeLessThan(24 * 3600_000);
    expect(r.last_up_at).toBeTruthy();
    // Only refused outgoing calls, or older ones: nothing shows that the trunk works.
    await dbi.admin.query("DELETE FROM cdrs WHERE trunk_id = $1", [trunk]);
    await cdr({ dir: "outbound", answered: false, sip: 503 });
    await cdr({ dir: "inbound", answered: true, billsec: 5, ago: "3 days" });
    expect((await read()).last_call_at).toBeNull();
  });

  it("check needs the phone system; other tenants can't see the trunk", async () => {
    const r = await root.post(`/tenants/${acme}/trunks/${trunk}/check`, {});
    expect(r.status).toBe(503);
    expect((await root.get(`/tenants/${globex}/trunks/${trunk}/health`)).status).toBe(404);
    expect((await root.get(`/tenants/${globex}/trunks/${trunk}/events`)).status).toBe(404);
  });
});
