import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * Workforce management (ADR 0163, migrations 163 and 164) against a real database: planning, publishing, adherence,
 * time off and trades, who may do what, and that nothing crosses companies or a limited supervisor's queues.
 * Ann and Bob answer sales; Bob and Cem answer support. Sam supervises, Tess supervises support only.
 */
suite("Workforce management", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "", other = "";
  const c: Record<string, ReturnType<typeof client>> = {};
  const agent: Record<string, string> = {};
  const sales = randomUUID(), support = randomUUID();
  const PW = "Shifts-Passw0rd!";
  const DAY = 86_400_000;
  // Asia/Riyadh has no clock changes: local 09:00 is 06:00 UTC.
  const TZ = "Asia/Riyadh";
  const day = (n: number) => new Date(Date.now() + 3 * 3_600_000 + n * DAY).toISOString().slice(0, 10);
  const W = (path: string) => `/tenants/${acme}/workforce/${path}`;
  const week = (from: string, days = 7) => W(`schedule?from=${from}&days=${days}`);
  const LUNCH = [{ kind: "lunch", offset: 240, minutes: 60 }];
  const add = (who: string, body: Record<string, unknown>) => c[who]!.post(W("shifts"), { start: "09:00", minutes: 480, activities: LUNCH, ...body });
  const publish = async (from: string, days = 7, who = "sam") => {
    const r = await c[who]!.post(W("schedule/publish"), { from, days });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const mine = async (who: string, from: string, days = 7) => (await c[who]!.get(W(`me?from=${from}&days=${days}`))).body;
  const clear = () => dbi.admin.query("TRUNCATE wfm_shifts, wfm_published_shifts, wfm_time_off, wfm_shift_trades; DELETE FROM acd_agent_state_log");

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    other = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    const people: Array<[string, string, string[], string | null]> = [
      ["admin", acme, ["tenant_admin"], null], ["sam", acme, ["supervisor", "agent"], "1009"], ["tess", acme, ["supervisor"], "1008"],
      ["ann", acme, ["agent"], "1001"], ["bob", acme, ["agent"], "1002"], ["cem", acme, ["agent"], "1003"], ["dev", acme, ["developer"], null],
      ["quality", acme, ["quality"], null], ["eve", other, ["tenant_admin", "agent"], "1001"],
    ];
    for (const [name, tid, roles, ext] of people) {
      let sub: string | null = null;
      if (ext) {
        const r = await root.post(`/tenants/${tid}/extensions`, { extension: ext, display_name: name });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        sub = (await dbi.admin.query("SELECT id::text FROM sip_subscribers WHERE tenant_id = $1 AND username = $2", [tid, ext])).rows[0].id;
      }
      expect((await root.post(`/tenants/${tid}/users`, { email: `${name}@x.test`, display_name: name, roles, password: PW })).status).toBe(201);
      if (sub) await dbi.admin.query("UPDATE web_users SET sip_subscriber_id = $2 WHERE email = $1", [`${name}@x.test`, sub]);
      if (sub && name !== "tess") {
        agent[name] = (await dbi.admin.query("INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) VALUES ($1, $2, $3) RETURNING id", [tid, sub, name])).rows[0].id;
      }
      c[name] = client(h.app);
      expect((await c[name]!.login(`${name}@x.test`, PW)).status).toBe(200);
    }
    await dbi.admin.query(
      `INSERT INTO acd_queues (id, tenant_id, name, display_name, number, supervisor_extensions)
       VALUES ($1, $3, 'sales', 'Sales', '8000', '{1009}'), ($2, $3, 'support', 'Support', '8001', '{1008}')`, [sales, support, acme]);
    for (const [q, a] of [[sales, "ann"], [sales, "bob"], [sales, "sam"], [support, "bob"], [support, "cem"]] as const)
      await dbi.admin.query("INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ($1, $2, $3, 1)", [acme, q, agent[a]]);
    await dbi.admin.query("INSERT INTO rpt_settings (tenant_id, time_zone, week_start) VALUES ($1, $2, 0)", [acme, TZ]);
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("lets only planners plan and only administrators set the rules", async () => {
    for (const who of ["ann", "dev", "quality"]) {
      for (const url of [week(day(0)), W("settings"), W("adherence"), W("requests"), W("templates")]) expect((await c[who]!.get(url)).status, `${who} ${url}`).toBe(403);
      expect((await add(who, { agent_ids: [agent.ann], dates: [day(1)] })).status).toBe(403);
    }
    expect((await c.eve!.get(week(day(0)))).status).toBe(404); // another company
    expect((await c.sam!.get(W("settings"))).body).toEqual({ sla_target_pct: 80, max_occupancy_pct: 85, shrinkage_pct: 10, adherence_grace_minutes: 5, trades_need_approval: true });
    const rules = { sla_target_pct: 90, max_occupancy_pct: 80, shrinkage_pct: 15, adherence_grace_minutes: 3, trades_need_approval: true };
    expect((await c.sam!.put(W("settings"), rules)).status).toBe(403);
    expect((await c.admin!.put(W("settings"), { ...rules, sla_target_pct: 100 })).status).toBe(422);
    expect((await c.admin!.put(W("settings"), rules)).body).toEqual(rules);
    expect((await c.sam!.get(W("settings"))).body).toEqual(rules);
  });

  it("keeps shift templates and forecast changes", async () => {
    const t = await c.sam!.post(W("templates"), { name: "Early", start: "07:30", minutes: 480, activities: LUNCH });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ name: "Early", start: "07:30", minutes: 480, activities: LUNCH });
    expect((await c.sam!.post(W("templates"), { name: "Early", start: "08:00", minutes: 60 })).body.code).toBe("template_exists");
    expect((await c.sam!.post(W("templates"), { name: "Bad", start: "08:00", minutes: 120, activities: LUNCH })).body.errors[0].field).toBe("activities");
    expect((await c.sam!.put(W(`templates/${t.body.id}`), { name: "Early", start: "07:00", minutes: 420, activities: [] })).body.start).toBe("07:00");
    expect((await c.sam!.del(W(`templates/${t.body.id}`))).status).toBe(204);
    expect((await c.sam!.del(W(`templates/${t.body.id}`))).status).toBe(404);
    expect((await c.sam!.del(W("templates/nope"))).status).toBe(404);

    const adj = (percent: number, queue_id = sales) => c.sam!.put(W("forecast-adjustments"), { queue_id, day: day(3), percent, note: "Sale" });
    expect((await adj(25)).status).toBe(200);
    expect((await adj(40)).body.percent).toBe(40);
    expect((await dbi.admin.query("SELECT percent, note FROM wfm_forecast_adjustments")).rows).toEqual([{ percent: 40, note: "Sale" }]);
    expect((await adj(0)).status).toBe(200);
    expect((await dbi.admin.query("SELECT 1 FROM wfm_forecast_adjustments")).rowCount).toBe(0);
    expect((await adj(10, randomUUID())).status).toBe(404);
    expect((await c.sam!.put(W("forecast-adjustments"), { queue_id: sales, day: "2026-02-30", percent: 5 })).status).toBe(422);
  });

  it("plans in the company's time zone and refuses a double shift", async () => {
    await clear();
    const r = await add("sam", { agent_ids: [agent.ann, agent.bob], dates: [day(1), day(2)] });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ created: 4, skipped: [] });
    const s = (await c.sam!.get(week(day(0)))).body;
    expect(s).toMatchObject({ time_zone: TZ, week_start: 0, unpublished: 4 });
    expect(s.agents.map((a: any) => a.name)).toEqual(["ann", "bob", "cem", "sam"]);
    expect(s.shifts[0]).toMatchObject({ starts_at: `${day(1)}T06:00:00.000Z`, ends_at: `${day(1)}T14:00:00.000Z`, state: "new", activities: LUNCH });
    // Again, with a third agent: only the new one is planned.
    const again = await add("sam", { agent_ids: [agent.ann, agent.cem], dates: [day(1)], start: "12:00" });
    expect(again.body).toEqual({ created: 1, skipped: [{ agent_id: agent.ann, date: day(1), reason: "overlap" }] });
    const annDay2 = s.shifts.find((x: any) => x.agent_id === agent.ann && x.starts_at.startsWith(day(2)));
    expect((await c.sam!.patch(W(`shifts/${annDay2.id}`), { date: day(1) })).body.code).toBe("shift_overlap");
    expect((await c.sam!.patch(W(`shifts/${annDay2.id}`), { start: "10:00", minutes: 240, activities: [] })).body).toMatchObject({ starts_at: `${day(2)}T07:00:00.000Z`, ends_at: `${day(2)}T11:00:00.000Z` });
    expect((await c.sam!.patch(W(`shifts/${annDay2.id}`), { minutes: 120, activities: LUNCH })).status).toBe(422);
    expect((await add("sam", { agent_ids: [agent.eve], dates: [day(1)] })).status).toBe(404); // another company's agent
    expect((await add("sam", { agent_ids: [agent.ann], dates: [day(5)], minutes: 1200 })).status).toBe(422);
  });

  it("shows agents nothing until it is published, then changes only what changed", async () => {
    expect((await mine("ann", day(0))).shifts).toEqual([]);
    expect(await publish(day(0))).toEqual({ published: 5, removed: 0, trades_cancelled: 0 });
    expect((await mine("ann", day(0))).shifts).toHaveLength(2);
    expect((await c.sam!.get(week(day(0)))).body.unpublished).toBe(0);
    expect(await publish(day(0))).toEqual({ published: 0, removed: 0, trades_cancelled: 0 });
    const s = (await c.sam!.get(week(day(0)))).body.shifts;
    const [a1, a2] = s.filter((x: any) => x.agent_id === agent.ann);
    const b1 = s.find((x: any) => x.agent_id === agent.bob);
    expect((await c.sam!.del(W(`shifts/${a1.id}`))).status).toBe(204);
    expect((await c.sam!.patch(W(`shifts/${b1.id}`), { agent_id: agent.ann })).status).toBe(200); // takes the freed place
    const plan = (await c.sam!.get(week(day(0)))).body;
    expect(plan.removed.map((x: any) => x.id)).toEqual([a1.id]);
    expect(plan.shifts.find((x: any) => x.id === b1.id).state).toBe("changed");
    expect(plan.unpublished).toBe(2);
    expect((await mine("ann", day(0))).shifts.map((x: any) => x.id)).toEqual([a1.id, a2.id]);
    expect(await publish(day(0))).toMatchObject({ published: 1, removed: 1 });
    expect((await mine("ann", day(0))).shifts.map((x: any) => x.id)).toEqual([b1.id, a2.id]);
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'workforce.schedule_published'")).rows[0].n).toBe(3);
  });

  it("copies a week, leaving out days off and what is already planned", async () => {
    await clear();
    await add("sam", { agent_ids: [agent.ann, agent.bob, agent.cem], dates: [day(1)] });
    expect((await c.sam!.post(W("time-off"), { agent_id: agent.bob, kind: "vacation", from: day(8), to: day(9) })).status).toBe(201);
    await add("sam", { agent_ids: [agent.cem], dates: [day(8)], start: "13:00" });
    expect((await c.sam!.post(W("schedule/copy"), { from: day(1), to: day(3) })).status).toBe(422);
    const r = await c.sam!.post(W("schedule/copy"), { from: day(1), to: day(8) });
    expect(r.body.created).toBe(1);
    expect(r.body.skipped.map((x: any) => [x.agent_id, x.date, x.reason]).sort()).toEqual([[agent.bob, day(8), "time_off"], [agent.cem, day(8), "overlap"]].sort());
    const next = (await c.sam!.get(week(day(8)))).body;
    expect(next.shifts.find((x: any) => x.agent_id === agent.ann)).toMatchObject({ starts_at: `${day(8)}T06:00:00.000Z`, activities: LUNCH, state: "new" });
    expect(next.time_off).toHaveLength(1);
  });

  it("keeps the local time when a copied week crosses a clock change", async () => {
    await clear();
    await dbi.admin.query("UPDATE rpt_settings SET time_zone = 'Europe/London' WHERE tenant_id = $1", [acme]);
    try {
      await add("sam", { agent_ids: [agent.ann], dates: ["2027-03-22"] });
      await c.sam!.post(W("schedule/copy"), { from: "2027-03-22", to: "2027-03-29" });
      const got = (await dbi.admin.query("SELECT starts_at, ends_at FROM wfm_shifts ORDER BY starts_at")).rows.map((x) => [x.starts_at.toISOString(), x.ends_at.toISOString()]);
      expect(got).toEqual([["2027-03-22T09:00:00.000Z", "2027-03-22T17:00:00.000Z"], ["2027-03-29T08:00:00.000Z", "2027-03-29T16:00:00.000Z"]]);
    } finally {
      await dbi.admin.query("UPDATE rpt_settings SET time_zone = $2 WHERE tenant_id = $1", [acme, TZ]);
    }
  });

  it("compares the published schedule with what agents did", async () => {
    await clear();
    const now = Date.now();
    const put = (who: string, startMin: number, endMin: number) => dbi.admin.query(
      `WITH s AS (SELECT gen_random_uuid() AS id) INSERT INTO wfm_published_shifts (id, tenant_id, agent_id, starts_at, ends_at)
       SELECT id, $1, $2, $3, $4 FROM s`, [acme, agent[who], new Date(now + startMin * 60_000), new Date(now + endMin * 60_000)]);
    const state = (who: string, st: string, reason: string | null, from: number, to: number | null) => dbi.admin.query(
      "INSERT INTO acd_agent_state_log (tenant_id, agent_id, state, reason, started_at, ended_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [acme, agent[who], st, reason, new Date(now + from * 60_000), to === null ? null : new Date(now + to * 60_000)]);
    await put("ann", -100, 100); await state("ann", "available", null, -101, null);
    await put("bob", -100, 100); await state("bob", "available", null, -100, -20); await state("bob", "away", "break", -20, null);
    await put("cem", -2, 100);
    await state("sam", "available", null, -5000, null);
    const live = (await c.sam!.get(W("adherence"))).body;
    const by = Object.fromEntries(live.items.map((x: any) => [x.name, x]));
    expect(by.ann).toMatchObject({ status: "on_schedule", expected: "work", actual: "working", today: { adherence_pct: 100 } });
    expect(by.bob).toMatchObject({ status: "off_schedule", actual: "break", state: "away", reason: "break", today: { adherence_pct: 80 } });
    expect(Math.round((now - Date.parse(by.bob.off_since)) / 60_000)).toBe(20);
    expect(by.cem).toMatchObject({ status: "grace", actual: "signed_out", state: "logged_out" });
    expect(by.sam).toMatchObject({ status: "not_scheduled", actual: "working", shift: null, today: null });
    const hist = (await c.sam!.get(W(`adherence/history?from=${day(-1)}&days=2`))).body.items;
    const bob = hist.find((x: any) => x.name === "bob");
    expect(bob).toMatchObject({ adherence_pct: 80, conformance_pct: 80, planned_minutes: 100 });
    expect(bob.shifts[0].deviations).toMatchObject([{ expected: "work", actual: "break", minutes: 20 }]);
    // Agents see their own figure, not each other's.
    expect((await mine("bob", day(-1), 2)).adherence.adherence_pct).toBe(80);
    expect(hist.map((x: any) => x.name)).not.toContain("sam");
  });

  it("takes a time-off request from asking to deciding, and covers the shift without deleting it", async () => {
    await clear();
    await add("sam", { agent_ids: [agent.ann], dates: [day(2)] });
    await publish(day(0));
    const ask = (body: Record<string, unknown>) => c.ann!.post(W("me/time-off"), { kind: "vacation", from: day(2), to: day(3), ...body });
    expect((await ask({ to: day(1) })).status).toBe(422);
    expect((await ask({ start: "10:00" })).status).toBe(422);
    expect((await ask({ from: day(-5), to: day(-4) })).status).toBe(422);
    const r = await ask({ note: "Family visit" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "pending", all_day: true, starts_at: new Date(Date.parse(`${day(2)}T00:00:00+03:00`)).toISOString(), ends_at: new Date(Date.parse(`${day(4)}T00:00:00+03:00`)).toISOString() });
    expect((await ask({})).body.code).toBe("time_off_overlap");
    const list = (await c.sam!.get(W("requests"))).body;
    expect(list).toMatchObject({ waiting: 1, names: { [agent.ann!]: "ann" } });
    expect(list.time_off[0]).toMatchObject({ id: r.body.id, shifts: 1 });
    expect((await c.ann!.post(W(`time-off/${r.body.id}/decision`), { approve: true })).status).toBe(403);
    expect((await c.sam!.post(W(`time-off/${r.body.id}/decision`), { approve: true, note: "Enjoy" })).body).toMatchObject({ status: "approved", decision_note: "Enjoy" });
    expect((await c.sam!.post(W(`time-off/${r.body.id}/decision`), { approve: true })).body.code).toBe("already_decided");
    expect((await c.sam!.get(week(day(0)))).body.shifts).toHaveLength(1);
    expect((await add("sam", { agent_ids: [agent.ann], dates: [day(3)] })).body.skipped[0].reason).toBe("time_off");
    // Giving it back brings the shift back.
    expect((await c.bob!.post(W(`me/time-off/${r.body.id}/cancel`))).body.code).toBe("not_open");
    expect((await c.ann!.post(W(`me/time-off/${r.body.id}/cancel`))).body.status).toBe("cancelled");
    expect((await add("sam", { agent_ids: [agent.ann], dates: [day(3)] })).body.created).toBe(1);
    // Part of a day.
    expect((await ask({ from: day(5), to: day(5), start: "13:00", end: "15:00", kind: "personal" })).body).toMatchObject({ all_day: false, starts_at: `${day(5)}T10:00:00.000Z`, ends_at: `${day(5)}T12:00:00.000Z` });
  });

  it("does not let a supervisor approve their own requests", async () => {
    await clear();
    const own = (await c.sam!.post(W("me/time-off"), { kind: "vacation", from: day(3), to: day(3) })).body;
    expect((await c.sam!.post(W(`time-off/${own.id}/decision`), { approve: true })).status).toBe(403);
    expect((await c.sam!.post(W("time-off"), { agent_id: agent.sam, kind: "sick", from: day(6), to: day(6) })).status).toBe(403);
    expect((await c.admin!.post(W(`time-off/${own.id}/decision`), { approve: true })).body.status).toBe("approved");
  });

  it("gives a shift away: offered to all, accepted by one, approved by a supervisor", async () => {
    await clear();
    await add("sam", { agent_ids: [agent.ann], dates: [day(2)] });
    await add("sam", { agent_ids: [agent.sam], dates: [day(2)], start: "12:00" });
    await publish(day(0));
    const shift = (await mine("ann", day(0))).shifts[0];
    // Colleagues share a queue: Cem answers support only, so Ann never sees Cem.
    const opts = (await c.ann!.get(W(`me/trade-options?shift_id=${shift.id}`))).body.colleagues;
    expect(opts.map((x: any) => [x.name, x.free])).toEqual([["bob", true], ["sam", false]]);
    expect((await c.bob!.get(W(`me/trade-options?shift_id=${shift.id}`))).status).toBe(404);
    expect((await c.ann!.post(W("me/trades"), { shift_id: shift.id, to_agent_id: agent.cem })).status).toBe(404);
    expect((await c.ann!.post(W("me/trades"), { shift_id: shift.id, to_agent_id: agent.sam })).body.code).toBe("agent_busy");
    const t = await c.ann!.post(W("me/trades"), { shift_id: shift.id, note: "Doctor" });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ kind: "give", to_agent: null, status: "offered" });
    expect((await c.ann!.post(W("me/trades"), { shift_id: shift.id })).body.code).toBe("trade_open");
    expect((await mine("bob", day(0))).trades).toHaveLength(1);
    expect((await mine("cem", day(0))).trades).toHaveLength(0);
    expect((await c.cem!.post(W(`me/trades/${t.body.id}/accept`))).status).toBe(404);
    expect((await c.ann!.post(W(`me/trades/${t.body.id}/accept`))).status).toBe(404);
    expect((await c.sam!.post(W(`trades/${t.body.id}/decision`), { approve: true })).body.code).toBe("not_accepted");
    expect((await c.bob!.post(W(`me/trades/${t.body.id}/accept`))).body.status).toBe("accepted");
    expect((await mine("ann", day(0))).shifts).toHaveLength(1); // not yet
    expect((await c.sam!.get(W("requests"))).body).toMatchObject({ waiting: 1, trades: [{ can_decide: true }] });
    expect((await c.sam!.post(W(`trades/${t.body.id}/decision`), { approve: true })).body.status).toBe("approved");
    expect((await mine("ann", day(0))).shifts).toHaveLength(0);
    expect((await mine("bob", day(0))).shifts.map((x: any) => x.id)).toEqual([shift.id]);
    expect((await c.sam!.get(week(day(0)))).body.unpublished).toBe(0); // the plan moved with it
  });

  it("exchanges two shifts at once, also at the same time of day, without approval when the company says so", async () => {
    await clear();
    await c.admin!.put(W("settings"), { sla_target_pct: 80, max_occupancy_pct: 85, shrinkage_pct: 10, adherence_grace_minutes: 5, trades_need_approval: false });
    await add("sam", { agent_ids: [agent.ann], dates: [day(2)] });
    await add("sam", { agent_ids: [agent.bob], dates: [day(2)], start: "10:00" });
    await publish(day(0));
    const a = (await mine("ann", day(0))).shifts[0], b = (await mine("bob", day(0))).shifts[0];
    const opts = (await c.ann!.get(W(`me/trade-options?shift_id=${a.id}`))).body.colleagues.find((x: any) => x.name === "bob");
    expect(opts).toMatchObject({ free: false, shifts: [{ id: b.id }] });
    const t = (await c.ann!.post(W("me/trades"), { shift_id: a.id, to_agent_id: agent.bob, return_shift_id: b.id })).body;
    expect(t.kind).toBe("swap");
    expect((await c.bob!.post(W("me/trades"), { shift_id: b.id })).body.code).toBe("trade_open");
    expect((await c.bob!.post(W(`me/trades/${t.id}/accept`))).body.status).toBe("approved");
    expect((await mine("ann", day(0))).shifts[0].id).toBe(b.id);
    expect((await mine("bob", day(0))).shifts[0].id).toBe(a.id);
  });

  it("drops a trade when the schedule changes, and refuses one the plan has moved past", async () => {
    await clear();
    await add("sam", { agent_ids: [agent.ann], dates: [day(2), day(3)] });
    await publish(day(0));
    const [s1, s2] = (await mine("ann", day(0))).shifts;
    const t1 = (await c.ann!.post(W("me/trades"), { shift_id: s1.id, to_agent_id: agent.bob })).body;
    const t2 = (await c.ann!.post(W("me/trades"), { shift_id: s2.id, to_agent_id: agent.bob })).body;
    await c.sam!.patch(W(`shifts/${s1.id}`), { start: "08:00" });
    const refused = await c.bob!.post(W(`me/trades/${t1.id}/accept`));
    expect(refused.body.code).toBe("shift_changed");
    expect((await mine("bob", day(0))).trades.find((x: any) => x.id === t1.id).status).toBe("offered"); // nothing half done
    expect((await publish(day(0))).trades_cancelled).toBe(1);
    expect((await mine("ann", day(0))).trades.find((x: any) => x.id === t1.id)).toMatchObject({ status: "cancelled", closed_note: "The schedule changed" });
    expect((await c.bob!.post(W(`me/trades/${t2.id}/close`))).body.status).toBe("declined");
    expect((await c.ann!.post(W(`me/trades/${t2.id}/close`))).body.code).toBe("not_open");
    await c.admin!.put(W("settings"), { sla_target_pct: 80, max_occupancy_pct: 85, shrinkage_pct: 10, adherence_grace_minutes: 5, trades_need_approval: true });
  });

  it("keeps a supervisor limited to their queues to those agents", async () => {
    await clear();
    await add("sam", { agent_ids: [agent.ann, agent.bob, agent.cem], dates: [day(2)] });
    expect((await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "own_queues" })).status).toBe(200);
    try {
      const s = (await c.tess!.get(week(day(0)))).body;
      expect(s.agents.map((a: any) => a.name)).toEqual(["bob", "cem"]);
      expect(s.queues.map((q: any) => q.name)).toEqual(["Support"]);
      expect(s.shifts).toHaveLength(2);
      expect((await add("tess", { agent_ids: [agent.ann], dates: [day(3)] })).status).toBe(404);
      const anns = (await c.admin!.get(week(day(0)))).body.shifts.find((x: any) => x.agent_id === agent.ann);
      expect((await c.tess!.patch(W(`shifts/${anns.id}`), { start: "08:00" })).status).toBe(404);
      expect((await c.tess!.del(W(`shifts/${anns.id}`))).status).toBe(404);
      expect((await c.tess!.put(W("forecast-adjustments"), { queue_id: sales, day: day(3), percent: 10 })).status).toBe(404);
      expect(await publish(day(0), 7, "tess")).toMatchObject({ published: 2 });
      expect((await mine("ann", day(0))).shifts).toHaveLength(0);
      expect((await c.tess!.get(W("adherence"))).body.items.map((x: any) => x.name)).toEqual(["bob", "cem"]);
    } finally {
      await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "company" });
    }
  });

  it("answers people who take no queue calls with an empty schedule, and keeps companies apart", async () => {
    expect((await c.admin!.get(W(`me?from=${day(0)}`))).body).toMatchObject({ agent: null, shifts: [] });
    expect((await c.admin!.post(W("me/time-off"), { kind: "sick", from: day(1), to: day(1) })).body.code).toBe("not_an_agent");
    expect((await c.eve!.get(`/tenants/${other}/workforce/schedule?from=${day(0)}`)).body).toMatchObject({ shifts: [], agents: [{ name: "eve" }] });
    const seen = await h.db.tenant(other, (tx) => tx.query("SELECT 1 FROM wfm_shifts UNION ALL SELECT 1 FROM wfm_published_shifts UNION ALL SELECT 1 FROM wfm_time_off UNION ALL SELECT 1 FROM wfm_shift_trades"));
    expect(seen.rowCount).toBe(0);
  });
});
