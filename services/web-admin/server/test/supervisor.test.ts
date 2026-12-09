import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LiveAgent, LiveCall, QueueStat } from "../src/live/projection";
import { agentRows, attention, clock, membership, queueAnalyticsQuery, queueLabels, queueReportQuery, queueRows, RULES, SL_TARGET_PCT, totals } from "../../web/src/lib/supervisor";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const q = (p: Partial<QueueStat> & { name: string }): QueueStat => ({
  waiting: 0, longest_wait_since: null, offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, sla_seconds: 20, handle_seconds: 0, ...p,
});
const agent = (ext: string, state: LiveAgent["state"], sinceSec = 10, p: Partial<LiveAgent> = {}): LiveAgent => ({
  extension: ext, name: `Agent ${ext}`, state, since: NOW - sinceSec * 1000, call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false, ...p,
});

describe("supervisor dashboard figures (web/src/lib/supervisor.ts)", () => {
  it("gives no rate when there is nothing to divide by, instead of a fake zero", () => {
    const rows = queueRows(new Map([["q1", q({ id: "q1", name: "Sales" })]]), [], NOW, null);
    expect(rows[0]).toMatchObject({ slPct: null, abandonPct: null, avgTalkSec: null, longestWaitSec: null, members: null });
    const t = totals(rows, new Map([["q1", q({ id: "q1", name: "Sales" })]]));
    expect(t).toMatchObject({ slPct: null, abandonPct: null, avgTalkSec: null, longestWaitSec: null, waiting: 0 });
  });

  it("weights totals by calls, and prefers the ACD's own service level per queue", () => {
    const queues = new Map([
      ["a", q({ id: "a", name: "A", offered: 10, answered: 8, abandoned: 2, answered_in_sla: 8, handle_seconds: 800, service_level_pct: 90 })],
      ["b", q({ id: "b", name: "B", offered: 90, answered: 60, abandoned: 30, answered_in_sla: 30, handle_seconds: 6000 })],
    ]);
    const rows = queueRows(queues, [], NOW, null);
    expect(rows.find((r) => r.key === "a")!.slPct).toBe(90);
    expect(rows.find((r) => r.key === "b")!.slPct).toBeCloseTo(33.33, 1);
    const t = totals(rows, queues);
    // (8 + 30) / (10 + 90): not the average of 90% and 33%.
    expect(t.slPct).toBeCloseTo(38, 5);
    expect(t.abandonPct).toBeCloseTo(32, 5);
    expect(t.avgTalkSec).toBeCloseTo(6800 / 68, 5);
  });

  it("counts members per queue and agents once", () => {
    const m = membership(
      [{ id: "s", members: ["ag1", "ag2"] }, { id: "t", members: ["ag2", "ag3"] }],
      [{ id: "ag1", extension: "101" }, { id: "ag2", extension: "102" }, { id: "ag3", extension: null }],
    );
    expect([...m.get("s")!]).toEqual(["101", "102"]);
    expect([...m.get("t")!]).toEqual(["102"]); // an agent without a phone is not on the voice screens
    const agents = [agent("101", "available"), agent("102", "busy"), agent("103", "away")];
    const rows = queueRows(new Map([["s", q({ id: "s", name: "S" })], ["t", q({ id: "t", name: "T" })]]), agents, NOW, m);
    expect(rows.find((r) => r.key === "s")!.members).toEqual({ total: 2, available: 1, staffed: 2 });
    expect(rows.find((r) => r.key === "t")!.members).toEqual({ total: 1, available: 0, staffed: 1 });
  });

  it("raises attention items by rule, most severe first", () => {
    const queues = new Map([
      ["s", q({ id: "s", name: "Support", waiting: 2, longest_wait_since: NOW - 75_000, offered: 20, answered: 12, abandoned: 8, answered_in_sla: 6 })],
      ["b", q({ id: "b", name: "Billing", offered: 4, answered: 1, abandoned: 3, answered_in_sla: 0 })],
    ]);
    const agents = [agent("101", "busy"), agent("102", "wrap_up", RULES.wrapUpSeconds + 5), agent("103", "ringing", 5)];
    const call: LiveCall = { call_uuid: "c1", caller_id_number: "+1", caller_name: null, queue: "Support", queue_id: "s", language: "en", direction: "inbound", state: "talking", agent_extension: "101", started_at: NOW - 60_000, queued_at: null, answered_at: NOW - 50_000, ended_at: null, sentiment: null, topic: null };
    const items = attention(queueRows(queues, agents, NOW, null), agents, new Map([["c1", call]]), [
      { id: "x", at: NOW - 60_000, severity: "critical", message: "Customer threatens to cancel", call_uuid: "c1" },
      { id: "old", at: NOW - 3_600_000, severity: "critical", message: "old", call_uuid: "c1" },
      { id: "gone", at: NOW - 1000, severity: "warning", message: "ended call", call_uuid: "nope" },
    ], NOW);
    const ids = items.map((i) => i.id);
    expect(ids).toContain("q-noagent-s");
    expect(ids).toContain("q-wait-s"); // 75 s > 20 s threshold, and > 3x: critical
    expect(items.find((i) => i.id === "q-wait-s")!.severity).toBe("critical");
    expect(ids).toContain("q-sl-s"); // 30% with 20 calls
    expect(ids).toContain("q-ab-s");
    expect(ids).not.toContain("q-sl-b"); // only 4 calls: below the minimum sample
    expect(ids).toContain("a-wrap-102");
    expect(ids).not.toContain("a-ring-103");
    expect(ids).toContain("ai-x");
    expect(ids).not.toContain("ai-old");
    expect(ids).not.toContain("ai-gone");
    const firstWarning = items.findIndex((i) => i.severity === "warning");
    expect(items.slice(firstWarning).every((i) => i.severity !== "critical")).toBe(true);
    expect(SL_TARGET_PCT).toBe(80);
  });

  it("links queues that share a display name to their own report and analytics, by queue id", () => {
    const a = { key: "11111111-aaaa-4000-8000-000000000001", id: "11111111-aaaa-4000-8000-000000000001", name: "Sales" };
    const b = { key: "22222222-bbbb-4000-8000-000000000002", id: "22222222-bbbb-4000-8000-000000000002", name: "Sales" };
    expect(queueReportQuery(a)).toBe(`reports?tab=reports&report=queue_performance&filter.queue=${a.id}`);
    expect(queueReportQuery(b)).not.toBe(queueReportQuery(a));
    expect(queueAnalyticsQuery(b)).toBe(`analytics?section=queues&time_period=today&queue=${b.id}`);
    // Simulated queues have no id: the report link falls back to the (encoded) name, analytics to all queues.
    expect(queueReportQuery({ name: "Billing & Collections" })).toBe("reports?tab=reports&report=queue_performance&filter.queue=Billing%20%26%20Collections");
    expect(queueAnalyticsQuery({})).toBe("analytics?section=queues&time_period=today");
    const labels = queueLabels([a, b, { key: "Support", name: "Support" }], new Map([[a.id, "8001"], [b.id, null]]));
    expect(labels.get(a.key)).toBe("Sales (8001)");
    expect(labels.get(b.key)).toBe("Sales (22222222)");
    expect(labels.get("Support")).toBe("Support");
  });

  it("filters and sorts agents", () => {
    const agents = [agent("103", "offline", 9999), agent("101", "available", 30, { name: "Zed" }), agent("102", "busy", 300, { name: "Amy", handled: 4 })];
    expect(agentRows(agents, { states: [], q: "", members: null, sort: "attention" }, NOW).map((a) => a.extension)).toEqual(["102", "101", "103"]);
    expect(agentRows(agents, { states: ["busy"], q: "", members: null, sort: "name" }, NOW).map((a) => a.extension)).toEqual(["102"]);
    expect(agentRows(agents, { states: [], q: "zed", members: null, sort: "name" }, NOW).map((a) => a.extension)).toEqual(["101"]);
    expect(agentRows(agents, { states: [], q: "", members: new Set(["101", "103"]), sort: "extension" }, NOW).map((a) => a.extension)).toEqual(["101", "103"]);
    expect(clock(65)).toBe("1:05");
    expect(clock(3725)).toBe("1:02:05");
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("supervisor dashboard data is scoped by role and company (simulated live feed)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let sup: ReturnType<typeof client>;
  let agentC: ReturnType<typeof client>;

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi, { simulate: true });
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    await root.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Alice" });
    const ext = (await root.get(`/tenants/${acme}/extensions`)).body.items[0];
    await root.post(`/tenants/${acme}/users`, { email: "sup@acme.test", display_name: "Sam Sup", roles: ["supervisor"], password: "Sup-Passw0rd!" });
    await root.post(`/tenants/${acme}/users`, { email: "agent@acme.test", display_name: "Alice", roles: ["agent"], sip_subscriber_id: ext.id, password: "Agent-Passw0rd!" });
    sup = client(h.app);
    agentC = client(h.app);
    expect((await sup.login("sup@acme.test", "Sup-Passw0rd!")).status).toBe(200);
    expect((await agentC.login("agent@acme.test", "Agent-Passw0rd!")).status).toBe(200);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("supervisors read their own company's live queues and agents", async () => {
    const s = await sup.get(`/tenants/${acme}/live/snapshot`);
    expect(s.status).toBe(200);
    expect(Array.isArray(s.body.queues)).toBe(true);
    expect(typeof s.body.server_time).toBe("number");
  });

  it("nobody reads another company's live feed or call list (404 hides that it exists)", async () => {
    expect((await sup.get(`/tenants/${globex}/live/snapshot`)).status).toBe(404);
    expect((await sup.get(`/tenants/${globex}/live/stream`)).status).toBe(404);
    expect((await sup.get(`/tenants/${globex}/analytics/calls/summary`)).status).toBe(404);
    expect((await agentC.get(`/tenants/${globex}/live/snapshot`)).status).toBe(404);
  });

  it("signed-out requests get nothing", async () => {
    const r = await h.app.inject({ method: "GET", url: `/api/v1/tenants/${acme}/live/stream` });
    expect(r.statusCode).toBe(401);
  });

  it("agents can't monitor calls or open the company's call analytics", async () => {
    expect((await agentC.post(`/tenants/${acme}/live/monitor`, { call_uuid: "00000000-0000-4000-8000-000000000000", mode: "listen" })).status).toBe(403);
    expect((await agentC.get(`/tenants/${acme}/analytics/calls/summary`)).status).toBe(403);
    expect((await agentC.get(`/tenants/${acme}/analytics/calls`)).status).toBe(403);
  });

  it("supervisors can open call analytics but not company administration", async () => {
    expect((await sup.get(`/tenants/${acme}/analytics/calls/summary`)).status).not.toBe(403);
    expect((await sup.get(`/tenants/${acme}/audit`)).status).toBe(403);
  });
});
