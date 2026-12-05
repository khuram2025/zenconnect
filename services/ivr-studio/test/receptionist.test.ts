import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { MemoryPublisher } from "../src/events/index.js";
import { MockFlowGenerator } from "../src/generator/index.js";
import { assistantTurn, normalizeSpec, type AssistantModel, type ChatMessage } from "../src/receptionist/assistant.js";
import { applyMessage, parseDates, type AssistantContext } from "../src/receptionist/parse.js";
import { compileReceptionist, newSpec, type ReceptionistSpec } from "../src/receptionist/spec.js";
import { createApp } from "../src/server.js";
import { runTests, simulate } from "../src/simulator/index.js";
import { MemoryFlowStore } from "../src/store/memory.js";
import { validateFlow } from "../src/validator/index.js";

const ctx: AssistantContext = {
  queues: [{ name: "sales", number: "8001" }, { name: "support", number: "8002" }],
  extensions: [{ number: "1000", name: "Reception" }, { number: "1002", name: "Sara Khan" }],
  numbers: [{ id: "d1", e164: "+97142345678", target_type: "extension", target_value: "1000" }],
};
const NOW = new Date("2026-12-05T12:00:00Z");

function chat(lines: string[], c: AssistantContext = ctx): ReceptionistSpec {
  let spec: ReceptionistSpec = newSpec();
  for (const l of lines) spec = applyMessage(spec, l, c, NOW).spec;
  return spec;
}

function compiledOk(spec: ReceptionistSpec) {
  const { flow } = compileReceptionist(spec);
  const v = validateFlow(flow);
  assert.ok(v.ok, JSON.stringify(v.issues.filter((i) => i.severity === "error")));
  const t = runTests(flow);
  assert.equal(t.failed, 0, JSON.stringify(t.results.filter((r) => !r.ok).map((r) => [r.name, r.failures])));
  return flow;
}

describe("receptionist chat understanding", () => {
  it("builds a whole receptionist from one description", () => {
    const r = applyMessage(
      undefined,
      "We are Acme Trading. Press 1 for sales, 2 for support at extension 1002, and 0 for the receptionist at 1000. We're open Sunday to Thursday 8am to 5pm. After hours send them to voicemail 1000. Use +971 4 234 5678.",
      ctx,
      NOW,
    );
    const s = r.spec;
    assert.equal(s.company, "Acme Trading");
    assert.deepEqual(
      s.options.map((o) => [o.key, o.label, o.target]),
      [
        ["1", "sales", { type: "queue", queue: "sales" }],
        ["2", "support", { type: "extension", extension: "1002" }],
        ["0", "receptionist", { type: "extension", extension: "1000" }],
      ],
    );
    assert.deepEqual(s.hours, { mode: "own", timezone: "Asia/Dubai", weekly: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }], holidays: [] });
    assert.deepEqual(s.after_hours.then, { type: "voicemail", extension: "1000" });
    assert.deepEqual(r.actions, [{ type: "assign_number", e164: "+97142345678", did_id: "d1", previous: "extension 1000" }]);
    const flow = compiledOk(s);
    // Calls in hours reach sales; after hours reach voicemail; dialling 1002 rings Sara.
    assert.equal(simulate(flow, { schedules: { business_hours: "open" }, events: [{ dtmf: "1" }] }).target, "queue:sales");
    assert.equal(simulate(flow, { schedules: { business_hours: "closed" }, events: [] }).target, "voicemail:1000");
    assert.equal(simulate(flow, { schedules: { business_hours: "open" }, events: [{ dtmf: "1002" }] }).target, "extension:1002");
  });

  it("edits step by step", () => {
    const s = chat([
      "This is Globex. 1 for sales, 2 for support",
      "for billing press 3 to extension 1005",
      "remove option 2",
      "make billing option 2",
      "send sales to Sara",
      'change the greeting to "Welcome to Globex, how can we help?"',
      "add Arabic too and let callers choose their language",
      "press 9 to repeat",
      "callers can dial extensions directly any time",
      "if nobody answers send them to voicemail 1000",
      "if they don't press anything send them to the operator at extension 1000",
    ]);
    assert.deepEqual(
      s.options.map((o) => [o.key, o.label, o.target.type === "extension" ? o.target.extension : o.target.type]),
      [
        ["1", "sales", "1002"],
        ["2", "billing", "1005"],
      ],
    );
    assert.equal(s.greeting!.en, "Welcome to Globex, how can we help?");
    assert.deepEqual(s.languages, ["en", "ar"]);
    assert.equal(s.language_menu, true);
    assert.deepEqual(s.no_answer.then, { type: "voicemail", extension: "1000" });
    assert.deepEqual(s.no_input, { type: "extension", extension: "1000" });
    const flow = compiledOk(s);
    const menu = flow.nodes.find((n) => n.id === "menu");
    assert.match(JSON.stringify(menu), /للمبيعات/);
  });

  it("handles hours, holidays and holiday packs", () => {
    const s = chat(["Monday to Friday 9 to 6", "closed on 24-26 December for Christmas", "on 31 Dec we are open only 9am to 1pm, closed for New Year's Eve", "add the UK bank holidays", 'on holidays play "We are closed for the holiday" and hang up']);
    assert.equal(s.hours.mode, "own");
    const h = s.hours.mode === "own" ? s.hours : undefined;
    assert.deepEqual(h!.weekly, [{ days: ["mon", "tue", "wed", "thu", "fri"], open: "09:00", close: "18:00" }]);
    const xmas = h!.holidays.find((x) => x.name === "Christmas")!;
    assert.deepEqual([xmas.date, xmas.end_date], ["2026-12-24", "2026-12-26"]);
    const nye = h!.holidays.find((x) => x.date === "2026-12-31")!;
    assert.deepEqual(nye.hours, [{ open: "09:00", close: "13:00" }]);
    assert.ok(h!.holidays.some((x) => x.name === "Good Friday"));
    assert.equal(s.holiday!.message!.en, "We are closed for the holiday");
    const flow = compiledOk(s);
    assert.equal(simulate(flow, { now: "2026-12-25T10:00:00Z", events: [] }).visited_nodes.includes("holiday"), true);
  });

  it("uses a shared schedule and turns 'closed now' into a confirmable action", () => {
    const c: AssistantContext = { ...ctx, schedules: [{ id: "5b1f0d9c-0000-4000-8000-000000000001", name: "Head office", timezone: "Asia/Dubai" }] };
    let r = applyMessage(undefined, "Use the Head office hours", c, NOW);
    assert.deepEqual(r.spec.hours, { mode: "shared", schedule_id: "5b1f0d9c-0000-4000-8000-000000000001", schedule_name: "Head office" });
    r = applyMessage(r.spec, "closed on 2 December for National Day", c, NOW);
    assert.equal(r.actions[0]!.type, "add_holidays");
    r = applyMessage(r.spec, "we are closed for the rest of the day because of the storm", c, NOW);
    assert.equal(r.actions[0]!.type, "set_override");
    r = applyMessage(r.spec, "reopen", c, NOW);
    assert.deepEqual(r.actions, [{ type: "clear_override", schedule_id: "5b1f0d9c-0000-4000-8000-000000000001" }]);
  });

  it("refuses numbers the business doesn't have", () => {
    const r = applyMessage(undefined, "use the number +44 20 7946 0000", ctx, NOW);
    assert.equal(r.actions.length, 0);
    assert.match(r.problems[0]!, /Phone lines/);
  });

  it("reads dates", () => {
    assert.deepEqual(parseDates("closed on 2026-12-24 to 2026-12-26", NOW), [{ date: "2026-12-24", end_date: "2026-12-26" }]);
    assert.deepEqual(parseDates("Dec 25th", NOW), [{ date: "2026-12-25" }]);
    assert.deepEqual(parseDates("1 January 2027", NOW), [{ date: "2027-01-01" }]);
    assert.deepEqual(parseDates("2 Dec", NOW), [{ date: "2027-12-02" }]); // already past this year
  });

  it("always compiles to a valid flow, even half-described", () => {
    for (const lines of [[], ["hello"], ["24/7"], ["after hours send to voicemail 1000"], ["press 1 for an AI assistant"], ["1 for sales", "remove option 1"]]) compiledOk(chat(lines));
  });

  it("normalizes untrusted specs", () => {
    const s = normalizeSpec({ kind: "receptionist", options: [{ key: "1", label: "x", target: { type: "extension", extension: "abc" } }, { key: "2", label: "Y", target: { type: "queue", queue: "y" } }, { key: "2", label: "dup", target: { type: "hangup" } }], hours: { mode: "own", timezone: "Nope/Zone", weekly: [{ days: ["mon"], open: "10:00", close: "09:00" }] }, numbers: ["123", "+97142345678"] });
    assert.deepEqual(s.options, [{ key: "2", label: "y", target: { type: "queue", queue: "y" } }]);
    assert.deepEqual(s.hours, { mode: "own", timezone: "UTC", weekly: [], holidays: [] });
    assert.deepEqual(s.numbers, ["+97142345678"]);
    assert.throws(() => normalizeSpec({ kind: "other" }));
  });
});

describe("assistant turns", () => {
  it("asks for what is missing, in order", async () => {
    const msgs: ChatMessage[] = [];
    const say = async (text: string, spec?: ReceptionistSpec) => {
      msgs.push({ role: "user", text });
      return assistantTurn({ messages: msgs, spec, context: ctx, tenant_id: "t", correlation_id: "c", now: NOW });
    };
    let t = await say("hi");
    assert.match(t.reply, /company name/);
    t = await say("We are Initech", t.spec);
    assert.match(t.reply, /options/);
    t = await say("1 for sales, 0 for the operator at 1000", t.spec);
    assert.match(t.reply, /opening hours/);
    t = await say("Sunday to Thursday 8 to 5", t.spec);
    assert.match(t.reply, /after hours/i);
    t = await say("after hours send them to voicemail 1000", t.spec);
    assert.match(t.reply, /Which number/);
    assert.deepEqual(t.suggestions, ["Use +97142345678"]);
    t = await say("use +97142345678", t.spec);
    assert.match(t.reply, /everything a receptionist needs/);
    assert.ok(t.summary.some((l) => l.startsWith("Press 1: sales")));
  });

  it("uses a model when there is one and falls back when it fails", async () => {
    const good: AssistantModel = { name: "fake", turn: async ({ spec }) => ({ reply: "Added sales.", spec: { ...spec, options: [{ key: "1", label: "sales", target: { type: "queue", queue: "sales" } }] } }) };
    const t = await assistantTurn({ messages: [{ role: "user", text: "anything" }], context: ctx, tenant_id: "t", correlation_id: "c", model: good });
    assert.equal(t.understood_by, "fake");
    assert.equal(t.reply, "Added sales.");
    const bad: AssistantModel = { name: "down", turn: async () => Promise.reject(new Error("503")) };
    const f = await assistantTurn({ messages: [{ role: "user", text: "press 1 for sales" }], context: ctx, tenant_id: "t", correlation_id: "c", model: bad });
    assert.equal(f.understood_by, "mock");
    assert.equal(f.spec.options[0]!.label, "sales");
    assert.match(f.notes[0]!, /not available/);
  });
});

describe("POST /ivr/assistant", () => {
  let server: Server;
  let base = "";
  const T = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
  before(async () => {
    server = createApp({ store: new MemoryFlowStore(), events: new MemoryPublisher(), generator: new MockFlowGenerator(), devInsecureAuth: true, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api/v1/tenants/${T}/ivr${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  it("returns a compiled, tested flow, then edits a saved one by chat", async () => {
    const r = await call("POST", "/assistant", {
      messages: [{ role: "user", text: "We are Acme. Press 1 for sales, 2 for support. Open Monday to Friday 9 to 5. After hours voicemail 1000." }],
      context: { queues: [{ name: "sales" }], extensions: [{ number: "1000" }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.validation.ok, true);
    assert.equal(r.body.test_run.failed, 0);
    assert.ok(r.body.validation.issues.some((i: { code: string }) => i.code === "unknown_queue")); // support queue doesn't exist yet
    assert.equal(r.body.flow.meta.receptionist.options.length, 2);

    const saved = await call("POST", "/flows", { name: r.body.spec.name, definition: r.body.flow });
    assert.equal(saved.status, 201);
    const pub = await call("POST", `/flows/${saved.body.id}/publish`, {});
    assert.equal(pub.status, 200, JSON.stringify(pub.body));

    const e = await call("POST", "/assistant", { flow_id: saved.body.id, messages: [{ role: "user", text: "remove option 2" }] });
    assert.equal(e.status, 200);
    assert.deepEqual(e.body.spec.options.map((o: { key: string }) => o.key), ["1"]);
    assert.equal(e.body.flow_id, saved.body.id);

    const canvas = await call("POST", "/flows", { name: "Canvas", definition: (await import("./helpers.js")).menuFlow() });
    const refused = await call("POST", "/assistant", { flow_id: canvas.body.id, messages: [{ role: "user", text: "remove option 2" }] });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "not_receptionist");
  });

  it("compiles shared schedules by reference", async () => {
    const sch = await call("POST", "/schedules", { name: "Office hours", timezone: "Asia/Dubai", weekly: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }] });
    const r = await call("POST", "/assistant", { messages: [{ role: "user", text: "1 for sales. Use the Office hours schedule" }] });
    assert.equal(r.body.spec.hours.mode, "shared");
    assert.equal(r.body.flow.schedules.business_hours.ref, sch.body.id);
    assert.equal(r.body.test_run.failed, 0);
  });
});

