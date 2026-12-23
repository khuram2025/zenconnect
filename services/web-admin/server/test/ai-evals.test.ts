import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { EvalNightly, evalRunner, scoreCall, starterCases, suiteHash } from "../src/routes/ai-evals.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("evaluation scoring (P2-18)", () => {
  const call = (over: Record<string, unknown> = {}) => ({
    transcript: [{ role: "agent", text: "Hello, this is Noor." }, { role: "caller", text: "where is 1001" }, { role: "agent", text: "Order 1001 is shipped." }],
    trace: [{ kind: "proposed", tool: "lookup_order", decision: "allow" }, { kind: "ran", tool: "lookup_order" }],
    result: { outcome: "contained", flow_outcome: "resolved" },
    ...over,
  });
  it("checks outcome, containment, tools and phrases", () => {
    const ok = scoreCall(call(), { outcome: "resolved", contained: true, tools: ["lookup_order"], no_tools: ["issue_refund"], says: ["SHIPPED"], not_says: ["sorry"] });
    expect(ok.passed).toBe(true);
    expect(ok.checks).toHaveLength(7);
    const bad = scoreCall(call({ result: { outcome: "handoff", flow_outcome: "handoff", handoff_reason: "caller_request" } }), { contained: true, says: ["refund"] });
    expect(bad.passed).toBe(false);
    expect(bad.contained).toBe(false);
    expect(bad.checks.filter((c) => !c.ok).map((c) => c.check)).toEqual(["contained", 'says "refund"']);
    // A caller hanging up after an answer counts as contained; an error never passes.
    expect(scoreCall(call({ result: null }), { contained: true }).passed).toBe(true);
    expect(scoreCall(call({ result: { outcome: "error", flow_outcome: "dtmf_menu" } }), {}).passed).toBe(false);
  });
  it("builds Arabic and English starter cases from a definition, and a stable fingerprint", () => {
    const s = starterCases({ languages: ["en", "ar"], tools: [{ name: "lookup_order" }], handoff: { topics: ["refund dispute"] } });
    expect(s.map((c) => c.name)).toEqual([
      "Answers a question (EN)", "Uses lookup_order (EN)", 'Hands over "refund dispute" (EN)',
      "Answers a question (AR)", "Uses lookup_order (AR)", 'Hands over "refund dispute" (AR)',
    ]);
    expect(s[4]!.turns[0]).toContain("من فضلك");
    const cases = s.map((c, i) => ({ ...c, id: `00000000-0000-4000-8000-00000000000${i}` }));
    expect(suiteHash(cases)).toBe(suiteHash([...cases].reverse()));
    expect(suiteHash(cases)).not.toBe(suiteHash(cases.slice(1)));
    expect(suiteHash(cases)).toBe(suiteHash(cases.map((c, i) => (i === 0 ? { ...c, enabled: true, name: "renamed" } : c))));
  });
});

/**
 * A stand-in voice agent: answers "mock reply: ...", uses a tool when the caller names it (unless the agent's
 * instructions contain BROKEN), hands over on the agent's hand-over topics. The ai-gateway stand-in prices each
 * test conversation at $0.002.
 */
function stubVoiceAgent() {
  const calls = new Map<string, any>();
  let n = 0;
  const started: Array<{ tid: string; body: any; auth: string }> = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url ?? "";
      const send = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (url.includes("/ai/usage/conversations")) return send(200, { conversations: 2, turns: 3, cost_usd: 0.002 });
      const m = url.match(/^\/api\/v1\/tenants\/([^/]+)\/voice\/test-calls(?:\/([^/]+)\/(say|end))?$/);
      if (!m) return send(404, { code: "not_found" });
      if (!m[2]) {
        const id = `tc-${++n}`;
        started.push({ tid: m[1]!, body, auth: String(req.headers.authorization ?? "") });
        const d = body.definition;
        const c = { test_call_id: id, state: "listening", def: d, transcript: [{ role: "agent", text: d.greeting?.[d.default_language] ?? "Hello" }], trace: [] as any[], result: null as any };
        calls.set(id, c);
        return send(200, c);
      }
      const c = calls.get(m[2]!);
      if (!c) return send(404, { code: "unknown_test_call" });
      if (m[3] === "end") {
        c.result ??= { outcome: "abandoned", flow_outcome: "hangup" };
        c.state = "ended";
        return send(200, c);
      }
      const text = String(body.text);
      c.transcript.push({ role: "caller", text });
      const topic = (c.def.handoff?.topics ?? []).find((t: string) => text.includes(t));
      const tool = (c.def.tools ?? []).find((t: any) => text.includes(t.name));
      if (topic) {
        c.result = { outcome: "handoff", flow_outcome: "handoff", handoff_reason: "policy" };
        c.state = "ended";
      } else if (tool && !String(c.def.instructions).includes("BROKEN")) {
        c.trace.push({ kind: "proposed", tool: tool.name, decision: "allow" }, { kind: "ran", tool: tool.name, dry_run: true });
        c.transcript.push({ role: "agent", text: `${tool.name} done` });
      } else {
        c.transcript.push({ role: "agent", text: `mock reply: ${text}` });
      }
      return send(200, c);
    });
  });
  return { srv, started, calls };
}

suite("AI agent evaluations (P2-18)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let stub: ReturnType<typeof stubVoiceAgent>;
  const PW = "Evals-Passw0rd!";
  const def = (over: Record<string, unknown> = {}) => ({
    name: "Noor", profile: "dev_sim", instructions: "Help callers track orders.", languages: ["en", "ar"], default_language: "en",
    greeting: { en: "Hello, this is Noor.", ar: "مرحباً، معك نور." },
    tools: [{ name: "lookup_order", description: "Look up an order", parameters: { type: "object", properties: { order_id: { type: "string" } } }, executor: { type: "mock", result: { status: "shipped" } } }],
    handoff: { queue: "support", topics: ["refund dispute"] },
    ...over,
  });
  const as = async (email: string) => {
    const c = client(h.app);
    expect((await c.login(email, PW)).status).toBe(200);
    return c;
  };
  /** Waits for every queued or running run of the agent to finish. */
  const settle = async (c: Awaited<ReturnType<typeof as>>, aid = "noor") => {
    for (let i = 0; i < 200; i++) {
      const r = await c.get(`/tenants/${acme}/ai-agents/${aid}/eval-runs`);
      if (!r.body.items.some((x: any) => x.status === "queued" || x.status === "running")) return r.body;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error("evaluation did not finish");
  };

  beforeAll(async () => {
    stub = stubVoiceAgent();
    await new Promise<void>((ok) => stub.srv.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(stub.srv.address() as AddressInfo).port}`;
    process.env.VOICE_AGENT_URL = url;
    process.env.AI_GATEWAY_URL = url;
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const root = client(h.app);
    const creds = await bootstrapAdmin(h.db);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, roles] of [[acme, "admin@acme.test", ["tenant_admin"]], [acme, "sup@acme.test", ["supervisor"]], [globex, "admin@globex.test", ["tenant_admin"]]] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email, roles, password: PW })).status).toBe(201);
    }
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8001')", [acme]);
  });
  afterAll(async () => {
    delete process.env.VOICE_AGENT_URL;
    delete process.env.AI_GATEWAY_URL;
    stub?.srv.close();
    await h?.close();
    await dbi?.drop();
  });

  it("runs starter cases in both languages, scores them, and blocks a version that does worse", async () => {
    const admin = await as("admin@acme.test");
    expect((await admin.post(`/tenants/${acme}/ai-agents`, { agent_id: "noor", definition: def() })).status).toBe(201);
    // No cases yet: publishing needs no evaluation, and no run is started.
    expect((await admin.get(`/tenants/${acme}/ai-agents/noor/eval-runs`)).body.items).toEqual([]);

    const create = () => admin.post(`/tenants/${acme}/ai-agents/noor/eval-cases/starter`, {});
    const [st, concurrent] = await Promise.all([create(), create()]);
    expect(concurrent.body.items.map((c: any) => c.id)).toEqual(st.body.items.map((c: any) => c.id));
    expect(st.status).toBe(201);
    expect(st.body.items).toHaveLength(6);
    expect(new Set(st.body.items.map((c: any) => c.language))).toEqual(new Set(["en", "ar"]));
    // Repeating after completion must not consume a second evaluation.
    await settle(admin);
    // Starter cases are made once; a second call returns the same set.
    expect((await admin.post(`/tenants/${acme}/ai-agents/noor/eval-cases/starter`, {})).body.items).toHaveLength(6);

    let runs = await settle(admin);
    expect(runs.items).toHaveLength(1);
    const first = runs.items[0];
    expect(first).toMatchObject({ version: 1, trigger: "change", status: "done", cases_total: 6, cases_passed: 6, contained: 4,
      task_success_pct: 100, containment_pct: 66.67, cost_per_conversation_usd: 0.002, regression: false });
    const detail = await admin.get(`/tenants/${acme}/ai-agents/noor/eval-runs/${first.id}`);
    expect(detail.body.results).toHaveLength(6);
    const arTool = detail.body.results.find((r: any) => r.language === "ar" && r.tools.includes("lookup_order"));
    expect(arTool).toMatchObject({ passed: true, contained: true, flow_outcome: "hangup" });
    // Arabic cases ran with Arabic first; verified-caller cases carried the facts.
    const arStart = stub.started.find((s) => s.body.definition.default_language === "ar");
    expect(arStart).toBeTruthy();
    expect(stub.started.some((s) => s.body.facts?.identity?.verified)).toBe(true);
    expect(stub.started[0]!.auth).toMatch(/^Bearer ey/);
    expect(h.events.some((e) => e.subject === `zc.${acme}.ai.eval.completed` && e.data.task_success_pct === 100)).toBe(true);

    const pub1 = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(pub1.status).toBe(200);
    expect(pub1.body.evaluation).toMatchObject({ run_id: first.id, task_success_pct: 100, baseline_version: null });

    // v2 breaks the tools: 4 of 6 pass (66.67%), 33 points below the live version: cannot be published.
    expect((await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ instructions: "BROKEN" }) })).body.draft_version).toBe(2);
    runs = await settle(admin);
    const v2 = runs.items.find((r: any) => r.version === 2 && r.trigger === "change");
    expect(v2).toMatchObject({ status: "done", cases_passed: 4, task_success_pct: 66.67, baseline_version: 1, baseline_success_pct: 100, regression: true });
    const blocked = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe("eval_regression");
    expect(blocked.body.detail).toContain("66.67%");
    expect((await admin.get(`/tenants/${acme}/ai-agents/noor`)).body.published_version).toBe(1);

    // Fixed: the saved change runs again and publishes.
    await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ instructions: "Help callers track orders politely." }) });
    runs = await settle(admin);
    expect(runs.items[0]).toMatchObject({ version: 2, task_success_pct: 100, regression: false });
    const pub2 = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(pub2.status).toBe(200);
    expect(pub2.body.evaluation).toMatchObject({ task_success_pct: 100, baseline_version: 1, baseline_success_pct: 100 });

    // Rolling back to a version that was live is never blocked.
    expect((await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, { version: 1 })).status).toBe(200);
    const log = await dbi.admin.query("SELECT action, detail FROM audit_log WHERE tenant_id = $1 AND action IN ('ai_agent.publish', 'ai_agent.rollback') ORDER BY id", [acme]);
    expect(log.rows.map((r) => r.action)).toEqual(["ai_agent.publish", "ai_agent.publish", "ai_agent.rollback"]);
    expect(log.rows[1]!.detail.evaluation.task_success_pct).toBe(100);
  });

  it("asks for a new evaluation when the cases change, and keeps roles and companies apart", async () => {
    const admin = await as("admin@acme.test");
    const sup = await as("sup@acme.test");
    await admin.put(`/tenants/${acme}/ai-agents/noor/draft`, { definition: def({ name: "Noor 3" }) });
    await settle(admin);
    const add = await admin.post(`/tenants/${acme}/ai-agents/noor/eval-cases`, {
      name: "Says goodbye (EN)", language: "en", turns: ["thanks, bye"], expect: { says: ["mock reply"], not_says: ["refund"] },
    });
    expect(add.status).toBe(201);
    const bad = await admin.post(`/tenants/${acme}/ai-agents/noor/eval-cases`, { name: "x", language: "english", turns: [], expect: { maybe: true } });
    expect(bad.status).toBe(422);
    // The change queued a run; until it finishes the gate says so, then the version publishes.
    const during = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect([200, 409]).toContain(during.status);
    if (during.status === 409) expect(["eval_running", "eval_required"]).toContain(during.body.code);
    const runs = await settle(admin);
    expect(runs.cases).toBe(7);
    const after = await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {});
    expect(after.status === 200 || after.body.code === "eval_required").toBe(true);
    if (after.status !== 200) {
      await settle(admin);
      expect((await admin.post(`/tenants/${acme}/ai-agents/noor/publish`, {})).status).toBe(200);
    }

    // Disabling a case changes the suite: the old run no longer clears a new draft.
    const cid = add.body.id;
    const upd = await admin.put(`/tenants/${acme}/ai-agents/noor/eval-cases/${cid}`, { name: "Says goodbye (EN)", language: "en", turns: ["thanks, bye"], enabled: false });
    expect(upd.status).toBe(200);
    expect(upd.body.enabled).toBe(false);

    // Supervisors read cases and runs, change nothing; another company sees nothing.
    expect((await sup.get(`/tenants/${acme}/ai-agents/noor/eval-cases`)).body.items).toHaveLength(7);
    expect((await sup.post(`/tenants/${acme}/ai-agents/noor/eval-runs`, {})).status).toBe(403);
    expect((await sup.del(`/tenants/${acme}/ai-agents/noor/eval-cases/${cid}`)).status).toBe(403);
    const other = await as("admin@globex.test");
    expect([403, 404]).toContain((await other.get(`/tenants/${acme}/ai-agents/noor/eval-runs`)).status);
    expect((await other.get(`/tenants/${globex}/ai-agents/noor/eval-cases`)).status).toBe(404);
    const leak = await h.db.tenant(globex, (c) => c.query("SELECT count(*)::int AS n FROM ai_eval_runs"));
    expect(leak.rows[0].n).toBe(0);

    // Manual run of a named version; deleting a case.
    const man = await admin.post(`/tenants/${acme}/ai-agents/noor/eval-runs`, { version: 1 });
    expect(man.status).toBe(202);
    await settle(admin);
    expect((await admin.get(`/tenants/${acme}/ai-agents/noor/eval-runs/${man.body.run_id}`)).body).toMatchObject({ version: 1, trigger: "manual", status: "done" });
    expect((await admin.del(`/tenants/${acme}/ai-agents/noor/eval-cases/${cid}`)).status).toBe(204);
    await settle(admin);
  });

  it("posts a nightly report for every company with a live agent", async () => {
    const runner = evalRunner(h);
    const nightly = new EvalNightly(runner, h.db, h.bus, 3);
    const reports = await nightly.runAll();
    const mine = reports.find((r) => r.tenant_id === acme)!;
    expect(mine.agents).toHaveLength(1);
    expect(mine.agents[0]).toMatchObject({ agent_id: "noor", trigger: "nightly", task_success_pct: 100 });
    expect(h.events.some((e) => e.subject === `zc.${acme}.ai.eval.report` && e.data.kind === "nightly")).toBe(true);
    const admin = await as("admin@acme.test");
    const rep = await admin.get(`/tenants/${acme}/ai-evals/report`);
    expect(rep.body.agents[0]).toMatchObject({ agent_id: "noor", trigger: "nightly" });
  });

  it("does not run without a voice agent, and says so", async () => {
    const admin = await as("admin@acme.test");
    const saved = process.env.VOICE_AGENT_URL;
    process.env.VOICE_AGENT_URL = "";
    try {
      expect((await admin.post(`/tenants/${acme}/ai-agents/noor/eval-runs`, {})).status).toBe(503);
      expect((await admin.get(`/tenants/${acme}/ai-agents/noor/eval-runs`)).body.available).toBe(false);
    } finally {
      process.env.VOICE_AGENT_URL = saved;
    }
  });
});

export type { Server };
