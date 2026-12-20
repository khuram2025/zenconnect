import { describe, expect, it } from "vitest";
import { blankFlow, issuesByNode, layout, newNode, portsOf, retarget, uniqueId, withPort, type CollectNode, type FlowDef } from "../../web/src/lib/ivr-flow";

const menu = (): FlowDef => {
  const f = blankFlow("Test");
  const m: CollectNode = { id: "menu", type: "collect_dtmf", mode: "menu", prompt: { say: { en: "Press 1" } }, min_digits: 1, max_digits: 1, timeout_ms: 5000, max_attempts: 3, options: { "1": { next: "goodbye" }, "2": { next: "welcome" } }, on_failure: "goodbye" };
  f.nodes[1] = { ...f.nodes[1]!, next: "menu" } as FlowDef["nodes"][number];
  f.nodes.push(m);
  return f;
};

describe("IVR step editor helpers (web/src/lib/ivr-flow.ts)", () => {
  it("lists a menu's exits and rewires one", () => {
    const f = menu();
    const m = f.nodes.find((n) => n.id === "menu")!;
    expect(portsOf(m).map((p) => [p.key, p.target])).toEqual([["option:1", "goodbye"], ["option:2", "welcome"], ["on_failure", "goodbye"]]);
    const m2 = withPort(m, "option:2", "goodbye");
    expect(portsOf(m2)[1]!.target).toBe("goodbye");
    expect(portsOf(m)[1]!.target).toBe("welcome"); // the original is untouched
  });

  it("retargets every exit that pointed at a removed or renamed step", () => {
    const f = menu();
    const nodes = retarget(f.nodes, "goodbye", "bye");
    expect(nodes.flatMap(portsOf).filter((p) => p.target === "goodbye")).toHaveLength(0);
    expect(nodes.flatMap(portsOf).filter((p) => p.target === "bye")).toHaveLength(2);
  });

  it("makes unique, valid step ids", () => {
    const f = menu();
    expect(uniqueId(f.nodes, "menu")).toBe("menu_2");
    expect(uniqueId(f.nodes, "1 sales!")).toBe("sales_");
    expect(newNode("route", f.nodes, "en").id).toBe("send_to");
  });

  it("lays steps out in columns by distance from the start, unreachable ones last", () => {
    const f = menu();
    f.nodes.push({ id: "orphan", type: "hangup" });
    const pos = layout(f);
    expect(pos.get("answer")!.x).toBeLessThan(pos.get("welcome")!.x);
    expect(pos.get("welcome")!.x).toBeLessThan(pos.get("menu")!.x);
    expect(pos.get("orphan")!.x).toBeGreaterThan(pos.get("menu")!.x);
  });

  it("groups validation issues by step", () => {
    const f = menu();
    const g = issuesByNode(f, [{ severity: "error", code: "x", path: "nodes[3].options.1", message: "m" }, { severity: "warning", code: "y", path: "emergency", message: "e" }]);
    expect(g.get("menu")).toHaveLength(1);
    expect(g.get("__flow")).toHaveLength(1);
  });
});

it("traces silence and invalid input and keeps both timeout aliases consistent on rename",()=>{
 const n=menu().nodes.find(n=>n.id==="menu") as CollectNode;
 n.on_timeout="arabic"; n.on_invalid="retry";
 expect(portsOf(n).find(p=>p.label==="No key pressed")?.target).toBe("arabic");
 expect(portsOf(n).find(p=>p.label==="Invalid input")?.target).toBe("retry");
 n.on_no_input="arabic";
 expect(portsOf(n).filter(p=>p.target==="arabic")).toHaveLength(1);
 expect(retarget([n],"arabic","changed")[0]).toMatchObject({on_timeout:"changed",on_no_input:"changed",on_invalid:"retry"});
});