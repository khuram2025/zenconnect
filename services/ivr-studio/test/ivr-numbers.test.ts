// 3CX-style migration support: IVR numbers API (044), menu retries with separate no-input / invalid
// routes, queue overflow options on route nodes, and overrides with a start time. Synthetic data only.

import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { MemoryPublisher } from "../src/events/index.js";
import { overrideOn, scheduleState } from "../src/flow/schedule.js";
import type { CollectDtmfNode, Flow, RouteNode } from "../src/flow/types.js";
import { MockFlowGenerator } from "../src/generator/index.js";
import { createApp } from "../src/server.js";
import { simulate } from "../src/simulator/index.js";
import { MemoryFlowStore } from "../src/store/memory.js";
import { validateFlow } from "../src/validator/index.js";
import { clone, menuFlow, node, OPEN } from "./helpers.js";

const T1 = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
const T2 = "7d1c2b3a-4e5f-4a6b-9c8d-0e1f2a3b4c5d";

/** menuFlow with distinct no-input / invalid handling on the main menu. */
function retryFlow(): Flow {
  const f = menuFlow();
  const m = node<CollectDtmfNode>(f, "menu");
  Object.assign(m, {
    max_attempts: 3,
    max_no_input: 2,
    no_input_prompt: { say: { en: "We did not hear a choice.", ar: "لم نسمع اختيارك." } },
    invalid_prompt: { say: { en: "That is not an option.", ar: "هذا ليس خياراً." } },
    on_no_input: "busy",
    on_invalid: "operator",
  });
  return f;
}

const sayAt = (r: ReturnType<typeof simulate>, id: string) => r.steps.filter((s) => s.node_id === id && s.say).map((s) => s.say);

describe("menu retries: no input and invalid", () => {
  it("validates the new fields", () => {
    const r = validateFlow(retryFlow());
    assert.equal(r.ok, true, JSON.stringify(r.issues));
  });

  it("plays the invalid prompt and goes to on_invalid", () => {
    const r = simulate(retryFlow(), { now: OPEN, events: [{ dtmf: "7" }, { dtmf: "8" }, { dtmf: "9" }] });
    assert.equal(r.target, "extension:1000");
    assert.deepEqual(sayAt(r, "menu"), [
      "Press 1 for sales, 2 for support.",
      "That is not an option. Press 1 for sales, 2 for support.",
      "That is not an option. Press 1 for sales, 2 for support.",
    ]);
    assert.ok(r.visited_edges.some((e) => e.includes("on_invalid")), r.visited_edges.join());
  });

  it("stops after max_no_input silences and goes to on_no_input", () => {
    const r = simulate(retryFlow(), { now: OPEN, events: [{ no_input: true }, { no_input: true }] });
    assert.deepEqual(r.visited_nodes.slice(-3), ["menu", "busy", "bye"]);
    assert.deepEqual(sayAt(r, "menu")[1], "We did not hear a choice. Press 1 for sales, 2 for support.");
  });

  it("the last failure decides", () => {
    const r = simulate(retryFlow(), { now: OPEN, events: [{ no_input: true }, { dtmf: "7" }, { dtmf: "8" }] });
    assert.equal(r.target, "extension:1000");
    const r2 = simulate(retryFlow(), { now: OPEN, events: [{ dtmf: "7" }, { no_input: true }, { no_input: true }] });
    assert.equal(r2.end_node, "bye");
    assert.ok(r2.visited_nodes.includes("busy"));
  });

  it("speaks the retry prompts in the caller's language", () => {
    const r = simulate(retryFlow(), { now: OPEN, language: "ar", events: [{ dtmf: "7" }, { dtmf: "1" }] });
    assert.equal(sayAt(r, "menu")[1], "هذا ليس خياراً. اضغط 1 للمبيعات، 2 للدعم.");
    assert.equal(r.target, "queue:sales");
  });

  it("refuses bad values", () => {
    const f = retryFlow();
    Object.assign(node<CollectDtmfNode>(f, "menu"), { max_invalid: 9, on_no_input: "nowhere" });
    const errs = validateFlow(f).issues.filter((i) => i.severity === "error");
    assert.ok(errs.some((i) => i.code === "out_of_range" && i.path?.endsWith("max_invalid")), JSON.stringify(errs));
    assert.ok(errs.some((i) => i.code === "dead_end" && /on_no_input goes to "nowhere"/.test(i.message)), JSON.stringify(errs));
  });

  it("asks for both languages in the new prompts", () => {
    const f = retryFlow();
    node<CollectDtmfNode>(f, "menu").invalid_prompt = { say: { en: "Not an option." } };
    assert.ok(validateFlow(f).issues.some((i) => i.code === "missing_translation" && i.path?.endsWith("invalid_prompt")));
  });
});

describe("3CX acceptance cases", () => {
  /** A 3CX IVR without keys: a 1 s wait after the announcement, then on to another IVR number; a key repeats it. */
  function announcementFlow(): Flow {
    const f = menuFlow();
    f.start = "notice";
    f.nodes.push(
      {
        id: "notice",
        type: "collect_dtmf",
        mode: "menu",
        prompt: { say: { en: "Our offices moved.", ar: "انتقلت مكاتبنا." } },
        min_digits: 1,
        max_digits: 1,
        timeout_ms: 1000,
        max_attempts: 1,
        on_no_input: "to_main_ivr",
        on_invalid: "notice",
        on_failure: "to_main_ivr",
      } as CollectDtmfNode,
      { id: "to_main_ivr", type: "transfer", to: "8000", timeout_s: 30, on_failure: "bye" },
    );
    return f;
  }

  it("accepts a menu with no keys when it has on_no_input, refuses it otherwise", () => {
    assert.equal(validateFlow(announcementFlow()).ok, true, JSON.stringify(validateFlow(announcementFlow()).issues));
    const f = announcementFlow();
    delete node<CollectDtmfNode>(f, "notice").on_no_input;
    assert.ok(validateFlow(f).issues.some((i) => i.severity === "error" && i.path === "nodes[9].options"));
  });

  it("announcement: silence goes on after the wait, a key repeats it", () => {
    const r = simulate(announcementFlow(), { now: OPEN, events: [{ dtmf: "5" }, { dtmf: "#" }, { no_input: true }] });
    assert.deepEqual(r.visited_nodes, ["notice", "notice", "notice", "to_main_ivr"]);
    assert.equal(r.outcome, "transferred");
    assert.equal(r.target, "8000");
  });

  it("allows 60 second no-input timers, not more", () => {
    const f = menuFlow();
    node<CollectDtmfNode>(f, "menu").timeout_ms = 60000;
    assert.equal(validateFlow(f).ok, true);
    node<CollectDtmfNode>(f, "menu").timeout_ms = 60001;
    assert.ok(validateFlow(f).issues.some((i) => i.path?.endsWith("timeout_ms")));
  });

  it("option 1 and four-digit extensions starting with 1 on the same menu", () => {
    const f = menuFlow();
    Object.assign(node<CollectDtmfNode>(f, "menu"), { max_digits: 4, inter_digit_timeout_ms: 2000, direct_dial: { timeout_s: 20, on_failure: "operator" } });
    assert.equal(validateFlow(f).ok, true, JSON.stringify(validateFlow(f).issues));
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "1" }] }).target, "queue:sales");
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "1001" }] }).target, "extension:1001");
  });
});

describe("route node queue options", () => {
  it("accepts timeout_target and use_queue_overflow on queue targets only", () => {
    const f = menuFlow();
    Object.assign(node<RouteNode>(f, "sales"), { timeout_target: { kind: "extension", extension: "1005" }, use_queue_overflow: true });
    assert.equal(validateFlow(f).ok, true, JSON.stringify(validateFlow(f).issues));
    Object.assign(node<RouteNode>(f, "operator"), { timeout_target: { kind: "extension", extension: "1005" } });
    assert.ok(validateFlow(f).issues.some((i) => i.path?.endsWith("timeout_target")));
  });
});

describe("overrides with a start time", () => {
  const sch = { timezone: "Asia/Dubai", weekly: [{ days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], open: "00:00", close: "23:59" }] };
  it("is off before `from`, on until `until`", () => {
    const s = { ...sch, override: { mode: "holiday" as const, from: "2030-01-01T00:00:00Z", until: "2030-01-02T00:00:00Z" } };
    assert.equal(scheduleState(s, new Date("2029-12-31T12:00:00Z")), "open");
    assert.equal(scheduleState(s, new Date("2030-01-01T12:00:00Z")), "holiday");
    assert.equal(scheduleState(s, new Date("2030-01-02T12:00:00Z")), "open");
    assert.equal(overrideOn({ mode: "closed", from: "nonsense" }, new Date()), false);
  });

  it("validates from before until", () => {
    const f = menuFlow();
    f.schedules!.office!.override = { mode: "closed", from: "2030-01-02T00:00:00Z", until: "2030-01-01T00:00:00Z" };
    assert.ok(validateFlow(f).issues.some((i) => i.path === "schedules.office.override.from"));
  });
});

describe("IVR numbers API", () => {
  let server: Server;
  let base = "";
  const events = new MemoryPublisher();
  const store = new MemoryFlowStore();

  before(async () => {
    server = createApp({ store, events, generator: new MockFlowGenerator(), devInsecureAuth: true, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = async (method: string, path: string, body?: unknown, tenant = T1) => {
    const res = await fetch(`${base}/api/v1/tenants/${tenant}/ivr${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  let flowId = "";
  it("maps a number in the queue range to a published flow, from a submenu, in Arabic", async () => {
    const f = await call("POST", "/flows", { name: "Main", definition: clone(retryFlow()) });
    assert.equal(f.status, 201);
    flowId = f.body.id;
    const draft = await call("PUT", "/numbers/8000", { flow_id: flowId, name: "Main menu" });
    assert.equal(draft.status, 201);
    assert.equal(draft.body.published, false);
    assert.match(draft.body.warnings[0], /not published/);
    assert.equal((await call("POST", `/flows/${flowId}/publish`, { version: 1 })).status, 200);
    events.sent.length = 0;
    const sub = await call("PUT", "/numbers/8050", { flow_id: flowId, start_node: "menu", language: "ar" });
    assert.equal(sub.status, 201);
    assert.equal(sub.body.start_node, "menu");
    assert.equal(sub.body.language, "ar");
    assert.equal(sub.body.published, true);
    assert.equal(events.sent[0]!.subject, `zc.${T1}.ivr.number.created`);
    assert.deepEqual(events.sent[0]!.event.data, { number: "8050", flow_id: flowId, enabled: true });
    const again = await call("PUT", "/numbers/8050", { flow_id: flowId, start_node: "menu", language: "ar", enabled: false });
    assert.equal(again.status, 200);
    assert.equal(again.body.enabled, false);
    // A list must not issue one flow lookup per number.
    const getFlow = store.getFlow;
    store.getFlow = async () => { throw new Error("unexpected extra flow lookup"); };
    const list = await call("GET", "/numbers").finally(() => { store.getFlow = getFlow; });
    assert.equal(list.status, 200);
    assert.equal(list.body.items[0].published, true);
    assert.equal(list.body.items[0].override_active, false);
    assert.deepEqual((await call("GET", "/numbers", undefined, T2)).body.items, []);
    assert.deepEqual(list.body.items.map((n: { number: string }) => n.number), ["8000", "8050"]);
    assert.equal(list.body.items[0].flow_name, "Main");
  });

  it("checks the number, the node and the language", async () => {
    assert.equal((await call("PUT", "/numbers/800", { flow_id: flowId })).status, 400);
    assert.equal((await call("PUT", "/numbers/8051", { flow_id: flowId, start_node: "nope" })).status, 400);
    assert.equal((await call("PUT", "/numbers/8051", { flow_id: flowId, language: "fr" })).status, 400);
    assert.equal((await call("PUT", "/numbers/8051", { flow_id: "0b7e1f3a-0000-4000-8000-000000000000" })).status, 400);
    const reserved = await call("PUT", "/numbers/7001", { flow_id: flowId });
    assert.equal(reserved.status, 409);
    assert.equal(reserved.body.code, "number_reserved");
  });

  it("keeps tenants apart", async () => {
    assert.equal((await call("GET", "/numbers/8000", undefined, T2)).status, 404);
    assert.equal((await call("PUT", "/numbers/8000", { flow_id: flowId }, T2)).status, 400);
  });

  it("sets and clears a timed schedule override per number", async () => {
    events.sent.length = 0;
    const from = new Date(Date.now() - 60_000).toISOString();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const on = await call("PUT", "/numbers/8000/override", { mode: "holiday", from, until, reason: "Eid" });
    assert.equal(on.status, 200);
    assert.equal(on.body.override_active, true);
    assert.equal(on.body.schedule_override.mode, "holiday");
    assert.equal(events.sent[0]!.subject, `zc.${T1}.ivr.number.updated`);
    const later = await call("PUT", "/numbers/8000/override", { mode: "closed", from: new Date(Date.now() + 86_400_000).toISOString() });
    assert.equal(later.body.override_active, false);
    assert.equal((await call("PUT", "/numbers/8000/override", { mode: "lunch" })).status, 400);
    assert.equal((await call("PUT", "/numbers/8000/override", { mode: "closed", until: "2020-01-01T00:00:00Z" })).status, 400);
    const off = await call("DELETE", "/numbers/8000/override");
    assert.equal(off.body.schedule_override, null);
    assert.equal((await call("PUT", "/numbers/9999/override", { mode: "closed" })).status, 404);
  });

  it("will not delete a flow that numbers still run", async () => {
    const del = await call("DELETE", `/flows/${flowId}`);
    assert.equal(del.status, 409);
    assert.equal(del.body.code, "flow_has_numbers");
    assert.deepEqual(del.body.numbers, ["8000", "8050"]);
    assert.equal((await call("DELETE", "/numbers/8000")).status, 204);
    assert.equal((await call("DELETE", "/numbers/8050")).status, 204);
    assert.equal((await call("DELETE", "/numbers/8050")).status, 404);
    assert.equal((await call("DELETE", `/flows/${flowId}`)).status, 204);
  });
});
