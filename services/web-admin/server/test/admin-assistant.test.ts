import { describe, expect, it } from "vitest";
import { grounded, mask, mayChange } from "../src/routes/admin-assistant.js";
import { prepare, literal, checkSaved, type Row, type RequestPlan } from "../src/routes/admin-actions.js";
function config(source: string, data: Record<string, Row[]> = {}) {
  const paths: string[] = [];
  const call = async (path: string, method = "GET") => {
    paths.push(method + " " + path);
    if (method !== "GET") throw Error("unexpected write");
    return { items: data[path.split("?")[0]!.split("/").at(-1)!] ?? [] };
  };
  return { tid: "tenant", uid: "u1", call, paths, source, stats: async () => [] };
}
const draft = (resource: string, fields: Row = {}, action = "create", target = ""): RequestPlan => ({
  resource,
  fields,
  action,
  target,
});
describe("company administration chat", () => {
  it("checks an explicit phone toggle against the actual extension settings", async () => {
    const ctx = config("Disable call waiting on extension 1001", { extensions: [{ id: "1", extension: "1001" }] });
    const plan = await prepare(
      grounded(draft("extension", { call_waiting: false }, "update", "1001"), ctx.source),
      ctx,
    );
    expect(plan.write?.path).toBe("/tenants/tenant/extensions/1/settings");
    expect(plan.write?.body).toEqual({ call_waiting: false });
  });
  it.each([
    "Do not delete department Sales",
    "What if I remove a user?",
    "Could you disable 8003?",
    "Show all users",
    "كيف أغير أوقات الدوام؟",
    "لا تحذف القسم",
    "Create a user without a password",
  ])("does not treat %s as a change", (s) => expect(mayChange(s)).toBe(false));
  it("protects identifiers", () => {
    const input = "Use test@example.com and +966123456789";
    const sample = mask(input);
    expect(sample.text).not.toMatch(/example|966/);
    expect(sample.restore({ email: "EMAIL1", number: "TEL2" })).toEqual({
      email: "test@example.com",
      number: "+966123456789",
    });
  });
  it("does not invent extension IDs", () => {
    expect(literal("number 51001", "1001")).toBe(false);
    expect(literal("رقم 1001", "1001")).toBe(true);
  });
  it("rejects invented numbers and arbitrary fields", async () => {
    await expect(
      prepare(draft("extension", { name: "Lab", number: "7101" }), config("Create extension Lab")),
    ).rejects.toThrow(/exact/);
    await expect(
      prepare(draft("user", { name: "Ann", roles: ["tenant_admin"] }), config("Create user Ann")),
    ).rejects.toThrow();
  });
  it("rejects ambiguous names and duplicate numbers across resource types", async () => {
    await expect(
      prepare(
        draft("group", { name: "Lab", number: "8013", members: ["1001"] }),
        config("Create group Lab 8013 with 1001", { numbers: [{ number: "8013" }] }),
      ),
    ).rejects.toThrow(/already/);
    await expect(
      prepare(
        draft("user", {}, "show", "Jo"),
        config("show user Jo", { users: [{ display_name: "Jo" }, { display_name: "Jo" }] }),
      ),
    ).rejects.toThrow(/Several/);
  });
  it("blocks a change by category mismatch or a combined request", () => {
    expect(() => grounded(draft("extension", { number: "6123" }), "Create department 6123")).toThrow();
    expect(() => grounded(draft("queue"), "Create queue Demo and delete group Old")).toThrow();
    expect(() => grounded(draft("queue", {}, "delete", "8003"), "Disable queue 8003")).toThrow();
  });
  it("handles ambiguous provider classifications deterministically", () => {
    expect(grounded(draft("inbound", {}, "list"), "اعرض لي التحويلات").resource).toBe("extension");
    expect(grounded(draft("calls", {}, "list"), "Show call costs for the last 30 days").resource).toBe("cost");
    expect(grounded(draft("ivr"), "Create digital receptionist Test").resource).toBe("receptionist");
  });
  it("supports calendar reports without passing date expressions to SQL", async () => {
    const c = config("Show call costs today");
    const r = await prepare(draft("cost", {}, "list"), c);
    expect(r.summary).toContain("Today (Riyadh)");
  });
  it("protects against unrequested settings and deletes", () => {
    expect(() =>
      grounded(draft("extension", { voicemail: true }, "update", "1001"), "Disable voicemail for extension 1001"),
    ).toThrow();
    expect(() => grounded(draft("queue", {}, "delete", "8003"), "Enable queue 8003")).toThrow();
  });
  it("refuses a wrong time range", () =>
    expect(() => grounded(draft("calls", {}, "list"), "Show call costs last month")).toThrow());
  it("does not write when previewing a queue, then requires exact readback", async () => {
    const data: Record<string, Row[]> = { queues: [] };
    const ctx = config("Create queue Support number 8075 with 25 seconds ring time", data);
    const input = grounded(draft("queue", { name: "Support", number: "8075", ring_seconds: "25" }), ctx.source);
    const p = await prepare(input, ctx);
    expect(ctx.paths.every((p) => p.startsWith("GET "))).toBe(true);
    expect(p.write?.path).toBe("/svc/acd/tenants/tenant/queues");
    expect(p.write?.body?.ring_timeout_seconds).toBe(25);
    data.queues = [{ ...p.write?.body, id: "1", ring_timeout_seconds: 30 }];
    expect(await checkSaved(p, { id: "1" }, ctx.call)).toBe(false);
    data.queues[0]!.ring_timeout_seconds = 25;
    expect(await checkSaved(p, { id: "1" }, ctx.call)).toBe(true);
  });
  it("blocks privilege and trunk activation", async () => {
    await expect(
      prepare(
        draft("user", { enabled: false }, "update", "1001"),
        config("Disable user 1001", { users: [{ id: "u1", roles: ["tenant_admin"], extension: "1001" }] }),
      ),
    ).rejects.toThrow();
    await expect(
      prepare(
        draft("trunk", { enabled: true }, "update", "Telco"),
        config("Enable trunk Telco", { trunks: [{ id: "t", name: "Telco" }] }),
      ),
    ).rejects.toThrow();
  });
  it("declines missing destinations, invalid menu keys and arbitrary tool paths", async () => {
    await expect(
      prepare(
        draft("ivr", { name: "Desk", options: [{ key: "1", type: "extension", value: "7101" }] }),
        config("Create IVR Desk 1 to extension 7101"),
      ),
    ).rejects.toThrow();
    await expect(
      prepare(
        draft("ivr", { name: "Desk", options: [{ key: "z", type: "extension", value: "7101" }] }),
        config("Create IVR Desk z to extension 7101"),
      ),
    ).rejects.toThrow();
    await expect(prepare(draft("../platform"), config("Create an item"))).rejects.toThrow();
  });
});
