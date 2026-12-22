import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * The AI agents menu count (build plan P0-03, routes/ai-agents.ts): live AI calls from the voice
 * agent for real companies, the seeded history for simulated (demo) companies, and no count at all
 * when the voice agent does not answer.
 */
suite("AI agents live count (P0-03)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let real: Awaited<ReturnType<typeof makeApp>>;
  let demo: Awaited<ReturnType<typeof makeApp>>;
  let stub: Server;
  const seen: Array<{ url: string; auth: string }> = [];
  let acme = "";
  let builtins = false;

  beforeAll(async () => {
    stub = createServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? "") });
      res.setHeader("content-type", "application/json");
      if (req.url?.split("?")[0]?.endsWith("/voice/agents")) {
        if (builtins) {
          const enabled=real.bus.kvLocal.get("zc_ai_agents")?.get(acme+".builtin.support")!=="disabled";
          res.end(JSON.stringify({items:[{id:"support",name:"Support",source:"file",enabled}]}));
          return;
        }
        res.end(JSON.stringify({ items: [{ id: "noor", name: "Noor", languages: ["ar", "en"] }, { id: "sami", name: "Sami", languages: ["en"] }] }));
      } else if (req.url?.endsWith("/voice/sessions")) {
        res.end(JSON.stringify({ items: [{ agent_id: "noor" }, { agent_id: "noor" }, { agent_id: "sami" }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    process.env.VOICE_AGENT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    dbi = await freshDatabase();
    real = await makeApp(dbi);
    demo = await makeApp(dbi, { simulate: true });
    const creds = await bootstrapAdmin(real.db);
    const root = client(real.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]],["sup@acme.test", ["supervisor"]], ["agent@acme.test", ["agent"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email, roles, password: "Ai-Agents-Passw0rd!" })).status).toBe(201);
    }
    // Seeded history: two AI sessions in progress at this moment a week ago (one known only by its
    // duration), one long finished.
    await dbi.admin.query(
      `INSERT INTO rpt_ai_sessions (tenant_id, session_id, agent_name, started_at, ended_at, duration_sec, outcome) VALUES
         ($1, 's1', 'Noor', now() - interval '7 days 3 minutes', now() - interval '7 days' + interval '2 minutes', NULL, 'resolved'),
         ($1, 's2', 'Sami', now() - interval '7 days 1 minute', NULL, 300, 'resolved'),
         ($1, 's3', 'Noor', now() - interval '7 days 50 minutes', now() - interval '7 days 40 minutes', NULL, 'resolved')`,
      [acme],
    );
  });
  afterAll(async () => {
    delete process.env.VOICE_AGENT_URL;
    await real?.close();
    await demo?.close();
    await dbi?.drop();
    stub?.close();
  });

  const as = async (h: typeof real, email: string) => {
    const c = client(h.app);
    expect((await c.login(email, "Ai-Agents-Passw0rd!")).status).toBe(200);
    return c;
  };

  it("counts the voice agent's live sessions per AI agent, asking as web-admin with a short token", async () => {
    const sup = await as(real, "sup@acme.test");
    const r = await sup.get(`/tenants/${acme}/ai-agents/live`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      live: 3, source: "voice-agent",
      agents: [{ id: "noor", name: "Noor", languages: ["ar", "en"], live: 2 }, { id: "sami", name: "Sami", languages: ["en"], live: 1 }],
    });
    expect(seen.some((s) => s.url === `/api/v1/tenants/${acme}/voice/sessions` && /^Bearer ey/.test(s.auth))).toBe(true);
  });

  it("verifies built-in availability with the voice service and restricts switches to admins", async()=>{
    builtins=true;
    try {
      const sup=await as(real,"sup@acme.test"), admin=await as(real,"admin@acme.test");
      const base="/tenants/"+acme+"/ai-agents/";
      const toggle=base+"support/builtin-availability";
      expect((await sup.post(toggle,{enabled:false})).status).toBe(403);
      expect((await admin.post(base+"unknown/builtin-availability",{enabled:false})).status).toBe(404);
      expect((await admin.post(toggle,{enabled:false})).body).toEqual({enabled:false,synced:true});
      expect((await admin.post(toggle,{enabled:true})).body).toEqual({enabled:true,synced:true});
    } finally { builtins=false; }
  });

  it("refuses agents (the menu item is for supervisors and admins)", async () => {
    const agent = await as(real, "agent@acme.test");
    expect((await agent.get(`/tenants/${acme}/ai-agents/live`)).status).toBe(403);
  });

  it("demo companies count the seeded AI sessions that were in progress a week ago", async () => {
    const sup = await as(demo, "sup@acme.test");
    const r = await sup.get(`/tenants/${acme}/ai-agents/live`);
    expect(r.status).toBe(200);
    expect(r.body.source).toBe("demo");
    expect(r.body.live).toBe(2);
    expect(r.body.agents.map((a: { name: string; live: number }) => [a.name, a.live])).toEqual([["Noor", 1], ["Sami", 1]]);
  });

  it("shows no count, not an error, when the voice agent does not answer", async () => {
    process.env.VOICE_AGENT_URL = "http://127.0.0.1:9";
    try {
      const other = await makeApp(dbi);
      try {
        const sup = await as(other, "sup@acme.test");
        const r = await sup.get(`/tenants/${acme}/ai-agents/live`);
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ live: null, source: "unavailable", agents: [] });
      } finally {
        await other.close();
      }
    } finally {
      process.env.VOICE_AGENT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    }
  });
});
