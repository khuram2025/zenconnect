import { describe, expect, it } from "vitest";
import { agentSnapshot, ownCall } from "../src/auth/scope.js";
import { commandDone } from "../src/live/hub.js";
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
