import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { makeEvent } from "../src/events/envelope.js";
import type { Envelope } from "../src/events/envelope.js";
import { LiveMonitoring } from "../src/live/monitoring.js";

/**
 * Supervisors on live calls (ADR 0060, migration 160) against real PostgreSQL, with a stand-in for the phone
 * system: who may join which call, the record written before anything happens, what each person sees, and what
 * happens when the phone system refuses, goes silent or restarts.
 */
const Q1 = "11111111-1111-4111-8111-111111111111";
const Q2 = "22222222-2222-4222-8222-222222222222";
const CALL = "aaaaaaaa-0000-4000-8000-000000000001";
const CALL2 = "aaaaaaaa-0000-4000-8000-000000000002";
const DIRECT = "aaaaaaaa-0000-4000-8000-000000000003";
const PW = "Monitor-Passw0rd!";

describe.skipIf(!ADMIN_URL)("supervisors on live calls (integration)", () => {
  let dbInfo: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof makeApp>>;
  type C = ReturnType<typeof client>;
  let admin: C, boss: C, lead: C, agent: C, outsider: C, platform: C;
  let tid = "", tid2 = "";
  /** The stand-in phone system. */
  const asked: Array<{ action: string; data: any }> = [];
  let answer: (action: string, data: any) => Record<string, unknown> | Error;
  const leg = async (monitor_id: string, state: string, mode: string, reason?: string, t = tid) => {
    const ev = makeEvent({ tenantId: t, domain: "monitor", event: "leg", source: "service/pbx-control", data: { monitor_id, call_id: CALL, state, mode, ...(reason ? { reason } : {}) } });
    srv.bus.publishLocal(ev.subject, ev.envelope);
    await settle();
  };
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const say = (domain: string, event: string, data: Record<string, unknown>) => {
    const ev = makeEvent({ tenantId: tid, domain, event, source: "service/test", data });
    srv.bus.publishLocal(ev.subject, ev.envelope);
  };
  const talk = (call_id: string, extension: string, queue_id: string | null) => {
    say("call", "started", { call_id, direction: "inbound", caller_number: "+966500000001", started_at: new Date().toISOString() });
    if (queue_id) say("call", "bridged", { call_id, extension, queue_id, contact_id: `k-${call_id}` });
    else say("call", "answered", { call_id, answered_by_extension: extension });
  };
  const audits = async () => (await dbInfo.admin.query("SELECT action, target, detail FROM audit_log WHERE tenant_id = $1 AND action LIKE 'live.monitor.%' ORDER BY id", [tid])).rows;
  const rows = async () => (await dbInfo.admin.query("SELECT * FROM live_monitor_sessions WHERE tenant_id = $1 ORDER BY started_at", [tid])).rows;
  const url = (p = "", t = tid) => `/tenants/${t}/live/monitor${p}`;
  const join = (c: C, mode = "listen", call_uuid = CALL) => c.post(url(), { call_uuid, mode });

  beforeAll(async () => {
    dbInfo = await freshDatabase();
    srv = await makeApp(dbInfo, {});
    Object.defineProperty(srv.bus, "request", { value: async (subject: string, env: Envelope) => {
      const action = subject.split(".").at(-1)!;
      asked.push({ action, data: env.data });
      const r = answer(action, env.data);
      if (r instanceof Error) throw r;
      return r;
    } });
    const root = await bootstrapAdmin(srv.db);
    platform = client(srv.app);
    await platform.login(root.email, root.password);
    tid = (await platform.post("/platform/tenants", { slug: "listen", name: "Listen Co", sip_domain: "listen.test" })).body.id;
    tid2 = (await platform.post("/platform/tenants", { slug: "other", name: "Other Co", sip_domain: "other.test" })).body.id;
    const person = async (t: string, email: string, name: string, roles: string[], extension: string) => {
      const sub = (await platform.post(`/tenants/${t}/extensions`, { extension, display_name: name })).body.id;
      const r = await platform.post(`/tenants/${t}/users`, { email, display_name: name, password: PW, roles, sip_subscriber_id: sub });
      if (r.status !== 201) throw new Error(`${email}: ${r.status} ${JSON.stringify(r.body)}`);
      const c = client(srv.app);
      expect((await c.login(email, PW)).status).toBe(200);
      return c;
    };
    admin = await person(tid, "admin@listen.test", "Amal Admin", ["tenant_admin"], "2000");
    boss = await person(tid, "boss@listen.test", "Basma Boss", ["supervisor"], "2001");
    lead = await person(tid, "lead@listen.test", "Laith Lead", ["supervisor"], "2002");
    agent = await person(tid, "agent@listen.test", "Adel Agent", ["agent"], "1001");
    await person(tid, "agent2@listen.test", "Dana Agent", ["agent"], "1002");
    outsider = await person(tid2, "boss@other.test", "Other Boss", ["supervisor", "tenant_admin"], "2001");
    await dbInfo.admin.query(
      `INSERT INTO acd_queues (id, tenant_id, number, name, display_name, supervisor_extensions) VALUES
         ($2, $1, '8001', 'support', 'Support', '{2002}'), ($3, $1, '8002', 'sales', 'Sales', '{}')`, [tid, Q1, Q2]);
    talk(CALL, "1001", Q1);
    talk(CALL2, "1002", Q2);
    talk(DIRECT, "1002", null);
    talk(CALL2, "1002", Q2); // agent 1002 is on the queue call last
  }, 60_000);
  afterAll(async () => { await srv?.close(); await dbInfo?.drop(); });
  beforeEach(() => {
    asked.length = 0;
    answer = (action, d) => (action === "monitor" ? { ok: true, monitor_id: d.monitor_id, state: "ringing", mode: d.mode } : { ok: true, monitors: [] });
  });

  it("is off until an administrator switches it on, with the agent told and queue calls only", async () => {
    const s = await boss.get(url("/settings"));
    expect(s.body).toMatchObject({ enabled: false, who: "supervisors", notify_agent: true, include_direct_calls: false, defaults: true, can_change: false, me: { allowed: false, reason: "off" } });
    const r = await join(boss);
    expect([r.status, r.body.code]).toEqual([403, "monitoring_off"]);
    expect((await join(admin)).body.code).toBe("monitoring_off");
    expect(asked).toEqual([]);
    expect(await rows()).toEqual([]);
    expect((await boss.put(url("/settings"), { enabled: true })).status).toBe(403);
    expect((await agent.get(url("/settings"))).status).toBe(403);
    expect((await admin.put(url("/settings"), { modes: [] })).status).toBe(422);
    const on = await admin.put(url("/settings"), { enabled: true });
    expect(on.body).toMatchObject({ enabled: true, notify_agent: true, defaults: false, me: { allowed: true } });
    expect((await audits()).at(-1)).toMatchObject({ action: "live.monitor.settings_changed", detail: { enabled: { from: false, to: true } } });
  });

  it("records who, whom and how before the phone system is asked, then what happened", async () => {
    let atAsk: any[] = [];
    let seen: Promise<void> = Promise.resolve();
    const base = answer;
    answer = (a, d) => { if (a === "monitor") seen = audits().then((x) => { atAsk = x; }); return base(a, d); };
    const r = await join(boss);
    await seen;
    expect(r.status).toBe(202);
    expect(atAsk.at(-1)).toMatchObject({ action: "live.monitor.requested", target: `call:${CALL}`, detail: { mode: "listen", agent_extension: "1001", agent_told: true } });
    expect(asked[0]).toEqual({ action: "monitor", data: { monitor_id: r.body.id, call_id: CALL, agent_extension: "1001", supervisor_extension: "2001", mode: "listen", notify_agent: true } });
    // Nobody is told while the supervisor's own phone rings.
    expect((await agent.get(`/tenants/${tid}/live/snapshot`)).body.monitors).toEqual([]);
    await leg(r.body.id, "active", "listen");
    expect((await agent.get(`/tenants/${tid}/live/snapshot`)).body.monitors).toMatchObject([{ supervisor_name: "Basma Boss", mode: "listen", state: "active" }]);
    expect((await join(boss, "whisper")).body.mode).toBe("whisper");
    expect((await join(boss, "barge")).body).toMatchObject({ id: r.body.id, mode: "barge" });
    await leg(r.body.id, "paused", "barge");
    expect((await boss.get(url("/settings"))).body.me.session).toMatchObject({ state: "paused" });
    await leg(r.body.id, "ended", "barge", "call_ended");
    await leg(r.body.id, "ended", "barge", "call_ended");
    const [row] = await rows();
    expect(row).toMatchObject({ state: "ended", end_reason: "call_ended", modes_used: ["listen", "whisper", "barge"], queue_id: Q1, agent_notified: true });
    expect(row.agent_user_id).toBeTruthy();
    expect((await audits()).slice(-5).map((a) => a.action.split(".").pop())).toEqual(["requested", "joined", "mode_changed", "mode_changed", "ended"]);
    expect(JSON.stringify(await rows()) + JSON.stringify(await audits())).not.toContain("966500000001");
    expect((await agent.get(`/tenants/${tid}/live/snapshot`)).body.monitors).toEqual([]);
  });

  it("says why it was refused, and keeps no open session", async () => {
    answer = () => ({ ok: false, code: "unregistered", message: "internal text" });
    const r = await join(boss);
    expect([r.status, r.body.code, r.body.detail]).toEqual([409, "unregistered", "Your phone is not connected. Open your phone, then try again."]);
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "unregistered", joined_at: null });
    answer = (a) => (a === "monitor" ? new Error("timeout") : { ok: true });
    expect((await join(boss)).status).toBe(503);
    expect(asked.at(-1)!.action).toBe("monitor_stop"); // it may still have been carried out
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "no_reply" });
  });

  it("refuses a mode change honestly and keeps the record right", async () => {
    const r = await join(boss);
    await leg(r.body.id, "active", "listen");
    answer = () => ({ ok: false, code: "payment" });
    expect((await join(boss, "barge")).body.code).toBe("payment");
    expect((await rows()).at(-1)).toMatchObject({ mode: "listen", state: "active" });
    expect((await audits()).at(-1)).toMatchObject({ action: "live.monitor.mode_refused", detail: { asked: "barge", stays: "listen" } });
    // Not known in which mode they are: off the call.
    answer = (a) => (a === "monitor" ? new Error("timeout") : { ok: true });
    expect((await join(boss, "barge")).status).toBe(503);
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "no_reply" });
  });

  it("joins only answered queue calls that are not the supervisor's own", async () => {
    // 1002 has a direct call too, which is on screen but not open to listening.
    expect((await join(boss, "listen", DIRECT)).body.code).toBe("direct_call");
    expect((await join(boss, "listen", "aaaaaaaa-0000-4000-8000-00000000dead")).status).toBe(404);
    const waiting = "aaaaaaaa-0000-4000-8000-000000000009";
    say("call", "started", { call_id: waiting, direction: "inbound", caller_number: "1", started_at: new Date().toISOString() });
    expect((await join(boss, "listen", waiting)).body.code).toBe("not_talking");
    const own = "aaaaaaaa-0000-4000-8000-000000000008";
    talk(own, "2001", Q1);
    expect((await join(boss, "listen", own)).body.code).toBe("own_call");
    expect((await agent.post(url(), { call_uuid: CALL2, mode: "listen" })).status).toBe(403);
    expect(asked).toEqual([]);
    await admin.put(url("/settings"), { include_direct_calls: true, modes: ["listen", "whisper"] });
    expect((await join(boss, "listen", DIRECT)).status).toBe(202);
    expect((await join(boss, "barge", DIRECT)).body.code).toBe("mode_off");
    expect((await boss.post(url("/stop"))).body).toEqual({ ok: true });
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "stopped" });
    await admin.put(url("/settings"), { include_direct_calls: false, modes: ["listen", "whisper", "barge"] });
  });

  it("keeps companies apart", async () => {
    expect((await outsider.get(url("/settings"))).status).toBe(404);
    expect((await outsider.post(url(), { call_uuid: CALL, mode: "listen" })).status).toBe(404);
    await outsider.put(url("/settings", tid2), { enabled: true });
    expect((await outsider.post(url("", tid2), { call_uuid: CALL, mode: "listen" })).status).toBe(404);
    expect((await outsider.get(url("/sessions", tid2))).body.items).toEqual([]);
    // An event that names another company's session changes nothing and is answered with a hang-up.
    const r = await join(boss);
    await leg(r.body.id, "ended", "listen", "hung_up", tid2);
    expect((await rows()).at(-1).state).toBe("ringing");
    await leg(r.body.id, "active", "listen", undefined, tid2);
    expect(asked.at(-1)).toMatchObject({ action: "monitor_stop", data: { monitor_id: r.body.id } });
    await boss.post(url("/stop"));
  });

  it("keeps the record open while the phone system has not confirmed that the supervisor is off", async () => {
    const r = await join(boss);
    await leg(r.body.id, "active", "listen");
    const before = answer;
    answer = (action) => (action === "monitor_stop" ? { ok: false, code: "failed" } : { ok: true });
    expect((await boss.post(url("/stop"))).status).toBe(503);
    expect((await rows()).at(-1).state).toBe("active");
    answer = before;
    await leg(r.body.id, "ended", "listen", "failed");
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "failed" });
  });

  it("limits a supervisor to their own queues", async () => {
    await admin.put(`/tenants/${tid}/access-policy`, { supervisors_see: "own_queues" });
    expect((await join(lead, "listen", CALL2)).status).toBe(404);
    const r = await join(lead, "listen", CALL);
    expect(r.status).toBe(202);
    const other = await join(admin, "listen", CALL2);
    const seen = (await lead.get(`/tenants/${tid}/live/snapshot`)).body.monitors.map((m: any) => m.id);
    expect(seen).toEqual([r.body.id]);
    expect((await admin.get(`/tenants/${tid}/live/snapshot`)).body.monitors.map((m: any) => m.id).sort()).toEqual([r.body.id, other.body.id].sort());
    await lead.post(url("/stop"));
    await admin.post(url("/stop"));
    await admin.put(`/tenants/${tid}/access-policy`, { supervisors_see: "company" });
    // Supervisors read their own log, administrators everyone's.
    const names = async (c: C) => new Set((await c.get(url("/sessions"))).body.items.map((x: any) => x.supervisor_name));
    expect(await names(lead)).toEqual(new Set(["Laith Lead"]));
    expect(await names(admin)).toEqual(new Set(["Laith Lead", "Amal Admin", "Basma Boss"]));
  });

  it("gives nothing away to the agent when the company does not tell them", async () => {
    await admin.put(url("/settings"), { notify_agent: false });
    const lines: string[] = [];
    await srv.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (srv.app.server.address() as { port: number }).port;
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/tenants/${tid}/live/stream`, { headers: agent.headers(), signal: ac.signal });
    const reader = res.body!.getReader();
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; lines.push(new TextDecoder().decode(value)); } } catch { /* aborted */ } })();
    await settle();
    lines.length = 0;
    const r = await join(boss);
    expect(asked.at(-1)!.data.notify_agent).toBe(false);
    await leg(r.body.id, "active", "listen");
    await new Promise((f) => setTimeout(f, 1200));
    expect(lines.join("")).toBe(""); // no event, and no refresh at that moment either
    expect((await agent.get(`/tenants/${tid}/live/snapshot`)).body.monitors).toEqual([]);
    expect((await boss.get(`/tenants/${tid}/live/snapshot`)).body.monitors).toHaveLength(1);
    await boss.post(url("/stop"));
    await admin.put(url("/settings"), { notify_agent: true });
    const r2 = await join(boss);
    await leg(r2.body.id, "active", "listen");
    expect(lines.join("")).toContain("zc.monitor.updated");
    ac.abort();
    await pump;
    await boss.post(url("/stop"));
  });

  it("takes people off the call when the rule changes, and closes what the phone system does not know", async () => {
    const r = await join(boss);
    await leg(r.body.id, "active", "listen");
    answer = (a) => ({ ok: true, ...(a === "monitor_list" ? { monitors: [{ monitor_id: r.body.id }, { monitor_id: "99999999-0000-4000-8000-000000000000" }] } : {}) });
    await admin.put(url("/settings"), { who: "admins" });
    expect(asked.filter((a) => a.action === "monitor_stop").map((a) => a.data.monitor_id)).toEqual([r.body.id, "99999999-0000-4000-8000-000000000000"]);
    expect((await rows()).at(-1)).toMatchObject({ state: "ended", end_reason: "not_allowed" });
    expect((await join(boss)).status).toBe(403);
    expect((await boss.get(url("/settings"))).body.me).toMatchObject({ allowed: false, reason: "admins_only" });
    await admin.put(url("/settings"), { who: "supervisors" });

    const again = await join(boss);
    await leg(again.body.id, "active", "listen");
    await dbInfo.admin.query("UPDATE live_monitor_sessions SET started_at = now() - interval '5 minutes' WHERE id = $1", [again.body.id]);
    // The phone system does not answer: nothing is known, nothing is closed.
    answer = () => new Error("timeout");
    const m = new LiveMonitoring(srv.db, srv.bus, srv.live);
    await m.reconcile(tid);
    expect((await rows()).find((x) => x.id === again.body.id).state).toBe("active");
    answer = () => ({ ok: true, monitors: [] });
    await m.reconcile(tid);
    m.stop();
    expect((await rows()).find((x) => x.id === again.body.id)).toMatchObject({ state: "ended", end_reason: "lost" });
  });

  it("finds companies with open sessions after a restart, by a function only", async () => {
    const r = await join(boss);
    const t = await srv.db.platform((c) => c.query("SELECT t FROM live_monitor_open_tenants() AS t"));
    expect(t.rows).toEqual([{ t: tid }]);
    expect((await srv.db.platform((c) => c.query("SELECT 1 FROM live_monitor_sessions"))).rowCount).toBe(0);
    await expect(srv.db.tenant(tid, (c) => c.query("DELETE FROM live_monitor_sessions"))).rejects.toThrow(/permission denied/);
    await boss.post(url("/stop"));
    expect(r.status).toBe(202);
  });
});
