import { describe, it, expect } from "vitest";
import { conversation, clock, type Memory } from "../src/routes/admin-conversation.js";
import { grounded, mayChange } from "../src/routes/admin-assistant.js";
import { prepare, checkSaved, type Row } from "../src/routes/admin-actions.js";
const schedule = {
  id: "s",
  name: "Call Center",
  description: "Shared",
  timezone: "Asia/Baghdad",
  weekly: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "07:00", close: "15:00" }],
  holidays: [{ date: "2026-05-26", end_date: "2026-05-31", name: "Eid", recurring: "yearly" }],
};
const agents = ["available", "on_call", "away", "logged_out", null, "available"].map((state, i) => ({
  id: String(i),
  extension: String(1000 + i),
  display_name: "Agent " + i,
  enabled: i !== 5,
  live: state ? { state } : null,
}));
const queues = [{ id: "q", number: "8003", members: ["0", "3"], display_name: "Sales", enabled: true }];
async function call(path: string, method = "GET"): Promise<Row> {
  if (method !== "GET" && !path.endsWith("/preview")) throw Error("unexpected mutation");
  if (path.endsWith("/schedules/s")) return schedule;
  if (path.endsWith("/extensions")) return { items: [{ extension: "1000", id: "1" }] };
  if (path.endsWith("/settings")) return { manual_status: "available", ring_seconds: 30 };
  if (path.endsWith("/phones")) return { online: ["1003"] };
  if (path.includes("/directory")) return { items: agents };
  if (path.endsWith("/snapshot"))
    return {
      calls: [{ state: "ended" }, { state: "talking", caller_id_number: "sensitive", direction: "internal" }],
      queues: [],
      server_time: Date.now(),
    };
  return {
    items: path.includes("schedules")
      ? [schedule, { name: "DEFAULT" }]
      : path.includes("agents")
        ? agents
        : path.includes("queues")
          ? queues
          : [],
  };
}
const local = (s: string, m?: Memory) => conversation(s, m, "t", call, mayChange);
async function run(s: string, m?: Memory) {
  const p = await local(s, m);
  if (!p || !("request" in p)) throw Error(JSON.stringify(p));
  const r =
    p.request.action === "list" || p.request.action === "show" ? p.request : grounded(p.request, p.source);
  return prepare(r, { tid: "t", uid: "u", call, source: p.source, stats: async () => [] });
}
describe("assistant conversation", () => {
  it("answers the exact active agent request and distinguishes registration from availability", async () => {
    const p = await run("active agent ?");
    expect(p.rows?.map((x) => x.extension)).toEqual(["1000", "1001", "1002"]);
    expect(p.summary).toContain("1 status unknown");
    expect(p.summary).toContain("1 available");
    expect(p.write).toBeUndefined();
    expect((await run("Registered extensions")).rows?.map((x) => x.extension)).toEqual(["1003"]);
  });
  it("checks one queue and filters the immediate next question", async () => {
    expect((await run("active agents in queue 8003")).rows).toHaveLength(1);
    expect(
      (await run("available?", { message: "active agent ?", focus: { resource: "agent", target: "" } })).rows,
    ).toHaveLength(1);
    expect((await run("الوكلاء المتاحين")).rows).toHaveLength(1);
  });
  it("never guesses the destination after spelling mistakes", async () => {
    const p = await local("change call cetner shour close 4 pm", { message: "business hours ?" });
    if (!p || !("choices" in p)) throw Error("expected choices");
    expect(p.choices).toEqual([
      "Set schedule Call Center close to 16:00",
      "Set schedule DEFAULT close to 16:00",
    ]);
    const review = await run("Call Center", { message: "", resume: p.resume });
    expect(review.write?.method).toBe("PUT");
    expect(review.write?.body).toEqual({
      ...schedule,
      id: undefined,
      weekly: [{ ...schedule.weekly[0], close: "16:00" }],
    });
    expect(review.risk).toBe(true);
    expect(review.label).toBe("Call Center");
    expect(await checkSaved(review, {}, call)).toBe(false);
  });
  it("keeps weekly days, time zone, description and holiday rules", async () => {
    const p = await run("Set schedule Call Center close to 4:30 pm");
    expect(p.write?.body?.weekly[0].close).toBe("16:30");
    expect(p.write?.body?.weekly[0].open).toBe("07:00");
    expect(p.write?.body?.holidays).toEqual(schedule.holidays);
    expect((await run("غير وقت إغلاق Call Center إلى 4 م")).write?.body?.weekly[0].close).toBe("16:00");
  });
  it.each([
    "Do not change Call Center close to 4 pm",
    "can you set Call Center close to 4pm?",
    "if I change Call Center to 4 pm",
    "change Call Center close 4",
    "set Friday only close 4pm",
    "set schedule Call Center close 25:00",
  ])("does not prepare %s", async (s) =>
    expect((await local(s)) ?? {}).not.toHaveProperty("request.action", "update"),
  );
  it("blocks invalid hours", async () => {
    expect(clock("12 am")).toBe("00:00");
    expect(clock("12 pm")).toBe("12:00");
    await expect(run("set schedule Call Center close 6am")).rejects.toThrow(/later/);
  });
  it("uses the actual selected queue, preserving the other members", async () => {
    const p = await run("Add extension 1001", {
      message: "Show queue 8003",
      focus: { resource: "queue", target: "8003" },
    });
    expect(p.write?.body?.members).toEqual(["0", "3", "1"]);
    expect((await run("set queue 8003 sla to 25 seconds")).write?.body).toEqual({ sla_seconds: 25 });
  });
  it("does not reuse a previous agent as a queue", async () => {
    expect(
      await local("Add extension 1002", { message: "", focus: { resource: "agent", target: "1000" } }),
    ).toBeUndefined();
  });
  it("omits caller data and completed calls", async () => {
    const p = await run("active calls");
    expect(p.rows).toHaveLength(1);
    expect(JSON.stringify(p.rows)).not.toContain("sensitive");
  });
  it("keeps incomplete creation scoped to the original task", async () => {
    const m = {
      message: "Create a user",
      pending: { action: "create", resource: "user", fields: {}, target: "" },
    };
    expect((await local("What are my business hours?", m)) ?? {}).not.toHaveProperty(
      "request.action",
      "create",
    );
    expect(await local("Test Person", m)).toHaveProperty("request.fields.name", "Test Person");
  });

  it.each([
    ["Set queue 8003 overflow to extension 1003", "queue", "update"],
    ["Set queue 8003 strategy to most skilled", "queue", "update"],
    ["Set agent 1001 chat capacity to 10", "agent", "update"],
    ["Change IVR 8001 key 2 to queue 8003", "ivr", "update"],
    ["Create digital receptionist named Support with key 4 for extension 1001", "receptionist", "create"],
    ["Create rate table Support in SAR", "tariff", "create"],
    ["Create DID +966555555555 on trunk Mobile to extension 1001", "did", "create"],
    ["Set extension 1001 no answer to queue 8003", "extension", "update"],
    ["Create agent for extension 1001 named Support", "agent", "create"],
    ["Disable user 1001", "user", "update"],
    ["Create desk phone model VP1 MAC 001122334455 for extension 1001", "device", "create"],
  ])("validates guided wording for %s", async (s, resource, action) => {
    const p = await local(s);
    if (!p || !("request" in p)) throw Error("Expected intent");
    expect(grounded(p.request, p.source)).toMatchObject({ resource, action });
  });
  it("only offers the day editor for day-specific changes", async () =>
    expect(await local("Set Call Center Friday only close 4 pm")).toHaveProperty("choices", [
      "List business hours",
    ]));
  it("keeps cross-service diagnostics scoped to the requested extension", async () => {
    const p = await run("Why is extension 1000 not ringing?");
    expect(p.rows?.some((x) => x.check === "Queue 8003")).toBe(true);
    expect(p.rows?.some((x) => x.value === "No visible registration")).toBe(true);
    expect(p.write).toBeUndefined();
  });
  it("asks before converting polite questions into direct proposals", async () => {
    const p = await local("Can you create a user?");
    expect(p).toMatchObject({ resource: "user", choices: ["create a user"] });
    expect(p).not.toHaveProperty("request");
  });
});
