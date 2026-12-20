import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { MODEL } from "../src/routes/admin-assistant.js";

const database = ADMIN_URL ? describe : describe.skip;
database("Admin assistant session and change controls", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof client>;
  let second: ReturnType<typeof client>;
  let agent: ReturnType<typeof client>;
  let url: string;
  let company: string;
  const planner = vi.fn();
  const respond = (value: unknown, model = MODEL) =>
    new Response(JSON.stringify({ output_text: JSON.stringify(value), model, route: "admin-assistant" }), {
      status: 200,
    });
  const draft = { resource: "department", action: "create", target: "", fields: { name: "Studio" } };
  const message = { message: "Create department Studio" };
  beforeAll(async () => {
    db = await freshDatabase();
    h = await makeApp(db);
    const root = client(h.app);
    const creds = await bootstrapAdmin(h.db);
    await root.login(creds.email, creds.password);
    const tid = (
      await root.post("/platform/tenants", {
        name: "QA",
        slug: "assistantqa",
        sip_domain: "assistantqa.test",
      })
    ).body.id;
    company = "/tenants/" + tid;
    url = company + "/assistant/";
    owner = client(h.app);
    second = client(h.app);
    agent = client(h.app);
    for (const role of ["tenant_admin", "agent"]) {
      const email = role + "@assistantqa.test";
      const password = randomUUID() + "Aa1!";
      const created = await root.post(company + "/users", {
        email,
        display_name: "Test " + role,
        roles: [role],
        password,
      });
      expect(created.status).toBe(201);
      expect((await (role === "agent" ? agent : owner).login(email, password)).status).toBe(200);
      if (role === "tenant_admin") expect((await second.login(email, password)).status).toBe(200);
    }
    vi.stubEnv("AI_GATEWAY_URL", "http://gateway.test");
    vi.stubGlobal("fetch", planner);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
    await db?.drop();
  });
  it("checks the user and tenant before contacting a provider", async () => {
    expect((await agent.post(url + "message", message)).status).toBe(403);
    expect((await owner.post("/tenants/" + randomUUID() + "/assistant/message", message)).status).toBe(404);
    expect(planner).not.toHaveBeenCalled();
  });
  it("blocks a different model and refuses invalid plans", async () => {
    planner.mockResolvedValueOnce(respond(draft, "other/model"));
    expect((await owner.post(url + "message", message)).status).toBe(503);
    planner.mockResolvedValueOnce(respond({ ...draft, url: "/platform/tenants" }));
    expect((await owner.post(url + "message", message)).status).toBe(503);
  });
  it("binds approval to its session and consumes a cancellation", async () => {
    planner.mockResolvedValueOnce(respond(draft));
    const p = (await owner.post(url + "message", message)).body;
    expect(p.kind).toBe("review");
    expect((await second.post(url + "review", { id: p.id, decision: "confirm" })).status).toBe(409);
    expect((await owner.post(url + "review", { id: p.id, decision: "cancel" })).body.kind).toBe("cancelled");
    expect((await owner.post(url + "review", { id: p.id, decision: "confirm" })).status).toBe(409);
    expect((await owner.get(company + "/departments")).body.items).toHaveLength(0);
  });
  it("reads back changes and rejects duplicate submissions", async () => {
    planner.mockResolvedValueOnce(respond(draft));
    const p = (await owner.post(url + "message", message)).body;
    const req = { id: p.id, decision: "confirm" };
    expect((await owner.post(url + "review", req)).body.kind).toBe("verified");
    expect((await owner.post(url + "review", req)).status).toBe(409);
    const saved = (await owner.get(company + "/departments")).body.items;
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe("Studio");
  });
  it("refuses a changed target even if the proposed name is unchanged", async () => {
    planner.mockResolvedValueOnce(
      respond({ ...draft, action: "update", target: "Studio", fields: { name: "News" } }),
    );
    const p = (await owner.post(url + "message", { message: "Rename department Studio to News" })).body;
    expect(p.kind).toBe("review");
    const saved = (await owner.get(company + "/departments")).body.items[0];
    expect(
      (await second.patch(company + "/departments/" + saved.id, { description: "Concurrent update" })).status,
    ).toBe(200);
    expect(
      (await owner.post(url + "review", { id: p.id, challenge: p.challenge, decision: "confirm" })).status,
    ).toBe(409);
  });
  it("asks for missing details, checks the session and applies only on confirmation", async () => {
    const chat = async (message: string, thread?: string) =>
      (await owner.post(url + "message", { message, thread })).body;
    const first = await chat("Create a department");
    expect(first.kind).toBe("clarify");
    expect(first.title).toContain("name");
    expect((await second.post(url + "message", { message: "Support", thread: first.thread })).status).toBe(
      422,
    );
    const review = await chat("Support Desk", first.thread);
    expect(review.kind).toBe("review");
    expect(review.after.name).toBe("Support Desk");
    expect(
      (await owner.get(company + "/departments")).body.items.some((x: any) => x.name === "Support Desk"),
    ).toBe(false);
    expect((await owner.post(url + "review", { id: review.id, decision: "confirm" })).body.kind).toBe(
      "verified",
    );
    expect(
      (await owner.get(company + "/departments")).body.items.some((x: any) => x.name === "Support Desk"),
    ).toBe(true);
  });
  it("provides audit and phone system settings without exposing raw policy or audit details", async () => {
    for (const message of ["Dial codes", "Voicemail policy", "Audit log"]) {
      const r = (await owner.post(url + "message", { message })).body;
      expect(r.kind).toBe("answer");
      expect(JSON.stringify(r.rows)).not.toMatch(/purge_confirmation|actor_user_id|session_token|detail":/);
    }
  });
  it("handles an unknown model topic without losing the admin workflow", async () => {
    planner.mockResolvedValueOnce(
      respond({ resource: "unexpected", action: "list", fields: {}, target: "" }),
    );
    const q = (
      await owner.post(url + "message", { message: "How do I set up an IVR with a queue after hours?" })
    ).body;
    expect(q.kind).toBe("guide");
    expect(q.workflow.map((x: any) => x.resource)).toEqual(["schedule", "queue", "ivr"]);
    expect(q.id).toBeUndefined();
  });
  it("stages a disabled trunk, enforces the exact challenge, verifies limits and blocks stale edits", async () => {
    const ask = async (message: string) => (await owner.post(url + "message", { message })).body;
    const review = async (id: string, challenge = "Lab") =>
      owner.post(url + "review", { id, challenge, decision: "confirm" });
    const trunks = async () => (await owner.get(company + "/trunks")).body.items;
    const p = await ask("Create IP trunk Lab at sip.example.test port 5061 transport TLS");
    expect(p.kind).toBe("review");
    expect(p.challenge).toBe("Lab");
    expect((await review(p.id, "Other")).status).toBe(422);
    expect(await trunks()).toHaveLength(0);
    expect((await review(p.id)).body.kind).toBe("verified");
    const x = (await trunks())[0];
    expect(x).toMatchObject({ name: "Lab", enabled: false, register: false, transport: "tls", port: 5061 });
    const edit = await ask("Set trunk Lab max channels to 12");
    expect(edit.kind).toBe("review");
    expect((await review(edit.id)).body.kind).toBe("verified");
    expect((await trunks())[0].max_channels).toBe(12);
    const stale = await ask("Set trunk Lab max channels to 9");
    expect((await second.patch(company + "/trunks/" + x.id, { max_channels: 8 })).status).toBe(200);
    expect((await review(stale.id)).status).toBe(409);
    expect((await trunks())[0].max_channels).toBe(8);
    expect((await ask("Enable trunk Lab")).kind).not.toBe("review");
  });
});
