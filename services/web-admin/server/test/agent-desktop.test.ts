import { describe, expect, it } from "vitest";
import { agentSnapshot, ownCall } from "../src/auth/scope.js";
import { commandDone, LiveHub } from "../src/live/hub.js";
import { Problem } from "../src/lib/problem.js";
import { EMERGENCY_ALERT_MS, emergencyAlerts, TenantLive } from "../src/live/projection.js";
import { defaultEmergencyNumbers } from "../src/lib/dialing.js";

/** What an agent sees live, what the desktop says when a command fails, and emergency calls. No database. */
describe("an agent's live view", () => {
  const scope = { extension: "1001", queueIds: new Set(["q1"]), queueNames: new Set(["Sales"]) };
  const agent = (extension: string, call_uuid: string | null) => ({ extension, name: `Agent ${extension}`, state: "busy", call_uuid, handled: 4, talk_seconds: 90, reason: "lunch" });
  const snap = {
    calls: [
      { call_uuid: "mine", agent_extension: "1001", caller_id_number: "111" },
      { call_uuid: "theirs", agent_extension: "1002", caller_id_number: "222" },
      { call_uuid: "waiting", agent_extension: null, caller_id_number: "333" },
    ],
    agents: [agent("1001", "mine"), agent("1002", "theirs")],
    queues: [{ id: "q1", name: "Sales" }, { id: "q2", name: "Support" }, { name: "Sales" }, { name: "Billing" }],
    alerts: [{ call_uuid: "mine" }, { call_uuid: "theirs" }, { agent_extension: "1001" }, { agent_extension: "1002" }],
  };

  it("keeps their calls, queues and alerts, and colleagues' states only", () => {
    const s = agentSnapshot(snap, scope);
    expect(s.calls.map((c) => c.call_uuid)).toEqual(["mine"]);
    expect(s.queues).toEqual([{ id: "q1", name: "Sales" }, { name: "Sales" }]);
    expect(s.alerts).toEqual([{ call_uuid: "mine" }, { agent_extension: "1001" }]);
    expect(s.agents[0]).toEqual(agent("1001", "mine"));
    expect(s.agents[1]).toMatchObject({ extension: "1002", name: "Agent 1002", state: "busy", call_uuid: null, handled: 0, talk_seconds: 0, reason: null });
    expect(JSON.stringify(s)).not.toMatch(/222|333/);
  });

  it("keeps a call they transferred while they wrap it up", () => {
    const moved = { ...snap, calls: [{ call_uuid: "mine", agent_extension: "1002", caller_id_number: "111" }] };
    expect(agentSnapshot(moved, scope).calls).toHaveLength(1);
  });

  it("shows no call to someone without an extension", () => {
    const none = { extension: null, queueIds: new Set<string>(), queueNames: new Set<string>() };
    expect(agentSnapshot(snap, none)).toMatchObject({ calls: [], queues: [], alerts: [] });
    expect(ownCall(none, { agent_extension: null })).toBe(false);
  });
});

describe("agent desktop commands", () => {
  const refusal = (res: Record<string, unknown>) => { try { commandDone(res); } catch (e) { return e as Problem; } return null; };
  it("reports only what the phone system confirmed", () => {
    expect(refusal({ ok: true })).toBeNull();
    expect(refusal({ ok: false, code: "not_your_call" })).toMatchObject({ status: 403, detail: "This call is not on your extension." });
    expect(refusal({ ok: false, code: "call_gone" })?.status).toBe(409);
    expect(refusal({ ok: false, code: "no_acd" })?.status).toBe(503);
    expect(refusal({ ok: false, code: "failed", message: "-ERR internal text" })?.detail).not.toContain("-ERR");
    expect(refusal({})?.status).toBe(502);
  });

  it("never lets a payment that is not hidden look like one that is", () => {
    for (const code of ["not_hidden", "monitored"]) expect(refusal({ ok: false, code })).toMatchObject({ status: 502, detail: expect.stringContaining("Do not ask for card details") });
    expect(refusal({ ok: false, code: "still_paused" })?.detail).toContain("still hidden");
  });

  it("waits longer for a payment than for other commands, and says what a missing answer means", async () => {
    const asked: Array<[string, number]> = [];
    const bus = { subscribe: () => () => {}, request: async (s: string, _e: unknown, ms: number) => { asked.push([s, ms]); throw new Error("timeout"); } };
    const hub = new LiveHub(bus as never, {} as never, { simulate: false });
    const no = await hub.control("t1", "1001", "A", "u1", "payment_start", { call_uuid: "c1" }).catch((e) => e as Problem);
    expect(no).toMatchObject({ status: 503, detail: expect.stringContaining("Do not ask for card details") });
    await expect(hub.control("t1", "1001", "A", "u1", "hold", { call_uuid: "c1" })).rejects.toMatchObject({ detail: expect.not.stringContaining("card") });
    expect(asked).toEqual([["zc.t1.pbx.cmd.payment_start", 20_000], ["zc.t1.pbx.cmd.hold", 5000]]);
    hub.stop();
  });
});

describe("a payment on a live call", () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ specversion: "1.0", id: `${Math.random()}`, type, source: "test", time: new Date().toISOString(), tenantid: "t", data: { call_id: "c1", ...data } }) as never;
  it("is shown as hidden only when the phone system confirmed it", () => {
    const t = new TenantLive();
    const now = () => t.snapshot().calls[0]?.payment ?? null;
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: true }));
    expect(t.snapshot().calls).toHaveLength(0); // an event alone makes no call
    t.apply(ev("zc.call.answered", { answered_by_extension: "1001" }));
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: false }));
    expect(now()).toBe("unsure");
    t.apply(ev("zc.call.payment_pause", { paused: true })); // an older phone system does not say
    expect(now()).toBe("unsure");
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: true }));
    expect(now()).toBe("hidden");
    t.apply(ev("zc.call.started", { started_at: new Date().toISOString() }));
    expect(now()).toBe("hidden");
    expect(TenantLive.fromSnapshot(t.snapshot()).snapshot().calls[0]?.payment).toBe("hidden"); // a reload
    t.apply(ev("zc.call.payment_pause", { paused: false, confirmed: true }));
    expect(now()).toBeNull();
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: true }));
    t.apply(ev("zc.call.ended", {}));
    expect(now()).toBeNull();
  });
});

describe("a payment that is transferred with the customer", () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ specversion: "1.0", id: `${Math.random()}`, type, source: "test", time: new Date().toISOString(), tenantid: "t", data: { call_id: "c1", ...data } }) as never;
  const agent = (t: TenantLive, ext: string) => t.snapshot().agents.find((a) => a.extension === ext);
  it("shows on the next agent's screen", () => {
    const t = new TenantLive();
    t.apply(ev("zc.call.answered", { answered_by_extension: "1001" }));
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: true }));
    t.apply(ev("zc.call.payment_pause", { paused: true, confirmed: true, extension: "1002" }));
    expect(t.snapshot().calls).toHaveLength(1);
    expect(t.snapshot().calls[0]).toMatchObject({ payment: "hidden", agent_extension: "1002", state: "talking" });
    expect(agent(t, "1002")).toMatchObject({ call_uuid: "c1", state: "busy" });
    expect(agent(t, "1001")?.call_uuid).toBeNull();
    t.apply(ev("zc.call.payment_pause", { paused: false, confirmed: true }));
    expect(t.snapshot().calls[0]).toMatchObject({ payment: null, state: "talking" });
  });
  it("also when the customer's leg goes on under its own id, until that leg ends", () => {
    const t = new TenantLive();
    t.apply(ev("zc.call.payment_pause", { call_id: "leg", paused: true, confirmed: false, extension: "1002" }));
    expect(t.snapshot().calls[0]).toMatchObject({ call_uuid: "leg", payment: "unsure", agent_extension: "1002" });
    t.apply(ev("zc.call.payment_pause", { call_id: "leg", paused: false, confirmed: true }));
    expect(agent(t, "1002")?.call_uuid).toBe("leg");
    t.apply(ev("zc.call.payment_pause", { call_id: "leg", paused: false, confirmed: true, ended: true }));
    expect(agent(t, "1002")?.call_uuid).toBeNull();
    expect(t.snapshot().calls.filter((c) => c.state !== "ended")).toHaveLength(0);
  });
});

describe("emergency calls", () => {
  it("raise one critical alert per call, shown for half an hour", () => {
    const t = new TenantLive();
    const at = Date.now();
    const ev = (id: string) => ({ specversion: "1.0", id, type: "zc.call.emergency", source: "test", time: new Date(at).toISOString(), tenantid: "t", data: { call_id: "c1", extension: "1001", number: "997", trunk_id: null } }) as never;
    t.apply(ev("e1"));
    t.apply(ev("e2"));
    const { alerts } = t.snapshot();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "emergency", severity: "critical", message: "Emergency call: extension 1001 dialled 997" });
    expect(emergencyAlerts(alerts, at + EMERGENCY_ALERT_MS - 1)).toHaveLength(1);
    expect(emergencyAlerts(alerts, at + EMERGENCY_ALERT_MS)).toHaveLength(0);
  });
  it("have the country's numbers by default", () => {
    expect(defaultEmergencyNumbers("966")).toEqual(["999", "998", "997", "112", "911"]);
    expect(defaultEmergencyNumbers("971")).toEqual(["999", "998", "997", "112"]);
    expect(defaultEmergencyNumbers(null)).toEqual(["112", "911"]);
  });
});
