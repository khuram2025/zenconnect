import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { KV_BUCKET, syncPublishedAgents } from "../src/routes/ai-agent-registry.js";

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * AI agent registry (build plan P2-01, migration 071, ADR 0026): agents created, edited and published
 * by API, a publish copied to the bucket the voice agent watches, rollback to an older version, the
 * handover-queue rule, archive, roles and company isolation.
 */
suite("AI agent registry (P2-01)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  const PW = "Registry-Passw0rd!";

  const def = (over: Record<string, unknown> = {}) => ({
    name: "Noor",
    profile: "dev_sim",
    instructions: "Help callers track orders.",
    languages: ["en", "ar"],
    default_language: "en",
    greeting: { en: "Hello, this is Noor.", ar: "مرحباً، معك نور." },
    tools: [{
      name: "lookup_order", description: "Look up an order", parameters: { type: "object", properties: { order_id: { type: "string" } } },
      executor: { type: "mock", result: { status: "shipped" } },
    }],
    handoff: { queue: "support" },
    ...over,
  });

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, roles] of [[acme, "admin@acme.test", ["tenant_admin"]], [acme, "sup@acme.test", ["supervisor"]], [globex, "admin@globex.test", ["tenant_admin"]]] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email, roles, password: PW })).status).toBe(201);
    }
    await dbi.admin.query(
      "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8001')", [acme]);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  const sessions = new Map<string,ReturnType<typeof client>>();
  const as = async (email: string) => {
    const session=sessions.get(email);
    if (session) return session;
    const c = client(h.app);
    expect((await c.login(email, PW)).status).toBe(200);
    sessions.set(email,c);
    return c;
  };
  const kv = () => h.bus.kvLocal.get(KV_BUCKET) ?? new Map<string, string>();

  it("creates a draft, refuses bad definitions and keeps drafts out of the voice agent's bucket", async () => {
    const admin = await as("admin@acme.test");
    const bad = await admin.post(`/tenants/${acme}/ai-agents`, { agent_id: "noor", definition: def({ default_language: "fr" }) });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.some((e: { field: string }) => e.field === "definition.default_language")).toBe(true);
    const http = await admin.post(`/tenants/${acme}/ai-agents`, {
      agent_id: "noor", definition: def({ tools: [{ name: "x_y", description: "d", parameters: { type: "object" }, executor: { type: "http", url: "http://169.254.169.254/" } }] }),
    });
    expect(http.status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/ai-agents`, { agent_id: "live", definition: def() })).status).toBe(422);

    const r = await admin.post(`/tenants/${acme}/ai-agents`, { agent_id: "noor", definition: def(), note: "first" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ agent_id: "noor", status: "draft", draft_version: 1 });
    expect((await admin.post(`/tenants/${acme}/ai-agents`, { agent_id: "noor", definition: def() })).status).toBe(409);
    expect(kv().size).toBe(0);

    const list = await admin.get(`/tenants/${acme}/ai-agents`);
    expect(list.body.items).toEqual([expect.objectContaining({ agent_id: "noor", status: "draft", languages: ["en", "ar"], profile: "dev_sim", handoff_queue: "support", tools: 1 })]);
  });

  it("refuses to publish without a handover queue that exists", async () => {
    const admin = await as("admin@acme.test");
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ handoff: {} }) })).status).toBe(200);
    const none = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(none.status).toBe(422);
    expect(none.body.code).toBe("handover_queue_required");
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ handoff: { queue: "sales" } }) })).status).toBe(200);
    expect((await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {})).body.code).toBe("unknown_queue");
    expect(kv().size).toBe(0);
  });

  it("keeps the agent's topics that always go to a person and the survey switch, within limits", async () => {
    const admin = await as("admin@acme.test");
    const ok = await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ handoff: { queue: "support", topics: ["legal advice", "استشارة قانونية"] } }) });
    expect(ok.status).toBe(200);
    const detail = await admin.get(`/tenants/${acme}/ai-agents/noor`);
    expect(detail.body.draft.definition.handoff.topics).toEqual(["legal advice", "استشارة قانونية"]);
    for (const topics of [["x"], ["y".repeat(81)], Array.from({ length: 51 }, (_, i) => `topic ${i}`)]) {
      expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ handoff: { queue: "support", topics } }) })).status).toBe(422);
    }
    // End-of-call satisfaction question (P1-03).
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ survey: { enabled: true, question: { en: "Score us 1 to 5?" } } }) })).status).toBe(200);
    expect((await admin.get(`/tenants/${acme}/ai-agents/noor`)).body.draft.definition.survey).toEqual({ enabled: true, question: { en: "Score us 1 to 5?" } });
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ survey: { enabled: true, mode: "sms" } }) })).status).toBe(422);
  });

  it("publishes to the bucket, starts a new draft on edit, and rolls back to an older version", async () => {
    const admin = await as("admin@acme.test");
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def() })).body).toMatchObject({ draft_version: 1 });
    const p1 = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(p1.status).toBe(200);
    expect(p1.body).toMatchObject({ status: "published", published_version: 1, synced: true });
    const v1 = JSON.parse(kv().get(`${acme}.noor`)!);
    expect(v1).toMatchObject({ tenant_id: acme, agent_id: "noor", version: 1, definition: { name: "Noor", handoff: { queue: "support" } } });
    expect(h.events.some((e) => e.subject === `zc.${acme}.ai.agent.published` && e.data.version === 1)).toBe(true);

    // Editing a published agent starts version 2; the published one stays on calls until v2 is published.
    const d2 = await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ name: "Noor 2", instructions: "v2" }) });
    expect(d2.body).toMatchObject({ draft_version: 2, published_version: 1 });
    expect(JSON.parse(kv().get(`${acme}.noor`)!).version).toBe(1);
    expect((await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {})).body.published_version).toBe(2);
    expect(JSON.parse(kv().get(`${acme}.noor`)!)).toMatchObject({ version: 2, definition: { name: "Noor 2", instructions: "v2" } });

    const nothing = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(nothing.status).toBe(409);
    const back = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, { version: 1 });
    expect(back.body).toMatchObject({ published_version: 1 });
    expect(JSON.parse(kv().get(`${acme}.noor`)!)).toMatchObject({ version: 1, definition: { name: "Noor" } });

    const versions = await admin.get(`/tenants/${acme}/ai-agents/noor/versions`);
    expect(versions.body.items.map((v: { version: number; is_published: boolean }) => [v.version, v.is_published])).toEqual([[2, false], [1, true]]);
    const one = await admin.get(`/tenants/${acme}/ai-agents/noor`);
    expect(one.body).toMatchObject({ status: "published", published_version: 1, draft_version: null, name: "Noor", published: { version: 1 } });

    const log = await dbi.admin.query("SELECT action FROM audit_log WHERE tenant_id = $1 AND target = 'noor' ORDER BY id", [acme]);
    expect(log.rows.map((r) => r.action)).toContain("ai_agent.rollback");
  });

  it("copies published agents again at start-up", async () => {
    h.bus.kvLocal.get(KV_BUCKET)!.clear();
    expect(await syncPublishedAgents(h.db, h.bus)).toBe(1);
    expect(JSON.parse(kv().get(`${acme}.noor`)!).version).toBe(1);
  });

  it("lets supervisors read but not change, and keeps companies apart", async () => {
    const sup = await as("sup@acme.test");
    expect((await sup.get(`/tenants/${acme}/ai-agents/noor`)).status).toBe(200);
    expect((await sup.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def() })).status).toBe(403);
    expect((await sup.post(`/tenants/${acme}/ai-agents/noor/publish`, {})).status).toBe(403);
    const other = await as("admin@globex.test");
    expect([403, 404]).toContain((await other.get(`/tenants/${acme}/ai-agents`)).status);
    expect((await other.get(`/tenants/${globex}/ai-agents/noor`)).status).toBe(404);
    expect((await other.get(`/tenants/${globex}/ai-agents`)).body.items).toEqual([]);
  });

  it("only admins can disable and restore the exact live version while preserving drafts", async () => {
    const admin=await as("admin@acme.test");
    const sup=await as("sup@acme.test");
    const base=`/tenants/${acme}/ai-agents`;
    const path=base+"/tempagent";
    await admin.post(base,{agent_id:"tempagent",definition:def()});
    expect((await admin.post(path+"/publish",{})).status).toBe(200);
    expect((await admin.put(path+"/draft",{definition:def({name:"Pending edits"})})).status).toBe(200);
    const off={enabled:false,version:1};
    expect((await sup.post(path+"/availability",off)).status).toBe(403);
    expect((await admin.post(path+"/availability",{...off,version:2})).status).toBe(409);
    expect((await admin.post(path+"/availability",off)).status).toBe(200);
    expect(JSON.parse(kv().get(acme+".tempagent")!).paused).toBe(true);
    expect((await admin.get(path)).body).toMatchObject({paused_version:1,draft_version:2,published_version:null});
    expect((await admin.post(path+"/availability",{enabled:true,version:2})).status).toBe(409);
    expect((await admin.post(path+"/availability",{enabled:true,version:1})).status).toBe(200);
    expect(JSON.parse(kv().get(acme+".tempagent")!).version).toBe(1);
    expect((await admin.get(path)).body).toMatchObject({published_version:1,paused_version:null,draft_version:2});
    await admin.post(path+"/archive",{});
  });

  it("archives: the agent leaves the bucket, and an edit brings it back as a draft", async () => {
    const admin = await as("admin@acme.test");
    expect((await admin.post(`/tenants/${acme}/ai-agents/noor/archive`, {})).body).toMatchObject({ status: "archived", synced: true });
    expect(kv().has(`${acme}.noor`)).toBe(false);
    expect(h.events.some((e) => e.subject === `zc.${acme}.ai.agent.archived`)).toBe(true);
    const d = await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ name: "Noor 3" }) });
    expect(d.body).toMatchObject({ draft_version: 3, published_version: null });
    expect((await admin.get(`/tenants/${acme}/ai-agents/noor`)).body).toMatchObject({ status: "draft", name: "Noor 3" });
  });
  it("starts a test call of the draft on the voice agent (P2-04), for supervisors too, audited", async () => {
    const got: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const stub = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        got.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? ""), body: JSON.parse(b || "{}") });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ test_call_id: "tc-1", transcript: [{ role: "agent", text: "Hello" }] }));
      });
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    process.env.VOICE_AGENT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      const sup = await as("sup@acme.test");
      const r = await sup.post(`/tenants/${acme}/ai-agents/noor/test-calls`, { caller_verified: true });
      expect(r.status).toBe(201);
      expect(r.body.test_call_id).toBe("tc-1");
      expect(got[0]!.url).toBe(`/api/v1/tenants/${acme}/voice/test-calls`);
      expect(got[0]!.auth).toMatch(/^Bearer ey/);
      expect(got[0]!.body).toMatchObject({ agent_id: "noor", version: "version 3 (draft)", definition: { name: "Noor 3" },
        facts: { identity: { verified: true, otp_verified: true } } });
      // An older version by number; no facts unless asked.
      const v1 = await sup.post(`/tenants/${acme}/ai-agents/noor/test-calls`, { version: 1 });
      expect(v1.status).toBe(201);
      expect(got[1]!.body).toMatchObject({ version: "version 1" });
      expect(got[1]!.body.facts).toBeUndefined();
      expect((await sup.post(`/tenants/${acme}/ai-agents/noor/test-calls`, { version: 99 })).status).toBe(404);
      expect((await sup.post(`/tenants/${acme}/ai-agents/nobody/test-calls`, {})).status).toBe(404);
      const other = await as("admin@globex.test");
      expect([403, 404]).toContain((await other.post(`/tenants/${acme}/ai-agents/noor/test-calls`, {})).status);
      const log = await dbi.admin.query("SELECT action, detail FROM audit_log WHERE tenant_id = $1 AND action = 'ai_agent.test_call' ORDER BY id", [acme]);
      expect(log.rows.map((x) => x.detail.version)).toEqual([3, 1]);
      process.env.VOICE_AGENT_URL = "http://127.0.0.1:9";
      expect((await sup.post(`/tenants/${acme}/ai-agents/noor/test-calls`, {})).status).toBe(503);
    } finally {
      delete process.env.VOICE_AGENT_URL;
      stub.close();
    }
  });
});
