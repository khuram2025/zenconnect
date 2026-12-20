import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AiAgentNode, CollectDtmfNode, HttpToolNode, PlayNode } from "../src/flow/types.js";
import { validateFlow } from "../src/validator/index.js";
import { clone, menuFlow, node } from "./helpers.js";

const codes = (f: unknown, ctx = {}) => validateFlow(f, ctx).issues.map((i) => `${i.severity}:${i.code}`);
const errors = (f: unknown, ctx = {}) => validateFlow(f, ctx).issues.filter((i) => i.severity === "error");

describe("validator", () => {
  it("accepts a well-formed flow", () => {
    const r = validateFlow(menuFlow());
    assert.equal(r.errors, 0, JSON.stringify(r.issues, null, 2));
    assert.equal(r.ok, true);
  });

  it("rejects a dangling silence destination before publication", () => {
    const f = menuFlow();
    node<CollectDtmfNode>(f, "menu").on_timeout = "unknown";
    assert.ok(codes(f).includes("error:dead_end"));
  });

  it("never throws on garbage", () => {
    for (const bad of [null, 1, "x", [], {}, { nodes: "x" }, { nodes: [null, 3, { id: 1 }] }, { nodes: [{ id: "a", type: "condition", branches: "x" }] }]) {
      const r = validateFlow(bad);
      assert.equal(r.ok, false);
    }
  });

  it("requires the schema version", () => {
    const f = { ...menuFlow(), schema_version: "v0" };
    assert.ok(codes(f).includes("error:schema_version"));
  });

  describe("dead ends", () => {
    it("flags a port pointing at a missing node", () => {
      const f = menuFlow();
      node<CollectDtmfNode>(f, "menu").options!["2"]!.next = "nowhere";
      const e = errors(f);
      assert.ok(e.some((i) => i.code === "dead_end" && i.node_id === "menu" && i.message.includes("nowhere")));
    });

    it("flags a missing failure path", () => {
      const f = menuFlow();
      delete (node(f, "sales") as Partial<{ on_failure: string }>).on_failure;
      assert.ok(errors(f).some((i) => i.code === "dead_end" && i.node_id === "sales"));
    });

    it("flags a missing start node", () => {
      assert.ok(errors(menuFlow({ start: "ghost" })).some((i) => i.code === "dead_end" && i.path === "start"));
    });

    it("flags a menu with no options and an input without save_as", () => {
      const f = menuFlow();
      node<CollectDtmfNode>(f, "menu").options = {};
      assert.ok(errors(f).some((i) => i.code === "dead_end" && i.path?.endsWith("options")));
      const g = menuFlow();
      Object.assign(node<CollectDtmfNode>(g, "menu"), { mode: "input", options: undefined, next: "sales" });
      assert.ok(errors(g).some((i) => i.code === "missing_field" && i.path?.endsWith("save_as")));
    });
  });

  describe("loops", () => {
    it("flags a loop with no way out", () => {
      const f = menuFlow();
      // menu -> sales/support -> busy -> menu, and all failures stay in the loop
      node(f, "busy").type; // keep type
      (node(f, "busy") as PlayNode).next = "menu";
      node<CollectDtmfNode>(f, "menu").on_failure = "busy";
      Object.assign(node(f, "sales"), { type: "play", prompt: { say: { en: "x", ar: "x" } }, next: "menu" });
      delete (node(f, "sales") as unknown as Record<string, unknown>).target;
      Object.assign(node(f, "support"), { type: "play", prompt: { say: { en: "x", ar: "x" } }, next: "menu" });
      delete (node(f, "support") as unknown as Record<string, unknown>).target;
      const e = errors(f);
      assert.ok(e.some((i) => i.code === "infinite_loop" && i.message.includes("no way out")), JSON.stringify(e));
    });

    it("flags a loop that never waits for the caller", () => {
      const f = menuFlow();
      f.nodes.push(
        { id: "ping", type: "http_tool", method: "GET", url: "https://crm.example.invalid/x", timeout_ms: 1000, next: "bye", on_error: "pong" },
        { id: "pong", type: "play", prompt: { say: { en: "retry", ar: "retry" } }, next: "ping" },
      );
      node<CollectDtmfNode>(f, "menu").options!["3"] = { next: "ping" };
      const e = errors(f);
      assert.ok(e.some((i) => i.code === "infinite_loop" && i.message.includes("never waits")), JSON.stringify(e));
    });

    it("allows a caller-driven return to the main menu", () => {
      const f = menuFlow();
      f.nodes.push({ id: "info", type: "play", prompt: { say: { en: "Info.", ar: "معلومات." } }, next: "menu" });
      node<CollectDtmfNode>(f, "menu").options!["9"] = { next: "info" };
      assert.equal(validateFlow(f).errors, 0);
    });

    it("flags a node that cannot reach an exit", () => {
      const f = menuFlow();
      f.nodes.push({ id: "spin", type: "play", prompt: { say: { en: "x", ar: "x" } }, next: "spin" });
      node<CollectDtmfNode>(f, "menu").options!["4"] = { next: "spin" };
      assert.ok(errors(f).some((i) => i.code === "infinite_loop" && i.node_id === "spin"));
    });
  });

  describe("emergency", () => {
    it("requires an emergency bypass", () => {
      const f = menuFlow();
      delete (f as Partial<typeof f>).emergency;
      assert.ok(codes(f).includes("error:missing_emergency"));
    });

    it("requires the country pack numbers", () => {
      const r = errors(menuFlow(), { emergency_numbers: ["112", "999"] });
      assert.ok(r.some((i) => i.code === "missing_emergency" && i.message.includes("999")));
    });

    it("warns when a one-digit menu starts an emergency number", () => {
      assert.ok(codes(menuFlow()).includes("warning:emergency_prefix"));
    });
  });

  describe("PCI", () => {
    const withCard = () => {
      const f = menuFlow();
      f.nodes.push(
        {
          id: "card",
          type: "collect_dtmf",
          mode: "input",
          sensitive: true,
          prompt: { say: { en: "Card number.", ar: "رقم البطاقة." } },
          min_digits: 15,
          max_digits: 19,
          timeout_ms: 10000,
          max_attempts: 3,
          save_as: "card_number",
          next: "charge",
          on_failure: "bye",
        },
        { id: "charge", type: "http_tool", method: "POST", url: "https://pay.example.invalid/charge", body: { pan: "{{card_number}}" }, timeout_ms: 5000, next: "bye", on_error: "bye" },
      );
      node<CollectDtmfNode>(f, "menu").options!["5"] = { next: "card" };
      return f;
    };

    it("accepts a masked card capture sent over https", () => {
      assert.equal(validateFlow(withCard()).errors, 0, JSON.stringify(validateFlow(withCard()).issues));
    });

    it("refuses card data read back, sent to AI, in a URL or over http", () => {
      const spoken = withCard();
      (node(spoken, "closed") as PlayNode).prompt.say!.en = "Your card {{card_number}}";
      assert.ok(codes(spoken).includes("error:pci_sensitive_spoken"));

      const ai = withCard();
      ai.nodes.push({ id: "bot", type: "ai_agent", agent: "a", max_turns: 5, timeout_s: 60, inputs: ["card_number"], outcomes: { done: "bye" }, on_error: "bye" } as AiAgentNode);
      node<CollectDtmfNode>(ai, "menu").options!["6"] = { next: "bot" };
      assert.ok(codes(ai).includes("error:pci_sensitive_to_ai"));

      const url = withCard();
      node<HttpToolNode>(url, "charge").url = "https://pay.example.invalid/charge?pan={{card_number}}";
      assert.ok(codes(url).includes("error:pci_sensitive_in_url"));

      const http = withCard();
      node<HttpToolNode>(http, "charge").url = "http://pay.example.invalid/charge";
      assert.ok(codes(http).includes("error:pci_insecure_transport"));
    });
  });

  it("requires every prompt in every language", () => {
    const f = menuFlow();
    delete (node(f, "busy") as PlayNode).prompt.say!.ar;
    assert.ok(errors(f).some((i) => i.code === "missing_translation" && i.node_id === "busy"));
  });

  it("checks timeouts and attempts are in range", () => {
    const f = menuFlow();
    node<CollectDtmfNode>(f, "menu").timeout_ms = 120000;
    node<CollectDtmfNode>(f, "menu").max_attempts = 0;
    const e = errors(f).filter((i) => i.code === "out_of_range").map((i) => i.path);
    assert.deepEqual(e.sort(), ["nodes[3].max_attempts", "nodes[3].timeout_ms"]);
  });

  it("flags unknown schedules, unreachable nodes and undefined variables", () => {
    const f = menuFlow({ schedules: {} });
    f.nodes.push({ id: "orphan", type: "hangup" });
    (node(f, "closed") as PlayNode).prompt.say!.en = "Hello {{customer_name}}";
    const c = codes(f);
    assert.ok(c.includes("error:unknown_schedule"));
    assert.ok(c.includes("warning:unreachable_node"));
    assert.ok(c.includes("warning:undefined_variable"));
  });

  it("checks route fields the ACD takes", () => {
    const f = menuFlow();
    Object.assign(node(f, "sales"), { priority: 10, required_skills: ["lang_ar"], intent: "sales" });
    Object.assign(node(f, "operator"), { required_skills: ["lang_ar"] });
    const e = errors(f).map((i) => i.path);
    assert.deepEqual(e.sort(), ["nodes[4].priority", "nodes[6].required_skills"]);
  });

  it("warns about unknown queues when the tenant's queues are given", () => {
    assert.ok(codes(menuFlow(), { queues: ["sales"] }).includes("warning:unknown_queue"));
  });

  it("warns when audio plays before answer", () => {
    const f = menuFlow({ start: "menu" });
    assert.ok(codes(f).includes("warning:not_answered"));
  });

  it("rejects duplicate ids and bad ids", () => {
    const f = clone(menuFlow());
    f.nodes.push({ id: "bye", type: "hangup" });
    assert.ok(codes(f).includes("error:duplicate_node_id"));
    const g = clone(menuFlow());
    g.nodes.push({ id: "1bad", type: "hangup" });
    assert.ok(codes(g).includes("error:invalid_node_id"));
  });
});
