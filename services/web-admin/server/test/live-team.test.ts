import { describe, expect, it } from "vitest";
import { TenantLive, type LiveMonitor } from "../src/live/projection.js";
import { MONITOR_DEFAULTS, mayListen } from "../src/live/monitoring.js";
import { agentSnapshot, scopeSnapshot } from "../src/auth/scope.js";
import { callBlocked, inView, isMyJoinRing, teamRows, whyNot, type MonitorRule } from "@/lib/liveTeam";
import { AWAY_CHOICES, agentStatus } from "@/lib/presence-status";
import { AWAY_REASONS } from "../src/lib/away.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The live team page's model, the notice to agents, and away reasons. No database. */
const NOW = Date.parse("2026-12-22T09:00:00Z");
const ago = (s: number) => NOW - s * 1000;
const ev = (type: string, data: Record<string, unknown>, at = NOW) => ({ specversion: "1.0", id: `${type}-${JSON.stringify(data)}`, type: `zc.${type}`, source: "test", time: new Date(at).toISOString(), tenantid: "t", data }) as never;
const monitor = (x: Partial<LiveMonitor> = {}): LiveMonitor => ({ id: "m1", call_id: "c1", mode: "listen", state: "active", supervisor_user_id: "u1", supervisor_name: "Basma", agent_extension: "1001", agent_notified: true, since: NOW, ...x });
const rule = (x: Partial<MonitorRule> = {}): MonitorRule => ({ ...MONITOR_DEFAULTS, enabled: true, defaults: false, simulated: false, can_change: false, me: { allowed: true, reason: null, session: null }, ...x });

function floor() {
  const t = new TenantLive();
  const agent = (extension: string, display_name: string, state: string, since: number, x: Record<string, unknown> = {}) =>
    t.apply(ev("agent.state_changed", { extension, display_name, state, since: new Date(since).toISOString(), ...x }));
  const call = (id: string, ext: string, since: number) => {
    t.apply(ev("call.started", { call_id: id, caller_number: "+1", started_at: new Date(since).toISOString() }, since));
    t.apply(ev("call.bridged", { call_id: id, extension: ext, queue_id: "q1", contact_id: `k${id}` }, since));
  };
  agent("1001", "Adel", "available", ago(4000));
  agent("1002", "Dana", "available", ago(4000));
  agent("1003", "Hadi", "away", ago(1000), { reason: "prayer" });
  agent("1004", "Mona", "away", ago(100), { reason: "lunch" });
  agent("1005", "Omar", "wrap_up", ago(200));
  agent("1006", "Rami", "logged_out", ago(9));
  agent("1007", "Zain", "available", ago(9));
  call("c1", "1001", ago(700));
  call("c2", "1002", ago(60));
  t.apply(ev("insight.sentiment_scored", { call_id: "c2", score: -0.7 }));
  return t;
}

describe("live team rows", () => {
  it("puts urgent calls first, then what takes long, and leaves out people who are signed out", () => {
    const rows = teamRows(floor(), MONITOR_DEFAULTS, NOW);
    expect(rows.map((r) => [r.agent.name, r.flags.map((f) => f.kind)])).toEqual([
      ["Dana", ["customer"]], ["Adel", ["long_call"]], ["Omar", ["long_wrap"]], ["Hadi", ["long_away"]], ["Mona", []], ["Zain", []],
    ]);
    expect(rows[1]).toMatchObject({ callSeconds: 700, call: { call_uuid: "c1" } });
    expect(rows.filter((r) => inView(r, "attention"))).toHaveLength(4);
    expect(rows.filter((r) => inView(r, "calls")).map((r) => r.agent.name)).toEqual(["Dana", "Adel"]);
    expect(rows.filter((r) => inView(r, "away")).map((r) => r.agent.name)).toEqual(["Hadi", "Mona"]);
  });
  it("shows the supervisor AI's alert on the call, the most serious one, and not information or emergencies", () => {
    const t = floor();
    t.apply(ev("insight.alert_raised", { alert_id: "a0", call_id: "c1", severity: "info", message: "Note" }));
    expect(teamRows(t, MONITOR_DEFAULTS, NOW).find((r) => r.agent.name === "Adel")!.flags.map((f) => f.kind)).toEqual(["long_call"]);
    t.apply(ev("insight.alert_raised", { alert_id: "a1", call_id: "c1", severity: "critical", message: "Wants to cancel" }));
    t.apply(ev("insight.alert_raised", { alert_id: "a2", call_id: "c1", severity: "warning", message: "Repeat caller" }));
    expect(teamRows(t, MONITOR_DEFAULTS, NOW).find((r) => r.agent.name === "Adel")!.flags[0]).toEqual({ kind: "alert", urgent: true, text: "Wants to cancel" });
  });
  it("follows the company's own limits", () => {
    const rows = teamRows(floor(), { long_call_seconds: 3600, long_away_seconds: 60, long_wrap_seconds: 3600 }, NOW);
    expect(rows.filter((r) => r.flags.length).map((r) => r.agent.name)).toEqual(["Dana", "Hadi", "Mona"]);
  });
  it("offers no call once it has ended, though the agent still wraps it up", () => {
    const t = floor();
    t.apply(ev("call.ended", { call_id: "c1" }));
    t.apply(ev("agent.state_changed", { extension: "1001", display_name: "Adel", state: "wrap_up", contact_id: "kc1" }));
    expect(teamRows(t, MONITOR_DEFAULTS, NOW).find((r) => r.agent.name === "Adel")!.call).toBeNull();
  });
});

describe("who may join", () => {
  it("is nobody by default", () => {
    expect(MONITOR_DEFAULTS).toMatchObject({ enabled: false, notify_agent: true, include_direct_calls: false });
    expect(mayListen(MONITOR_DEFAULTS, ["tenant_admin", "supervisor"])).toBe(false);
    const on = { ...MONITOR_DEFAULTS, enabled: true };
    expect([mayListen(on, ["supervisor"]), mayListen(on, ["agent"]), mayListen({ ...on, who: "admins" }, ["supervisor"]), mayListen({ ...on, who: "admins" }, ["tenant_admin"])]).toEqual([true, false, false, true]);
  });
  it("is said in words", () => {
    expect(whyNot(rule())).toBeNull();
    expect(whyNot(rule({ me: { allowed: false, reason: "off", session: null } }))).toMatch(/An administrator can switch it on/);
    expect(callBlocked(rule(), { queue_id: null, agent_extension: "1001" }, "2001")).toMatch(/queue calls only/);
    expect(callBlocked(rule({ include_direct_calls: true }), { queue_id: null, agent_extension: "1001" }, "2001")).toBeNull();
    expect(callBlocked(rule(), { queue_id: "q1", agent_extension: "2001" }, "2001")).toMatch(/own call/);
  });
});

describe("the browser phone answers by itself", () => {
  it("only the ring the supervisor just asked for", () => {
    const want = { ext: "1001", until: NOW + 20_000 };
    const ring = { direction: "incoming", state: "ringing", peer: "1001", peerName: "Listen: 1001" };
    expect(isMyJoinRing(want, ring, NOW)).toBe(true);
    expect(isMyJoinRing(null, ring, NOW)).toBe(false);
    expect(isMyJoinRing(want, ring, NOW + 20_001)).toBe(false);
    for (const x of [{ peerName: "Adel" }, { peer: "1002" }, { state: "talking" }, { direction: "outgoing" }, { peerName: "Listen: 1002" }]) expect(isMyJoinRing(want, { ...ring, ...x }, NOW)).toBe(false);
  });
});

describe("a supervisor on a call in the live view", () => {
  it("reaches the browser's copy, the agent only when told and joined, and other supervisors in scope", () => {
    const t = floor();
    t.apply(ev("monitor.updated", { ...monitor() }));
    const snap = TenantLive.fromSnapshot(t.snapshot()).snapshot();
    expect(snap.monitors).toHaveLength(1);
    const as = (extension: string, m: LiveMonitor) => agentSnapshot({ ...snap, monitors: [m] }, { extension, queueIds: new Set(["q1"]), queueNames: new Set() }).monitors;
    expect(as("1001", monitor())).toHaveLength(1);
    expect(as("1001", monitor({ agent_notified: false }))).toEqual([]);
    expect(as("1001", monitor({ state: "ringing" }))).toEqual([]);
    expect(as("1002", monitor())).toEqual([]);
    expect(scopeSnapshot(snap, { queueIds: new Set(["q2"]), extensions: new Set(["1002"]) }).monitors).toEqual([]);
    expect(scopeSnapshot(snap, { queueIds: new Set(["q1"]), extensions: new Set() }).monitors).toHaveLength(1);
    t.apply(ev("monitor.updated", { ...monitor({ state: "ended" }) }));
    expect(t.snapshot().monitors).toEqual([]);
  });
});

describe("away reasons", () => {
  it("are the same in the queue service, the console and the words people read", () => {
    const go = readFileSync(resolve(import.meta.dirname, "../../../acd/internal/engine/types.go"), "utf8");
    const map = /AwayReasons = map\[string\]bool\{([^}]+)\}/.exec(go)![1]!;
    expect([...map.matchAll(/"(\w+)": true/g)].map((m) => m[1]).sort()).toEqual([...AWAY_REASONS].sort());
    expect(AWAY_CHOICES.map((c) => c.id)).toEqual([...AWAY_REASONS]);
    expect(agentStatus("away", "prayer")).toEqual({ en: "Away: at prayer", ar: "بعيد: في الصلاة" });
  });
});
