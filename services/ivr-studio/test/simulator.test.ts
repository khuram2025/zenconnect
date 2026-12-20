import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CollectDtmfNode, FlowNode } from "../src/flow/types.js";
import { isOpen, runTests, simulate } from "../src/simulator/index.js";
import { CLOSED, menuFlow, node, OPEN } from "./helpers.js";

describe("simulator", () => {
  it("follows a menu choice to a queue", () => {
    const r = simulate(menuFlow(), { now: OPEN, events: [{ dtmf: "2" }] });
    assert.equal(r.outcome, "routed");
    assert.equal(r.target, "queue:support");
    assert.deepEqual(r.visited_nodes, ["answer", "hours", "menu", "support"]);
    assert.equal(r.steps.find((s) => s.node_id === "menu")?.say, "Press 1 for sales, 2 for support.");
  });

  it("speaks the caller's language", () => {
    const r = simulate(menuFlow(), { now: OPEN, language: "ar", events: [{ dtmf: "1" }] });
    assert.equal(r.steps.find((s) => s.node_id === "menu")?.say, "اضغط 1 للمبيعات، 2 للدعم.");
  });

  it("retries on silence and invalid input, then fails over", () => {
    const r = simulate(menuFlow(), { now: OPEN, events: [{ no_input: true }, { dtmf: "7" }] });
    assert.equal(r.outcome, "routed");
    assert.equal(r.target, "extension:1000");
    assert.equal(r.steps.filter((s) => s.node_id === "menu").length, 3);
  });

  it("routes only final silence to the optional timeout exit", () => {
    const flow = menuFlow();
    node<CollectDtmfNode>(flow, "menu").on_timeout = "support";
    const silent = simulate(flow, { now: OPEN, events: [{ dtmf: "7" }, { no_input: true }] });
    assert.equal(silent.target, "queue:support");
    assert.equal(silent.steps.at(-2)?.port, "on_timeout");
    assert.equal(simulate(flow, { now: OPEN, events: [{ no_input: true }, { dtmf: "7" }] }).target, "extension:1000");
    assert.equal(simulate(flow, { now: OPEN, events: [{ no_input: true }, { dtmf: "1" }] }).target, "queue:sales");
  });

  it("uses business hours in the schedule's time zone", () => {
    assert.equal(simulate(menuFlow(), { now: CLOSED, events: [] }).end_node, "bye");
    assert.ok(simulate(menuFlow(), { now: CLOSED, events: [] }).visited_nodes.includes("closed"));
    const s = menuFlow().schedules!.office!;
    assert.equal(isOpen(s, new Date(OPEN)), true);
    assert.equal(isOpen(s, new Date("2026-12-11T06:00:00Z")), false); // Friday
    assert.equal(isOpen({ ...s, closed_dates: ["2026-12-07"] }, new Date(OPEN)), false);
  });

  it("lets an emergency number through at any prompt", () => {
    const r = simulate(menuFlow(), { now: OPEN, events: [{ dtmf: "112" }] });
    assert.equal(r.outcome, "emergency");
    assert.equal(r.target, "112");
  });

  it("sends an AI agent's emergency outcome to the emergency destination", () => {
    const f = menuFlow();
    f.nodes.push({ id: "bot", type: "ai_agent", agent: "a", max_turns: 5, timeout_s: 60, outcomes: { done: "bye" }, on_error: "bye" } as FlowNode);
    node<CollectDtmfNode>(f, "menu").options!["3"] = { next: "bot" };
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "3" }, { agent_outcome: "emergency" }] }).outcome, "emergency");
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "3" }, { agent_error: true }] }).end_node, "bye");
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "3" }] }).steps.at(-2)?.port, "on_error"); // silent caller times out
  });

  it("follows failure paths when a queue does not answer", () => {
    const r = simulate(menuFlow(), { now: OPEN, events: [{ dtmf: "1" }, { route_result: "failed" }] });
    assert.equal(r.outcome, "hangup");
    assert.ok(r.visited_nodes.includes("busy"));
  });

  it("stores HTTP results and branches on them, masking sensitive input", () => {
    const f = menuFlow();
    f.nodes.push(
      { id: "pin", type: "collect_dtmf", mode: "input", sensitive: true, prompt: { say: { en: "PIN", ar: "PIN" } }, min_digits: 4, max_digits: 4, timeout_ms: 5000, max_attempts: 2, save_as: "pin", next: "check", on_failure: "bye" },
      { id: "check", type: "http_tool", method: "POST", url: "https://crm.example.invalid/pin", body: { pin: "{{pin}}" }, timeout_ms: 2000, save_as: "res", next: "ok", on_error: "bye" },
      { id: "ok", type: "condition", branches: [{ when: { var: "res.valid", op: "eq", value: true }, next: "sales" }], else: "bye" },
    );
    node<CollectDtmfNode>(f, "menu").options!["3"] = { next: "pin" };
    const r = simulate(f, { now: OPEN, events: [{ dtmf: "3" }, { dtmf: "1234" }, { http_status: 200, body: { valid: true } }] });
    assert.equal(r.target, "queue:sales");
    assert.equal(r.variables.pin, "••••");
    assert.ok(!JSON.stringify(r.steps).includes("1234"));
    const bad = simulate(f, { now: OPEN, events: [{ dtmf: "3" }, { dtmf: "1234" }, { http_error: "timeout" }] });
    assert.equal(bad.end_node, "bye");
  });

  it("stops runaway flows", () => {
    const f = menuFlow();
    f.nodes.push({ id: "spin", type: "play", prompt: { say: { en: "x", ar: "x" } }, next: "spin" });
    node<CollectDtmfNode>(f, "menu").options!["4"] = { next: "spin" };
    assert.equal(simulate(f, { now: OPEN, events: [{ dtmf: "4" }] }, { max_steps: 50 }).outcome, "step_limit");
  });

  it("reports a script that does not fit the flow", () => {
    const r = simulate(menuFlow(), { now: OPEN, events: [{ agent_outcome: "x" }] });
    assert.equal(r.outcome, "error");
    assert.match(r.error!, /expected digits/);
  });

  it("runs stored tests and measures coverage", () => {
    const f = menuFlow({
      tests: [
        { name: "sales", scenario: { now: OPEN, events: [{ dtmf: "1" }] }, expect: { outcome: "routed", target: "queue:sales" } },
        { name: "closed", scenario: { now: CLOSED, events: [] }, expect: { end_node: "bye", visits: ["closed"] } },
        { name: "wrong on purpose", scenario: { now: OPEN, events: [{ dtmf: "2" }] }, expect: { target: "queue:sales" } },
      ],
    });
    const run = runTests(f);
    assert.equal(run.passed, 2);
    assert.equal(run.failed, 1);
    assert.match(run.results[2]!.failures[0]!, /expected target queue:sales/);
    assert.ok(run.coverage.percent > 0 && run.coverage.percent < 100);
    assert.ok(run.coverage.uncovered_edges.some((e) => e.from === "menu" && e.port === "on_failure"));
  });
});
