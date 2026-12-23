import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { makeEvent } from "../src/events/envelope.js";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { callInScope, rolesForService, scopeSnapshot } from "../src/auth/scope.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("supervisor scope helpers", () => {
  const s = { queueIds: new Set(["q1"]), extensions: new Set(["1002", "1005"]) };
  it("keeps calls through the queues or answered by its agents", () => {
    expect(callInScope(s, { queue_id: "q1", agent_extension: null })).toBe(true);
    expect(callInScope(s, { queue_id: null, agent_extension: "1002" })).toBe(true);
    expect(callInScope(s, { queue_id: "q2", agent_extension: "1003" })).toBe(false);
    expect(callInScope(s, {})).toBe(false);
  });
  it("cuts the live snapshot down", () => {
    const snap = {
      at: "now",
      calls: [{ call_uuid: "a", queue_id: "q1", agent_extension: null }, { call_uuid: "b", queue_id: "q2", agent_extension: "1003" }],
      agents: [{ extension: "1002" }, { extension: "1003" }],
      queues: [{ id: "q1" }, { id: "q2" }, {}],
      alerts: [{ call_uuid: "a" }, { call_uuid: "b" }, { agent_extension: "1002" }, { agent_extension: "1003" }],
    };
    const r = scopeSnapshot(snap, s);
    expect(r.at).toBe("now");
    expect(r.calls.map((c) => c.call_uuid)).toEqual(["a"]);
    expect(r.agents.map((a) => a.extension)).toEqual(["1002"]);
    expect(r.queues).toEqual([{ id: "q1" }]);
    expect(r.alerts).toEqual([{ call_uuid: "a" }, { agent_extension: "1002" }]);
  });
  it("drops the supervisor role only for services that cannot filter by queue", () => {
    expect(rolesForService(["supervisor", "agent"], s, "recordings")).toEqual(["supervisor", "agent"]); // recordings limits itself
    expect(rolesForService(["supervisor", "agent"], s, "channels")).toEqual(["supervisor", "agent"]); // channels limits itself
    expect(rolesForService(["supervisor"], s, "reporting")).toEqual(["supervisor"]); // reporting limits itself
    expect(rolesForService(["supervisor"], s, "conv-intel")).toEqual(["supervisor"]); // conv-intel limits itself
    expect(rolesForService(["supervisor"], s, "dialer")).toEqual(["supervisor"]);
    expect(rolesForService(["supervisor"], s, "collab")).toEqual(["supervisor"]);
    expect(rolesForService(["supervisor"], null, "conv-intel")).toEqual(["supervisor"]);
  });
});

/**
 * Supervisors limited to their own queues (P6-05, migration 115): the company rule, who it applies to, and what a
 * limited supervisor sees in team call history, recordings, the wallboard and the access report; the areas that cannot
 * be cut down yet refuse them. The default rule changes nothing.
 */
suite("Supervisors scoped by queue (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let root: ReturnType<typeof client>;
  const c: Record<string, ReturnType<typeof client>> = {};
  const ext: Record<string, string> = {};
  const cdr: Record<string, string> = {};
  const callUuid: Record<string, string> = {};
  const sales = randomUUID();
  const support = randomUUID();
  const PW = "Scope-Passw0rd!";

  const call = async (key: string, o: { answered_by: string; queue?: string; recorded?: boolean }) => {
    const uuid = randomUUID();
    const start = new Date(Date.now() - 60 * 60_000 + Object.keys(cdr).length * 60_000);
    const answer = new Date(start.getTime() + 5000);
    const end = new Date(start.getTime() + 65_000);
    const r = await dbi.admin.query<{ id: string }>(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause, recording_path)
       VALUES ($1, $2, '+971500000001', '8000', 'default', $3, $4, $5, 65, 60, 'NORMAL_CLEARING', $6) RETURNING id::text`,
      [acme, uuid, start, answer, end, o.recorded ? `/var/lib/freeswitch/recordings/acme.test/${uuid}.wav` : null]);
    await dbi.admin.query(
      `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, destination_number, extensions, answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
       VALUES ($1, $2, 'inbound', '+971500000001', '8000', $3, $4, $5, $6, $7, $8, 60)`,
      [acme, uuid, [o.answered_by], o.answered_by, o.queue ?? null, start, answer, end]);
    cdr[key] = r.rows[0]!.id;
    callUuid[key] = uuid;
  };
  const list = async (who: string) => {
    const r = await c[who]!.get(`/tenants/${acme}/analytics/calls`);
    expect(r.status).toBe(200);
    return r.body.items.map((i: any) => i.id).sort();
  };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi, { sharedAnswerMs: 60_000 }); // as in production, where people share the start page's figures
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const e of ["1001", "1002", "1003", "1005", "1006"]) {
      ext[e] = (await root.post(`/tenants/${acme}/extensions`, { extension: e, display_name: `Ext ${e}` })).body.id;
    }
    const users: [string, string[], string | undefined][] = [
      ["admin", ["tenant_admin"], undefined], ["sara", ["supervisor"], "1005"], ["sam", ["supervisor"], "1006"],
      ["boss", ["tenant_admin", "supervisor"], "1001"], ["bob", ["agent"], "1002"],
    ];
    for (const [name, roles, e] of users) {
      expect((await root.post(`/tenants/${acme}/users`, {
        email: `${name}@acme.test`, display_name: name, roles, password: PW, ...(e ? { sip_subscriber_id: ext[e] } : {}),
      })).status).toBe(201);
      c[name] = client(h.app);
      expect((await c[name]!.login(`${name}@acme.test`, PW)).status).toBe(200);
    }
    await dbi.admin.query(
      `INSERT INTO acd_queues (id, tenant_id, name, display_name, number, supervisor_extensions) VALUES
         ($1, $3, 'sales', 'Sales', '8000', '{1005}'), ($2, $3, 'support', 'Support', '8001', '{}')`, [sales, support, acme]);
    const agent = (await dbi.admin.query<{ id: string }>(
      "INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) VALUES ($1, $2, 'Bob') RETURNING id", [acme, ext["1002"]])).rows[0]!.id;
    await dbi.admin.query("INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ($1, $2, $3, 1)", [acme, sales, agent]);

    await call("salesQueue", { answered_by: "1002", queue: sales, recorded: true });
    await call("bobDirect", { answered_by: "1002" });
    await call("supportQueue", { answered_by: "1003", queue: support, recorded: true });
    await call("saraOwn", { answered_by: "1005" });
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("defaults to the whole company and only administrators see or change the rule", async () => {
    const g = await c.admin!.get(`/tenants/${acme}/access-policy`);
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ supervisors_see: "company", queues_without_supervisor: ["Support"] });
    expect(g.body.supervisors.map((s: any) => [s.display_name, s.extension, s.queues])).toEqual([["sam", "1006", []], ["sara", "1005", ["Sales"]]]);
    expect(g.body.limited.length).toBeGreaterThan(0);
    expect((await c.sara!.get(`/tenants/${acme}/access-policy`)).status).toBe(403);
    expect((await c.sara!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "company" })).status).toBe(403);
    expect((await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "teams" })).status).toBe(422);
    expect(await list("sara")).toEqual(Object.values(cdr).sort());
    expect((await c.sara!.get(`/tenants/${acme}/coaching/moments`)).status).toBe(200);
  });

  it("limits supervisors to their queues once set, audited and in the settings history", async () => {
    const p = await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "own_queues" });
    expect(p.status).toBe(200);
    expect(p.body.supervisors_see).toBe("own_queues");
    await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "own_queues" }); // unchanged: not audited again
    const a = await dbi.admin.query("SELECT detail FROM audit_log WHERE action = 'security.access_policy_changed'");
    expect(a.rows.map((r) => r.detail)).toEqual([{ supervisors_see: { from: "company", to: "own_queues" } }]);
    const hist = await dbi.admin.query("SELECT count(*)::int AS n FROM cfg_changes WHERE table_name = 'access_policy'");
    expect(hist.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it("shows a limited supervisor only their queue's calls and their agents' calls", async () => {
    expect(await list("sara")).toEqual([cdr.salesQueue, cdr.bobDirect, cdr.saraOwn].sort());
    const s = await c.sara!.get(`/tenants/${acme}/analytics/calls/summary`);
    expect(s.status).toBe(200);
    expect(s.body.total).toBe(3);
    // No queue: only calls they answered themselves.
    expect(await list("sam")).toEqual([]);
    // Administrators, including one who is also a supervisor, still see everything.
    expect(await list("boss")).toHaveLength(4);
    expect(await list("admin")).toHaveLength(4);
  });

  it("limits the start page and the call list the same way, also while others share an answer", async () => {
    const calls = async (who: string) => {
      const o = await c[who]!.get(`/tenants/${acme}/overview?time_zone=UTC`);
      const l = await c[who]!.get(`/tenants/${acme}/cdrs?metrics=1`);
      expect([o.status, l.status]).toEqual([200, 200]);
      const ids = (items: any[]) => items.map((i) => i.id).sort();
      expect(ids(o.body.recent_calls)).toEqual(ids(l.body.items));
      expect(o.body.hourly.reduce((n: number, x: any) => n + x.calls, 0)).toBe(l.body.items.length);
      expect(o.body.today.calls).toBeLessThanOrEqual(l.body.items.length); // the calls are an hour old
      expect(l.body.metrics.total).toBe(l.body.items.length);
      return ids(l.body.items);
    };
    const all = Object.values(cdr).sort();
    const saras = [cdr.salesQueue, cdr.bobDirect, cdr.saraOwn].sort();
    expect(await calls("admin")).toEqual(all);
    expect(await calls("sara")).toEqual(saras);
    expect(await calls("sam")).toEqual([]);
    expect(await calls("boss")).toEqual(all);
    expect((await c.bob!.get(`/tenants/${acme}/overview`)).status).toBe(403);
    expect((await c.bob!.get(`/tenants/${acme}/cdrs`)).status).toBe(403);
  });

  it("limits call costs, usage, quotas, blocks and call alerts to their agents", async () => {
    for (const [i, [type, id]] of ([["extension", "1002"], ["extension", "1003"], ["company", ""]] as const).entries()) {
      await dbi.admin.query("INSERT INTO call_usage VALUES ($1, $2, $3, 'day', (now() AT TIME ZONE 'Asia/Dubai')::date, 'mobile', 1, 60, 1)", [acme, type, id]);
      await dbi.admin.query("INSERT INTO call_quotas (tenant_id, name, subject_type, subject_id, period, max_minutes) VALUES ($1, $2, $3, $4, 'day', 100)", [acme, `Quota ${i}`, type, id]);
      await dbi.admin.query("INSERT INTO call_policy_blocks (tenant_id, subject_type, subject_id, reason, message) VALUES ($1, $2, $3, 'manual', 'Stopped')", [acme, type, id]);
      await dbi.admin.query("INSERT INTO call_policy_alerts (tenant_id, kind, subject_type, subject_id, dedupe_key, message) VALUES ($1, 'blocked', $2, $3, $4, 'Stopped')", [acme, type, id, `k${i}`]);
      if (type === "company") continue;
      await dbi.admin.query(
        `INSERT INTO call_charges (cdr_id, tenant_id, call_uuid, start_stamp, extension, dialed_e164, call_class, billsec, billed_seconds, cost, currency)
         VALUES ($1, $2, gen_random_uuid(), now(), $3, '+971500000009', 'mobile', 60, 60, 1, 'AED')`, [9000 + i, acme, id]);
      // A refused call, for the report's "denied" part.
      await dbi.admin.query(
        `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, caller_extension, destination_number, context, start_stamp, end_stamp, duration, billsec, hangup_cause, route_tag)
         VALUES ($1, gen_random_uuid(), $2, $2, '900', 'default', now(), now(), 0, 0, 'CALL_REJECTED', $3)`, [acme, id, `denied_${id}`]);
    }
    const day = `from=${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 3600e3).toISOString())}`;
    const seen = async (who: string) => {
      const get = async (path: string) => {
        const r = await c[who]!.get(`/tenants/${acme}/call-rules/${path}`);
        expect([path, r.status]).toEqual([path, 200]);
        return r.body;
      };
      const subjects = (rows: any[]) => rows.map((x) => x.subject_id).sort();
      const report = await get(`report?${day}&group_by=extension`);
      const alerts = await get("alerts");
      return {
        charges: (await get("charges")).items.map((x: any) => x.extension).sort(),
        asked: (await get("charges?extension=1003")).items.length,
        report: report.rows.map((x: any) => x.key).sort(),
        days: (await get(`report?${day}&group_by=day`)).rows.reduce((n: number, x: any) => n + x.calls, 0),
        denied: report.denied.map((x: any) => x.reason).sort(),
        usage: subjects((await get("usage?period=day")).rows),
        quotas: subjects((await get("quotas")).items),
        blocks: subjects((await get("blocks")).items),
        alerts: subjects(alerts.items),
        unacknowledged: alerts.unacknowledged,
      };
    };
    const all = {
      charges: ["1002", "1003"], asked: 1, report: ["1002", "1003"], days: 2, denied: ["denied_1002", "denied_1003"],
      usage: ["", "1002", "1003"], quotas: ["", "1002", "1003"], blocks: ["", "1002", "1003"], alerts: ["", "1002", "1003"], unacknowledged: 3,
    };
    const none = { charges: [], asked: 0, report: [], days: 0, denied: [], usage: [], quotas: [], blocks: [], alerts: [], unacknowledged: 0 };
    expect(await seen("admin")).toEqual(all);
    expect(await seen("boss")).toEqual(all);
    expect(await seen("sara")).toEqual({
      charges: ["1002"], asked: 0, report: ["1002"], days: 1, denied: ["denied_1002"], usage: ["1002"], quotas: ["1002"], blocks: ["1002"], alerts: ["1002"], unacknowledged: 1,
    });
    expect(await seen("sam")).toEqual(none);
    await dbi.admin.query("DELETE FROM cdrs WHERE route_tag LIKE 'denied_%'"); // the call lists below count calls
  });

  it("lets a limited supervisor play only in-scope recordings", async () => {
    const play = (who: string, key: string) => c[who]!.get(`/tenants/${acme}/cdrs/${cdr[key]}/recording`);
    expect((await play("sara", "supportQueue")).status).toBe(403);
    const ok = (await play("sara", "salesQueue")).status;
    expect(ok).not.toBe(403);
    expect(ok).toBe((await play("admin", "salesQueue")).status); // same answer as an administrator (no file in tests)
    expect((await play("boss", "supportQueue")).status).not.toBe(403);
  });

  it("answers a limited supervisor's questions about numbers (reporting limits them) but not why-questions", async () => {
    // No reporting service in tests: the question gets past web-admin's check and fails to reach it (503), not 403.
    expect((await c.sara!.post(`/tenants/${acme}/ask`, { question: "How many calls today?" })).status).toBe(503);
    const why = await c.sara!.post(`/tenants/${acme}/ask`, { question: "Why are customers calling about refunds?" });
    expect(why.status).toBe(200);
    expect(why.body).toMatchObject({ kind: "refused", status: "rejected", scope: "own_queues" });
    expect(why.body.message).toMatch(/queues you supervise/);
  });

  it("lets a limited supervisor coach only their team", async () => {
    const base = `/tenants/${acme}/coaching`;
    const m = await dbi.admin.query<{ id: string; call_id: string }>(
      `INSERT INTO coach_moments (tenant_id, call_id, agent_extension, source, kind, title, occurred_at) VALUES
         ($1, $2, '1002', 'manual', 'manual', 'Sales moment', now()), ($1, $3, '1003', 'manual', 'manual', 'Support moment', now())
       RETURNING id::text, call_id`, [acme, callUuid.salesQueue, callUuid.supportQueue]);
    const moment = Object.fromEntries(m.rows.map((r) => [r.call_id, r.id]));
    const titles = async (who: string) => (await c[who]!.get(`${base}/moments?status=all`)).body.items.map((i: any) => i.title).sort();
    expect(await titles("sara")).toEqual(["Sales moment"]);
    expect(await titles("boss")).toEqual(["Sales moment", "Support moment"]);
    expect((await c.sara!.post(`${base}/moments/${moment[callUuid.supportQueue!]}/dismiss`, {})).status).toBe(404);
    // People to coach or share with: their agents and themselves.
    const people = (await c.sara!.get(`${base}/people`)).body.items.map((p: any) => p.name).sort();
    expect(people).toEqual(["bob", "sara"]);
    // Clips only of their team's calls.
    const clip = (key: string) => c.sara!.post(`${base}/clips`, { call_id: callUuid[key], start_ms: 0, end_ms: 5000, title: `Clip ${key}` });
    expect((await clip("supportQueue")).status).toBe(422);
    const k = await clip("salesQueue");
    expect(k.status).toBe(201);
    const adminClip = await c.admin!.post(`${base}/clips`, { call_id: callUuid.supportQueue, start_ms: 0, end_ms: 5000, title: "Support clip" });
    expect(adminClip.status).toBe(201);
    expect((await c.sara!.get(`${base}/clips`)).body.items.map((i: any) => i.title)).toEqual(["Clip salesQueue"]);
    expect((await c.sara!.del(`${base}/clips/${adminClip.body.id}`)).status).toBe(404);
    // Plans only for their agents.
    const ids = Object.fromEntries((await dbi.admin.query<{ display_name: string; id: string }>(
      "SELECT display_name, id::text FROM web_users WHERE tenant_id = $1", [acme])).rows.map((r) => [r.display_name, r.id]));
    const plan = (who: string) => c.sara!.post(`${base}/plans`, { agent_user_id: ids[who], title: `Plan for ${who}`, items: [{ kind: "task", text: "Listen again" }] });
    expect((await plan("sam")).status).toBe(422);
    expect((await plan("bob")).status).toBe(201);
    const bossPlan = await c.boss!.post(`${base}/plans`, { agent_user_id: ids.sam, title: "Plan for sam", items: [{ kind: "task", text: "Read the guide" }] });
    expect(bossPlan.status).toBe(201);
    expect((await c.sara!.get(`${base}/plans`)).body.items.map((p: any) => p.title)).toEqual(["Plan for bob"]);
    expect((await c.sara!.patch(`${base}/plans/${bossPlan.body.id}`, { status: "cancelled" })).status).toBe(404);
    expect((await c.boss!.get(`${base}/plans`)).body.items).toHaveLength(2);
  });

  it("cuts the live snapshot down to their agents", async () => {
    const r = await c.sara!.get(`/tenants/${acme}/live/snapshot`);
    expect(r.status).toBe(200);
    for (const a of r.body.agents) expect(["1002", "1005"]).toContain(a.extension);
    for (const q of r.body.queues) expect(q.id).toBe(sales);
    const all = await c.boss!.get(`/tenants/${acme}/live/snapshot`);
    expect(all.status).toBe(200);
  });

  it("shows an agent only their own calls, their queues and colleagues' states", async () => {
    const own = randomUUID(), other = randomUUID();
    const send = (type: string, data: Record<string, unknown>) => {
      const ev = makeEvent({ tenantId: acme, domain: "call", event: type, data });
      h.bus.publishLocal(ev.subject, ev.envelope);
    };
    send("started", { call_id: own, direction: "inbound", caller_id_number: "+971500000001", started_at: new Date().toISOString() });
    send("answered", { call_id: own, answered_by_extension: "1002" });
    send("started", { call_id: other, direction: "inbound", caller_id_number: "+971500000002", started_at: new Date().toISOString() });
    send("answered", { call_id: other, answered_by_extension: "1003" });
    send("emergency", { call_id: other, extension: "1003", number: "999", trunk_id: null });
    const r = await c.bob!.get(`/tenants/${acme}/live/snapshot`);
    expect(r.status).toBe(200);
    expect(r.body.calls.map((x: any) => x.call_uuid)).toEqual([own]);
    expect(JSON.stringify(r.body)).not.toContain("+971500000002");
    expect(r.body.alerts).toEqual([]);
    for (const q of r.body.queues) expect(q.id).toBe(sales);
    const all = (await c.boss!.get(`/tenants/${acme}/live/snapshot`)).body;
    expect(all.calls.map((x: any) => x.call_uuid).sort()).toEqual([own, other].sort());
    expect(all.alerts[0]).toMatchObject({ kind: "emergency", severity: "critical", message: "Emergency call: extension 1003 dialled 999" });
  });

  it("does not claim a command worked when there is no phone system, and refuses listening in until the company allows it", async () => {
    const act = await c.bob!.post(`/tenants/${acme}/agent/control`, { action: "set_state", state: "away" });
    expect([act.status, act.body.code]).toEqual([503, "phone_system_unavailable"]);
    const call = (await c.boss!.get(`/tenants/${acme}/live/snapshot`)).body.calls[0].call_uuid;
    const m = await c.boss!.post(`/tenants/${acme}/live/monitor`, { call_uuid: call, mode: "listen" });
    expect([m.status, m.body.code]).toEqual([403, "monitoring_off"]);
  });

  it("tells the voice agent the queues of a limited supervisor, and nobody else's", async () => {
    const got: Array<Record<string, unknown>> = [];
    const stub = createServer((req, res) => {
      got.push(JSON.parse(Buffer.from(String(req.headers.authorization).split(".")[1]!, "base64url").toString()));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [], next_cursor: null }));
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    process.env.VOICE_AGENT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      const queues = async (who: string) => {
        expect((await c[who]!.get(`/svc/voice-agent/tenants/${acme}/voice/sessions`)).status).toBe(200);
        return got.at(-1)!.queues;
      };
      expect(await queues("sara")).toEqual(["sales", "8000"]);
      expect(await queues("sam")).toEqual([]); // supervises no queue: no AI calls, not all of them
      expect(await queues("boss")).toBeUndefined(); // an administrator too
      expect(await queues("admin")).toBeUndefined();
    } finally {
      delete process.env.VOICE_AGENT_URL;
      stub.close();
    }
  });

  it("marks limited supervisors in the access report", async () => {
    const r = await c.admin!.get(`/tenants/${acme}/access-report`);
    expect(r.body.supervisors_see).toBe("own_queues");
    const by = Object.fromEntries(r.body.people.map((p: any) => [p.display_name, p.sees]));
    expect(by).toMatchObject({ sara: "own_queues", sam: "own_queues", boss: "company", bob: "company", admin: "company" });
    expect(r.body.notes.join(" ")).toMatch(/only the queues they supervise/);
    const csv = await c.admin!.get(`/tenants/${acme}/access-report.csv`);
    expect(String(csv.body)).toMatch(/sara@acme\.test.*own queues/);
  });

  it("takes effect at once when set back to the whole company", async () => {
    expect((await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "company" })).status).toBe(200);
    expect(await list("sara")).toHaveLength(4);
    expect((await c.sara!.get(`/tenants/${acme}/coaching/moments`)).status).toBe(200);
  });
});
