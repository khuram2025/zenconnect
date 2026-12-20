import { describe, it, expect } from "vitest";
import { advancedRequest } from "../src/routes/admin-advanced.js";
import { prepare, type Row, type Transport } from "../src/routes/admin-actions.js";
import { mayChange } from "../src/routes/admin-assistant.js";
const flow = {
  nodes: [
    {
      id: "menu",
      type: "collect_dtmf",
      mode: "menu",
      timeout_ms: 5000,
      max_attempts: 2,
      options: { "1": { next: "end", set: { language: "ar" } } },
      prompt: { say: { ar: "ابدأ" } },
    },
    {
      id: "hours",
      type: "condition",
      branches: [{ when: { schedule: "office", is: "closed" }, next: "end" }],
      else: "menu",
    },
    { id: "end", type: "hangup" },
  ],
  tests: [{}],
};
function plan(source: string, extra: Row = {}) {
  const call: Transport = async (path) => {
    if (path.includes("trunks"))
      return {
        items: [
          {
            id: "1",
            name: "Lab",
            has_password: true,
            auth_mode: "register",
            register: true,
            enabled: false,
            username: "qa",
            inbound_cidrs: [],
          },
        ],
      };
    if (path.includes("versions/")) return { definition: flow };
    if (path.endsWith("/validate")) return { ok: true, warnings: 0 };
    if (path.endsWith("/test")) return { passed: 1, failed: 0, results: [], ...extra };
    if (path.includes("/flows?"))
      return { items: [{ name: "Main", id: "abc", latest_version: 2, published_version: 1 }] };
    if (path.endsWith("/numbers")) return { items: [{ number: "8000", flow_id: "abc", enabled: true }] };
    return { items: [] };
  };
  return prepare(advancedRequest(source)!, { tid: "test", uid: "test", source, call, stats: async () => [] });
}
describe("Advanced commands", () => {
  it("preserves language assignment and unrelated steps", async () => {
    const x = await plan("Set IVR 8000 step menu key 1 to step hours");
    expect(x.write?.body?.definition.nodes[0].options["1"]).toEqual({
      next: "hours",
      set: { language: "ar" },
    });
    expect(x.write?.body?.definition.nodes.slice(1)).toEqual(flow.nodes.slice(1));
    expect(flow.nodes[0]!.options?.["1"].next).toBe("end");
    expect(x.risk).toBe(true);
  });
  it("recognizes Arabic digits and exact hours branches", async () => {
    const s = "اضبط الرد الآلي ٨٠٠٠ الخطوة menu مهلة إلى ٨";
    expect(mayChange(s)).toBe(true);
    expect((await plan(s)).write?.body?.definition.nodes[0].timeout_ms).toBe(8000);
    expect(
      (await plan("Set IVR Main step hours closed to step menu")).write?.body?.definition.nodes[1].branches[0]
        .next,
    ).toBe("menu");
  });
  it("rejects unclear targets and invalid changes", async () => {
    await expect(plan("Set IVR 8000 step menu key 1 to step missing")).rejects.toThrow();
    await expect(plan("Set IVR 8000 step hours holiday to step end")).rejects.toThrow();
    expect(mayChange("Disable trunk Lab if idle")).toBe(false);
    expect(advancedRequest("Set trunk Lab password to x")).toBeUndefined();
    expect(advancedRequest("Add tenant_admin role to user 1001")).toBeUndefined();
  });
  it("protects registrations and validates limits", async () => {
    for (const s of [
      "Set trunk Lab port to 5061",
      "Set trunk Lab max channels to 0",
      "Set trunk Lab tls verification to off",
      "Set trunk Lab inbound networks to 0.0.0.0/0",
    ])
      await expect(plan(s)).rejects.toThrow();
    expect((await plan("Set trunk Lab codecs to PCMA, OPUS")).after).toEqual({ codecs: ["PCMA", "OPUS"] });
  });
  it("requires tests and displays direct numbers before publish", async () => {
    const cmd = "Publish IVR Main version 2";
    await expect(plan(cmd, { failed: 1 })).rejects.toThrow();
    await expect(plan(cmd, { passed: 0 })).rejects.toThrow();
    expect((await plan(cmd)).after?.numbers).toBe("8000");
  });
});
