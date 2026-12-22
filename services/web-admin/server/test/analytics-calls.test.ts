import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { csvField } from "../src/routes/analytics-calls.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("csvField", () => {
  it("quotes, and defuses spreadsheet formulas but not phone numbers", () => {
    expect(csvField(null)).toBe("");
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvField("@cmd")).toBe("'@cmd");
    expect(csvField("+971501234567")).toBe("+971501234567");
    expect(csvField(-5)).toBe("-5");
  });
});

// All calls for the Analytics page (routes/analytics-calls.ts).
suite("analytics: all calls", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let root: ReturnType<typeof client>;
  let sup: ReturnType<typeof client>;
  let agent: ReturnType<typeof client>;
  const ids: Record<string, string> = {};
  const cdr: Record<string, string> = {};
  const queue = "11111111-1111-4111-8111-111111111111";

  const call = async (key: string, tid: string, o: {
    from: string; to: string; ago: number; talk?: number; cause?: string; recorded?: boolean; cls?: string;
    rpt?: { direction: string; answered_by?: string | null; name?: string; dialled?: string; queue?: string; extensions?: string[] };
  }) => {
    const uuid = randomUUID();
    const start = new Date(Date.now() - o.ago * 60_000);
    const talk = o.talk ?? 0;
    const answer = talk > 0 ? new Date(start.getTime() + 7000) : null;
    const end = new Date(start.getTime() + 7000 + talk * 1000);
    const r = await dbi.admin.query<{ id: string }>(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp,
                         duration, billsec, hangup_cause, recording_path, call_class)
       VALUES ($1, $2, $3, $4, 'default', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id::text`,
      [tid, uuid, o.from, o.to, start, answer, end, 7 + talk, talk, o.cause ?? (talk ? "NORMAL_CLEARING" : "ORIGINATOR_CANCEL"),
        o.recorded ? `/var/lib/freeswitch/recordings/acme.test/${uuid}.wav` : null, o.cls ?? null],
    );
    if (o.rpt) {
      await dbi.admin.query(
        `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions,
                                answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [tid, uuid, o.rpt.direction, o.from, o.rpt.name ?? null, o.rpt.dialled ?? o.to, o.rpt.extensions ?? [], o.rpt.answered_by ?? null,
          o.rpt.queue ?? null, start, answer, end, talk],
      );
    }
    cdr[key] = r.rows[0]!.id;
  };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [t, e, n] of [[acme, "1001", "Alice desk"], [acme, "1002", "Bob"], [acme, "1003", "Lobby phone"], [globex, "1001", "Hank"]] as const) {
      ids[`${t === acme ? "acme" : "globex"}${e}`] = (await root.post(`/tenants/${t}/extensions`, { extension: e, display_name: n })).body.id;
    }
    const user = (t: string, email: string, name: string, roles: string[], sid?: string) =>
      root.post(`/tenants/${t}/users`, { email, display_name: name, roles, password: "Phone-Passw0rd!", ...(sid ? { sip_subscriber_id: sid } : {}) });
    await user(acme, "sup@acme.test", "Sara Supervisor", ["supervisor"]);
    await user(acme, "alice@acme.test", "Alice Agent", ["agent"], ids.acme1001);
    sup = client(h.app);
    await sup.login("sup@acme.test", "Phone-Passw0rd!");
    agent = client(h.app);
    await agent.login("alice@acme.test", "Phone-Passw0rd!");
    await dbi.admin.query("INSERT INTO acd_queues (id, tenant_id, name, display_name, number) VALUES ($1, $2, 'sales', 'Sales', '8000')", [queue, acme]);

    // Oldest first.
    await call("internal", acme, { from: "1001", to: "1002", ago: 300, talk: 65, recorded: true });
    await call("outNoAnswer", acme, { from: "1001", to: "+971501234567", ago: 200, cls: "mobile" });
    await call("missed", acme, { from: "+971509999999", to: "1001", ago: 120, rpt: { direction: "inbound", dialled: "+97145550001" } });
    await call("queue", acme, {
      from: "+971508888888", to: "8000", ago: 60, talk: 30, recorded: true,
      rpt: { direction: "inbound", answered_by: "1002", name: "Fatima Customer", queue, extensions: ["1001", "1002"] },
    });
    await call("busy", acme, { from: "1003", to: "+97142222222", ago: 20, cause: "USER_BUSY", cls: "local" });
    await call("failed", acme, { from: "1003", to: "+97143333333", ago: 10, cause: "UNALLOCATED_NUMBER", cls: "local" });
    await dbi.admin.query(
      `INSERT INTO call_charges (cdr_id, tenant_id, call_uuid, start_stamp, extension, dialed_e164, call_class, billsec, billed_seconds, cost, currency)
       SELECT id, tenant_id, call_uuid, start_stamp, '1001', destination_number, 'mobile', 0, 60, 1.25, 'AED' FROM cdrs WHERE id = $1
       ON CONFLICT (cdr_id) DO UPDATE SET cost = 1.25, currency = 'AED'`, [cdr.outNoAnswer]);
    await call("globex", globex, { from: "+971500000000", to: "1001", ago: 5, talk: 3, rpt: { direction: "inbound", answered_by: "1001" } });
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("is for supervisors and admins only, inside their own company", async () => {
    expect((await agent.get(`/tenants/${acme}/analytics/calls`)).status).toBe(403);
    expect((await sup.get(`/tenants/${globex}/analytics/calls`)).status).toBe(404);
    const r = await sup.get(`/tenants/${acme}/analytics/calls`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: any) => i.id)).toEqual([cdr.failed, cdr.busy, cdr.queue, cdr.missed, cdr.outNoAnswer, cdr.internal]);
  });

  it("works out direction, status, parties, queue and who answered", async () => {
    const r = await sup.get(`/tenants/${acme}/analytics/calls`);
    const by = new Map<string, any>(r.body.items.map((i: any) => [i.id, i]));
    expect(by.get(cdr.internal)).toMatchObject({
      direction: "internal", status: "answered", talk_seconds: 65, ring_seconds: 7, recorded: true,
      from: { number: "1001", extension: "1001", name: "Alice Agent" }, to: { number: "1002", extension: "1002", name: "Bob" },
    });
    expect(by.get(cdr.outNoAnswer)).toMatchObject({
      direction: "outbound", status: "no_answer", call_class: "mobile", to: { number: "+971501234567", name: null }, cost: { amount: 1.25, currency: "AED" },
    });
    expect(by.get(cdr.internal).cost).toBeNull();
    expect(by.get(cdr.missed)).toMatchObject({ direction: "inbound", status: "missed", via: "+97145550001", ring_seconds: null });
    expect(by.get(cdr.queue)).toMatchObject({
      direction: "inbound", status: "answered", queue: { id: queue, name: "Sales" },
      answered_by: { extension: "1002", name: "Bob" }, from: { name: "Fatima Customer" },
    });
    expect(by.get(cdr.busy)).toMatchObject({ direction: "outbound", status: "busy", from: { name: "Lobby phone" } });
    expect(by.get(cdr.failed)).toMatchObject({ status: "failed", hangup_cause: "UNALLOCATED_NUMBER" });
  });

  it("filters, pages both ways and totals the filtered set", async () => {
    const list = async (qs: string) => (await sup.get(`/tenants/${acme}/analytics/calls?${qs}`)).body.items.map((i: any) => i.id);
    expect(await list("direction=inbound")).toEqual([cdr.queue, cdr.missed]);
    expect(await list("direction=outbound,internal&status=answered")).toEqual([cdr.internal]);
    expect(await list("status=missed")).toEqual([cdr.missed]);
    expect(await list("status=busy,failed")).toEqual([cdr.failed, cdr.busy]);
    expect(await list("extension=1002")).toEqual([cdr.queue, cdr.internal]);
    expect(await list(`queue=${queue}`)).toEqual([cdr.queue]);
    expect(await list("q=fatima")).toEqual([cdr.queue]);
    expect(await list("q=5550001")).toEqual([cdr.missed]);
    expect(await list("min_talk=40")).toEqual([cdr.internal]);
    expect(await list("recorded=1")).toEqual([cdr.queue, cdr.internal]);
    expect(await list(`from=${encodeURIComponent(new Date(Date.now() - 90 * 60_000).toISOString())}`)).toEqual([cdr.failed, cdr.busy, cdr.queue]);
    expect(await list("order=oldest&limit=2")).toEqual([cdr.internal, cdr.outNoAnswer]);

    const p1 = await sup.get(`/tenants/${acme}/analytics/calls?limit=4`);
    expect(p1.body.next_cursor).toBeTruthy();
    const p2 = await sup.get(`/tenants/${acme}/analytics/calls?limit=4&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((i: any) => i.id)).toEqual([cdr.outNoAnswer, cdr.internal]);
    expect(p2.body.next_cursor).toBeNull();

    const s = await sup.get(`/tenants/${acme}/analytics/calls/summary`);
    expect(s.body).toMatchObject({
      total: 6, answered: 2, missed: 1, no_answer: 1, busy: 1, failed: 1, inbound: 2, outbound: 3, internal: 1,
      recorded: 2, talk_seconds: 95, avg_talk_seconds: 48, avg_ring_seconds: 7, longest_seconds: 65, unique_callers: 2,
      cost: 1.25, currency: "AED", by_class: { none: 3, mobile: 1, local: 2 },
    });
    expect(await list("call_class=local")).toEqual([cdr.failed, cdr.busy]);
    expect(await list("call_class=none&direction=inbound")).toEqual([cdr.queue, cdr.missed]);
    // The type tabs keep every type's count while one type is picked.
    expect((await sup.get(`/tenants/${acme}/analytics/calls/summary?call_class=local`)).body).toMatchObject({ total: 2, by_class: { none: 3, mobile: 1, local: 2 } });
    expect((await sup.get(`/tenants/${acme}/analytics/calls/summary?direction=inbound`)).body).toMatchObject({ total: 2, answered: 1, missed: 1 });

    for (const bad of ["direction=sideways", "status=great", "extension=abc", "queue=nope", "from=yesterday", "min_talk=-1", "order=random", "call_class=space"]) {
      expect((await sup.get(`/tenants/${acme}/analytics/calls?${bad}`)).status, bad).toBe(422);
    }
  });

  it("exports the filtered calls as CSV and writes it to the audit log", async () => {
    const r = await sup.get(`/tenants/${acme}/analytics/calls?format=csv&direction=inbound`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("text/csv");
    expect(r.headers["content-disposition"]).toMatch(/attachment; filename="calls-.*\.csv"/);
    const text = String(r.body);
    const lines = text.replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toMatch(/^Started,Direction,Status,From number/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("+971508888888");
    expect(lines[1]).toContain("Sales");
    const a = await dbi.admin.query("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'calls.export'", [acme]);
    expect(a.rows[0].detail).toMatchObject({ rows: 2 });
  });
  it("counts queue calls by the agent's answer, not the phone system's", async () => {
    // The phone system answers queue calls itself to play hold music; one caller reaches 1001 after
    // 30 s and talks 40 s, the other hangs up in the queue. Both are older than the calls above.
    const legs = async (agentExt: string | null, ago: number) => {
      const uuid = randomUUID();
      const start = new Date(Date.now() - ago * 60_000);
      const at = (s: number) => new Date(start.getTime() + s * 1000);
      const end = agentExt ? at(70) : at(25);
      const r = await dbi.admin.query<{ id: string }>(
        `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp,
                           duration, billsec, hangup_cause)
         VALUES ($1, $2, '+971507777777', '8000', 'public', $3, $4, $5, $6, $7, 'NORMAL_CLEARING') RETURNING id::text`,
        [acme, uuid, start, at(2), end, agentExt ? 70 : 25, agentExt ? 68 : 23]);
      await dbi.admin.query(
        `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, destination_number, started_at, answered_at, ended_at)
         VALUES ($1, $2, 'inbound', '+971507777777', '8000', $3, $4, $5)`, [acme, uuid, start, at(2), end]);
      await dbi.admin.query(
        `INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, leg_started_at, contact_enqueued_at, answered_at, extension, ended_at, outcome)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9)`,
        [acme, randomUUID(), uuid, queue, at(2), agentExt ? at(30) : null, agentExt, end, agentExt ? "completed" : "abandoned"]);
      return r.rows[0]!.id;
    };
    const took = await legs("1001", 2000);
    const gaveUp = await legs(null, 2001);
    const to = new Date(Date.now() - 1000 * 60_000).toISOString();
    const r = await sup.get(`/tenants/${acme}/analytics/calls?to=${encodeURIComponent(to)}`);
    expect(r.status).toBe(200);
    const by = new Map<string, any>(r.body.items.map((i: any) => [i.id, i]));
    expect(by.get(took)).toMatchObject({
      status: "answered", ring_seconds: 30, talk_seconds: 40, queue: { id: queue, name: "Sales" }, answered_by: { extension: "1001", name: "Alice Agent" },
    });
    expect(by.get(gaveUp)).toMatchObject({ status: "missed", ring_seconds: null, talk_seconds: 0, queue: { id: queue }, answered_by: null });
    expect((await sup.get(`/tenants/${acme}/analytics/calls/summary?to=${encodeURIComponent(to)}`)).body)
      .toMatchObject({ total: 2, answered: 1, missed: 1, talk_seconds: 40 });
  });

  it("counts a caller who only reached the menu apart, with the same totals on every screen", async () => {
    // Bugs 19 and 20: the menu "answers" the line, so these used to count as answered on the dashboard and in Team
    // call history, and differently on Analytics.
    const at = 5000; // minutes ago: before every other call in this file
    await call("menuOnly", acme, { from: "+971501111111", to: "zc_ivr", ago: at, talk: 40, rpt: { direction: "inbound", dialled: "+97145550001" } });
    await call("closed", acme, { from: "+971501111112", to: "zc_play", ago: at - 1, talk: 9, rpt: { direction: "inbound", dialled: "+97145550001" } });
    await call("aiInMenu", acme, { from: "+971501111113", to: "zc_ivr", ago: at - 2, talk: 50, rpt: { direction: "inbound", dialled: "+97145550001" } });
    await call("mailbox", acme, { from: "+971501111114", to: "*991002", ago: at - 3, talk: 12, rpt: { direction: "inbound", dialled: "+97145550001" } });
    await call("person", acme, { from: "+971501111115", to: "zc_ivr", ago: at - 4, talk: 30, rpt: { direction: "inbound", dialled: "+97145550001", answered_by: "1002" } });
    await dbi.admin.query(
      `INSERT INTO rpt_ai_sessions (tenant_id, session_id, call_id, outcome, started_at, ended_at)
       SELECT tenant_id, 'menu-ai', call_uuid::text, 'contained', answer_stamp, end_stamp FROM cdrs WHERE id = $1`, [cdr.aiInMenu]);
    const from = new Date(Date.now() - (at + 5) * 60_000).toISOString(), to = new Date(Date.now() - (at - 6) * 60_000).toISOString();
    const range = `from=${encodeURIComponent(from)}`;
    try {
      const list = await sup.get(`/tenants/${acme}/analytics/calls?${range}&to=${encodeURIComponent(to)}`);
      const status = Object.fromEntries(list.body.items.map((i: any) => [i.id, i.status]));
      expect(status).toEqual({ [cdr.menuOnly!]: "menu_only", [cdr.closed!]: "menu_only", [cdr.aiInMenu!]: "answered", [cdr.mailbox!]: "missed", [cdr.person!]: "answered" });
      const analytics = (await sup.get(`/tenants/${acme}/analytics/calls/summary?${range}&to=${encodeURIComponent(to)}`)).body;
      expect(analytics).toMatchObject({ total: 5, answered: 2, menu_only: 2, missed: 1 });
      expect((await sup.get(`/tenants/${acme}/analytics/calls?${range}&to=${encodeURIComponent(to)}&status=menu_only`)).body.items).toHaveLength(2);

      const history = `/tenants/${acme}/cdrs?${range}&until=${encodeURIComponent(to)}`;
      expect((await sup.get(history + "&metrics=1")).body.metrics).toMatchObject({ total: 5, answered: 2, menu_only: 2, seconds: analytics.talk_seconds });
      const outcomes = async (o: string) => (await sup.get(`${history}&outcome=${o}`)).body.items.map((i: any) => i.id);
      expect(await outcomes("answered")).toEqual([cdr.person, cdr.aiInMenu]);
      expect(await outcomes("menu_only")).toEqual([cdr.closed, cdr.menuOnly]);
      expect(await outcomes("unanswered")).toEqual([cdr.mailbox]);

      // The same calls today, on the company dashboard.
      const before = (await sup.get(`/tenants/${acme}/overview?time_zone=UTC`)).body;
      expect(before.time_zone).toBe("UTC");
      await dbi.admin.query("UPDATE cdrs SET start_stamp = now(), answer_stamp = now(), end_stamp = now() + interval '1 minute' WHERE id = ANY ($1::bigint[])",
        [[cdr.menuOnly, cdr.person]]);
      const after = (await sup.get(`/tenants/${acme}/overview?time_zone=UTC`)).body;
      expect(after.today.calls - before.today.calls).toBe(2);
      expect(after.today.answered - before.today.answered).toBe(1);
      expect(after.today.menu_only - before.today.menu_only).toBe(1);
      expect(after.recent_calls.find((c: any) => c.id === cdr.menuOnly)).toMatchObject({ answered: false, menu_only: true });
    } finally {
      await dbi.admin.query("DELETE FROM cdrs WHERE id = ANY ($1::bigint[])", [[cdr.menuOnly, cdr.closed, cdr.aiInMenu, cdr.mailbox, cdr.person]]);
    }
  });

  it("uses the company's time zone: the reports setting, else business hours, else the viewer's", async () => {
    const zone = async () => (await sup.get(`/tenants/${acme}/overview?time_zone=Asia/Karachi`)).body.time_zone;
    const mine = async () => (await sup.get("/auth/me")).body.tenants.find((t: any) => t.id === acme).time_zone;
    try {
      expect(await zone()).toBe("Asia/Karachi");
      expect(await mine()).toBeNull();
      await dbi.admin.query("INSERT INTO ivr_schedules (tenant_id, name, timezone, created_by, updated_by) VALUES ($1, 'Business hours', 'Asia/Riyadh', 't', 't')", [acme]);
      expect(await zone()).toBe("Asia/Riyadh");
      expect(await mine()).toBe("Asia/Riyadh");
      await dbi.admin.query("INSERT INTO rpt_settings (tenant_id, time_zone) VALUES ($1, 'UTC')", [acme]); // saved without choosing a zone
      expect(await zone()).toBe("Asia/Riyadh");
      await dbi.admin.query("UPDATE rpt_settings SET time_zone = 'Asia/Dubai' WHERE tenant_id = $1", [acme]);
      expect(await zone()).toBe("Asia/Dubai");
      expect((await sup.get(`/tenants/${acme}/overview?time_zone=nonsense`)).status).toBe(200);
    } finally {
      await dbi.admin.query("DELETE FROM rpt_settings WHERE tenant_id = $1", [acme]);
      await dbi.admin.query("DELETE FROM ivr_schedules WHERE tenant_id = $1", [acme]);
    }
  });

  it("hides missing or deleted audio and keeps unindexed legacy audio", async () => {
    const path = `/tenants/${acme}/analytics/calls`;
    const id = cdr.internal;
    const { rows } = await dbi.admin.query(
      `INSERT INTO rec_recordings (tenant_id, call_id, path, status)
       SELECT tenant_id, call_uuid::text, 'acme.test/' || call_uuid::text || '.wav', 'missing'
         FROM cdrs WHERE id = $1 RETURNING id`, [id],
    );
    try {
      const listed = async () => (await sup.get(path + "?recorded=1")).body.items.map((item: { id: string }) => item.id);
      expect(await listed()).toContain(cdr.queue);
      expect(await listed()).not.toContain(id);
      await dbi.admin.query("UPDATE rec_recordings SET status='deleted' WHERE id=$1", [rows[0].id]);
      expect(await listed()).not.toContain(id);
      await dbi.admin.query("UPDATE rec_recordings SET status='ready' WHERE id=$1", [rows[0].id]);
      expect(await listed()).toContain(id);
    } finally {
      await dbi.admin.query("DELETE FROM rec_recordings WHERE id=$1", [rows[0].id]);
    }
  });
});
