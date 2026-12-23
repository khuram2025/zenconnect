import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { moodOf } from "../src/routes/call-intelligence.js";

const suite = ADMIN_URL ? describe : describe.skip;

describe("moodOf", () => {
  it("uses conv-intel's thresholds", () => {
    expect(moodOf(null)).toBeNull();
    expect(moodOf(0.25)).toBe("positive");
    expect(moodOf(0.24)).toBe("neutral");
    expect(moodOf(-0.25)).toBe("negative");
  });
});

/**
 * Call intelligence, the calls view (routes/call-intelligence.ts): the list with what the AI found in each
 * call, the totals for the same filters, one call's full record, and who may read them.
 */
suite("call intelligence: calls", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let root: ReturnType<typeof client>;
  const c: Record<string, ReturnType<typeof client>> = {};
  const ext: Record<string, string> = {};
  const uuid: Record<string, string> = {};
  const sales = randomUUID(), support = randomUUID();
  const people = randomUUID(), aiCard = randomUUID();
  const PW = "Calls-Passw0rd!";
  const base = () => `/tenants/${acme}/call-intelligence`;
  const q = (sql: string, args: unknown[] = []) => dbi.admin.query(sql, args);

  interface CallSpec {
    tid?: string; from: string; ago: number; talk?: number; direction?: "inbound" | "outbound"; answeredBy?: string; queue?: string; recorded?: boolean;
    name?: string; abandoned?: boolean;
    ai?: { agent: string; name: string; outcome: string; intent: string; seconds: number; reason?: string };
    conv?: { lang?: string; sentiment: number; summary: string; topic?: string; action?: boolean; score?: number; needsReview?: boolean; lines: Array<[string, string, string?]> };
    aiConv?: { sentiment: number; summary: string; score: number; lines: Array<[string, string]> };
    csat?: number;
  }
  const call = async (key: string, o: CallSpec) => {
    const tid = o.tid ?? acme;
    const id = (uuid[key] = randomUUID());
    const start = new Date(Date.now() - o.ago * 60_000);
    const talk = o.talk ?? 0;
    const aiSecs = o.ai?.seconds ?? 0;
    const enq = new Date(start.getTime() + 1000 + aiSecs * 1000);
    const answered = talk > 0 ? new Date(enq.getTime() + 6000) : null;
    const end = new Date((answered ?? enq).getTime() + (talk || (o.abandoned ? 40 : 0)) * 1000);
    const dur = Math.round((end.getTime() - start.getTime()) / 1000);
    const inbound = (o.direction ?? "inbound") === "inbound";
    const picked = o.ai || talk > 0;
    await q(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp,
                         duration, billsec, hangup_cause, recording_path, mos, read_codec)
       VALUES ($1, $2, $3, $4, 'public', $5, $6, $7, $8, $9, $10, $11, 4.2, 'PCMA')`,
      [tid, id, inbound ? o.from : "+97145550100", inbound ? "+97145550100" : o.from, start, picked ? new Date(start.getTime() + 1000) : null, end, dur,
        picked ? dur - 1 : 0, picked ? "NORMAL_CLEARING" : "ORIGINATOR_CANCEL", o.recorded ? `/var/lib/freeswitch/recordings/acme.test/${id}.wav` : null]);
    await q(
      `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions,
                              answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [tid, id, inbound ? "inbound" : "outbound", inbound ? o.from : "+97145550100", o.name ?? null, inbound ? "+97145550100" : o.from,
        o.answeredBy ? [o.answeredBy] : [], o.answeredBy ?? null, o.queue ?? null, start, picked ? new Date(start.getTime() + 1000) : null, end, picked ? dur - 1 : 0]);
    let session = "";
    if (o.ai) {
      session = randomUUID();
      await q(
        `INSERT INTO rpt_ai_sessions (tenant_id, session_id, call_id, channel, agent_name, language, intent, started_at, ended_at, duration_sec,
                                      turns, outcome, handoff_reason, agent_id, languages_used, tools_called, barge_ins)
         VALUES ($1, $2, $3, 'voice', $4, 'en', $5, $6, $7, $8, 3, $9, $10, $11, '{en}', 2, 0)`,
        [tid, session, id, o.ai.name, o.ai.intent, new Date(start.getTime() + 1000), enq, aiSecs, o.ai.outcome, o.ai.reason ?? null, o.ai.agent]);
    }
    if (o.queue) {
      const contact = randomUUID();
      await q(
        `INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, channel, leg_started_at, contact_enqueued_at, answered_at, extension,
                                     wait_seconds, within_sla, ended_at, outcome, talk_seconds, updated_at)
         VALUES ($1, $2, $3, $4, 'voice', $5, $5, $6, $7, $8, $9, $10, $11, $12, $10)`,
        [tid, contact, id, o.queue, enq, answered, o.answeredBy ?? null, answered ? 6 : 40, answered ? true : null, end, answered ? "completed" : "abandoned", talk || null]);
    }
    const conversation = async (callId: string, startedAt: Date, v: { lang?: string; sentiment: number; summary: string; topic?: string; action?: boolean;
      score?: number; needsReview?: boolean; lines: Array<[string, string, string?]> }, aiAgent: string | null) => {
      const cid = randomUUID();
      await q(
        `INSERT INTO insight_conversations (id, tenant_id, call_id, channel, status, agent_extension, queue_id, direction, language, source, started_at,
                                            ended_at, customer_sentiment, post_call_status, ai_agent_id, ai_facts)
         VALUES ($1, $2, $3, 'voice', 'ended', $4, $5, 'inbound', $6, 'live', $7, $8, $9, 'done', $10, $11)`,
        [cid, tid, callId, aiAgent ? null : o.answeredBy ?? null, aiAgent ? null : o.queue ?? null, v.lang ?? "en", startedAt, end, v.sentiment, aiAgent,
          aiAgent ? JSON.stringify({ outcome: o.ai!.outcome, disclosed: true }) : null]);
      let seq = 0;
      for (const [speaker, text, translation] of v.lines) {
        seq += 1;
        await q(
          `INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, lang, start_ms, end_ms, translation, translation_lang)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [tid, cid, seq, speaker, text, v.lang ?? "en", (seq - 1) * 4000, (seq - 1) * 4000 + 3000, translation ?? null, translation ? "en" : null]);
      }
      await q(
        `INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, fields, method, model, status, generated_text)
         VALUES ($1, $2, $3, 'resolved', $4, 'model', 'test-model', 'draft', $3)`,
        [cid, tid, v.summary, JSON.stringify(aiAgent ? { lookup: "Looked up the order" } : {})]);
      if (!aiAgent) {
        await q(
          `INSERT INTO insight_call_insights (tenant_id, conversation_id, customer_talk_ms, agent_talk_ms, silence_ms, overtalk_ms, longest_silence_ms,
                                              longest_agent_monologue_ms, agent_talk_ratio, interruptions, reason, topics, action_items, tracker_hits, method)
           VALUES ($1, $2, 20000, 30000, 4000, 500, 3000, 9000, 0.6, 1, $3, $4, $5, '[]', 'model')`,
          [tid, cid, v.topic ?? null, v.topic ? [v.topic.toLowerCase()] : [], JSON.stringify(v.action ? [{ owner: "agent", text: "Call the customer back", due: "tomorrow" }] : [])]);
      }
      if (v.score !== undefined) {
        const answers = aiAgent
          ? [{ criterion_id: "ai_disclosed", value: "yes", score: 1, source: "rule", evidence: [{ seq: 1, at_ms: 0, quote: v.lines[0]![1] }] }]
          : [{ criterion_id: "resolution_ok", value: v.score >= 80 ? "yes" : "no", score: v.score / 100, source: "ai", reason: "Gave a clear next step.",
            evidence: [{ seq: 2, at_ms: 4000, quote: v.lines[1]?.[1] ?? "" }] }];
        await q(
          `INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version, agent_extension, queue_id, status, evaluator,
                                            score_pct, passed, auto_fail, needs_review, answers, sections, customer_sentiment, ai_agent_id, model)
           VALUES ($1, $2, $3, 1, $4, $5, 'auto', 'ai', $6, $7, false, $8, $9, $10, $11, $12, $13)`,
          [tid, cid, aiAgent ? aiCard : people, aiAgent ? null : o.answeredBy ?? null, aiAgent ? null : o.queue ?? null, v.score, v.score >= 80,
            !!v.needsReview, JSON.stringify(answers), JSON.stringify([{ id: aiAgent ? "opening" : "resolution", name: aiAgent ? "Opening" : "Resolution", score_pct: v.score }]),
            v.sentiment, aiAgent, aiAgent?null:'test-model']);
      }
    };
    if (o.conv && answered) await conversation(id, answered, o.conv, null);
    if (o.aiConv && o.ai) await conversation(`ai:${session}`, new Date(start.getTime() + 1000), o.aiConv, o.ai.agent);
    if (o.csat) {
      await q(
        `INSERT INTO csat_responses (tenant_id, flow_id, flow_version, campaign_slug, call_id, status, end_reason, answers, started_at, ended_at)
         VALUES ($1, $2, 1, 'post-call-csat', $3, 'completed', 'finished', $4, $5, $5)`,
        [tid, randomUUID(), id, JSON.stringify([{ tag: "csat", value: String(o.csat) }]), end]);
    }
  };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [e, n] of [["1002", "Bob Agent"], ["1003", "Carol Agent"], ["1005", "Sara Supervisor"]] as const) {
      ext[e] = (await root.post(`/tenants/${acme}/extensions`, { extension: e, display_name: n })).body.id;
    }
    const users: [string, string[], string | undefined][] = [
      ["admin", ["tenant_admin"], undefined], ["sara", ["supervisor"], "1005"], ["quinn", ["quality"], undefined], ["bob", ["agent"], "1002"],
    ];
    for (const [name, roles, e] of users) {
      expect((await root.post(`/tenants/${acme}/users`, {
        email: `${name}@acme.test`, display_name: name === "bob" ? "Bob Agent" : name, roles, password: PW, ...(e ? { sip_subscriber_id: ext[e] } : {}),
      })).status).toBe(201);
      c[name] = client(h.app);
      expect((await c[name]!.login(`${name}@acme.test`, PW)).status).toBe(200);
    }
    // These reviewers are exercising the full transcript and summary endpoints.
    await q("UPDATE web_users SET recording_playback_allowed=true WHERE tenant_id=$1 AND roles && ARRAY['tenant_admin','supervisor','quality']", [acme]);
    await q(`INSERT INTO acd_queues (id, tenant_id, name, display_name, number, supervisor_extensions) VALUES
               ($1, $3, 'sales', 'Sales', '8000', '{1005}'), ($2, $3, 'support', 'Support', '8001', '{}')`, [sales, support, acme]);
    const bob = (await q("INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) VALUES ($1, $2, 'Bob Agent') RETURNING id", [acme, ext["1002"]])).rows[0]!.id;
    await q("INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ($1, $2, $3, 1)", [acme, sales, bob]);
    for (const [id, name, applies, sections] of [
      [people, "Service standard", "agents", [{ id: "resolution", name: "Resolution", weight: 1, criteria: [{ id: "resolution_ok", label: "Resolved the issue or gave a next step", method: "ai", weight: 1 }] }]],
      [aiCard, "AI agent conversation", "ai_agents", [{ id: "opening", name: "Opening", weight: 1, criteria: [{ id: "ai_disclosed", label: "Told the customer it is an AI", method: "fact", fact: "disclosed", auto_fail: true, weight: 1 }] }]],
    ] as const) {
      await q("INSERT INTO insight_scorecards (id, tenant_id, name, active, is_default, current_version, applies_to) VALUES ($1, $2, $3, true, true, 1, $4)", [id, acme, name, applies]);
      await q("INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition, created_by) VALUES ($1, $2, 1, $3, 'test')",
        [acme, id, JSON.stringify({ name, pass_pct: 80, sections })]);
    }
    const fatima = (await q("INSERT INTO chn_customers (tenant_id, display_name, language) VALUES ($1, 'Fatima Customer', 'ar') RETURNING id", [acme])).rows[0]!.id;
    await q("INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value) VALUES ($1, $2, 'phone', '+971508888888'), ($1, $2, 'email', 'fatima@example.com')", [acme, fatima]);

    // Oldest first.
    await call("earlier", { from: "+971508888888", ago: 3000, talk: 50, answeredBy: "1003", queue: support,
      conv: { sentiment: -0.6, summary: "Customer complained about a late delivery.", topic: "Delivery delay", score: 62, needsReview: true, lines: [["agent", "Hello"], ["customer", "My order is late"]] } });
    await call("person", { from: "+971508888888", ago: 120, talk: 90, answeredBy: "1002", queue: sales, recorded: true, csat: 5,
      conv: { lang: "ar", sentiment: 0.7, summary: "Customer asked for a refund. Agent confirmed it.", topic: "Refund status", action: true, score: 91,
        lines: [["agent", "Ù…Ø±Ø­Ø¨Ø§", "Hello"], ["customer", "Ø£Ø±ÙŠØ¯ Ø§Ø³ØªØ±Ø¯Ø§Ø¯ Ø§Ù„Ù…Ø¨Ù„Øº", "I want a refund"], ["agent", "ØªÙ…", "Done"]] } });
    await call("aiOnly", { from: "+971507777777", ago: 90, ai: { agent: "noor", name: "Noor", outcome: "contained", intent: "Opening hours", seconds: 40 },
      aiConv: { sentiment: 0.3, summary: "Noor (AI agent) answered a question about opening hours.", score: 100, lines: [["agent", "Hello, this is Noor, an AI assistant"], ["customer", "When do you open?"]] } });
    await call("handoff", { from: "+971506666666", ago: 60, talk: 70, answeredBy: "1002", queue: sales, recorded: true, name: "Omar Caller",
      ai: { agent: "noor", name: "Noor", outcome: "handoff", intent: "Where is my order", seconds: 30, reason: "caller_request" },
      aiConv: { sentiment: 0, summary: "Noor (AI agent) handed the call to a person.", score: 75, lines: [["agent", "Hello, this is Noor"], ["customer", "A person please"]] },
      conv: { sentiment: 0.1, summary: "Agent found the parcel.", topic: "Where is my order", score: 84, lines: [["agent", "Hi, Bob here"], ["customer", "Where is my parcel"]] } });
    await call("abandoned", { from: "+971505555555", ago: 30, queue: support, abandoned: true });
    await call("outbound", { from: "+971504444444", ago: 20, direction: "outbound", ai: { agent: "rayan", name: "Rayan", outcome: "contained", intent: "Payment reminder", seconds: 35 } });
    await call("globex", { tid: globex, from: "+971500000000", ago: 5, talk: 10, answeredBy: "1001" });
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  const list = async (who: string, qs = "") => {
    const r = await c[who]!.get(`${base()}/calls${qs ? `?${qs}` : ""}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.items as any[];
  };
  const keys = (items: any[]) => items.map((i) => Object.keys(uuid).find((k) => uuid[k] === i.call_id));

  it("is for supervisors, quality reviewers and admins, inside their own company", async () => {
    expect((await c.bob!.get(`${base()}/calls`)).status).toBe(403);
    expect((await c.bob!.get(`${base()}/calls/summary`)).status).toBe(403);
    expect((await c.bob!.get(`${base()}/calls/${uuid.person}`)).status).toBe(403);
    expect((await c.bob!.get(`${base()}/filters`)).status).toBe(403);
    expect((await c.sara!.get(`/tenants/${globex}/call-intelligence/calls`)).status).toBe(404);
    expect(keys(await list("quinn"))).toEqual(["outbound", "abandoned", "handoff", "aiOnly", "person", "earlier"]);
    expect(keys(await list("admin"))).toEqual(["outbound", "abandoned", "handoff", "aiOnly", "person", "earlier"]);
  });

  it("lists each call with who handled it and what the AI found", async () => {
    const by = Object.fromEntries((await list("sara")).map((i) => [Object.keys(uuid).find((k) => uuid[k] === i.call_id)!, i]));
    expect(by.person).toMatchObject({
      direction: "inbound", outcome: "answered", handled_by: "person", talk_seconds: 90,
      customer: { name: "Fatima Customer", number: "+971508888888" }, agent: { extension: "1002", name: "Bob Agent" }, ai_agent: null,
      queue: { id: sales, name: "Sales" }, language: "ar", topic: "Refund status", summary: "Customer asked for a refund. Agent confirmed it.",
      mood: "positive", score: { pct: 91, passed: true, needs_review: false }, csat: 5, recorded: true, has_transcript: true,
    });
    expect(by.person.customer.id).toBeTruthy();
    expect(by.aiOnly).toMatchObject({
      outcome: "resolved_by_ai", handled_by: "ai", agent: null, ai_agent: { id: "noor", name: "Noor", outcome: "contained" }, topic: "Opening hours",
      mood: "positive", score: { pct: 100, passed: true }, recorded: false, has_transcript: true,
    });
    expect(by.handoff).toMatchObject({
      outcome: "answered", handled_by: "ai_then_person", agent: { extension: "1002" }, ai_agent: { id: "noor", outcome: "handoff" },
      customer: { name: "Omar Caller" }, topic: "Where is my order", score: { pct: 84 },
    });
    expect(by.abandoned).toMatchObject({ outcome: "abandoned", handled_by: "none", agent: null, queue: { name: "Support" }, summary: null, score: null, has_transcript: false });
    expect(by.abandoned.wait_seconds).toBe(40);
    expect(by.outbound).toMatchObject({ direction: "outbound", outcome: "resolved_by_ai", handled_by: "ai", customer: { number: "+971504444444" }, topic: "Payment reminder" });
  });

  it("filters by who handled it, mood, quality, reason, language, queue, agent and words", async () => {
    const f = async (qs: string) => keys(await list("admin", qs));
    expect(await f("handled=ai")).toEqual(["outbound", "aiOnly"]);
    expect(await f("handled=ai_then_person,none")).toEqual(["abandoned", "handoff"]);
    expect(await f("direction=outbound")).toEqual(["outbound"]);
    expect(await f("outcome=abandoned")).toEqual(["abandoned"]);
    expect(await f("mood=negative")).toEqual(["earlier"]);
    expect(await f("mood=positive")).toEqual(["aiOnly", "person"]);
    expect(await f("quality=below")).toEqual(["earlier"]);
    expect(await f("quality=review")).toEqual(["earlier"]);
    expect(await f("quality=passed")).toEqual(["handoff", "person"]);
    expect(await f("quality=unscored")).toEqual(["outbound"]);
    expect(await f("topic=refund%20status")).toEqual(["person"]);
    expect(await f("language=ar")).toEqual(["person"]);
    expect(await f(`queue=${sales}`)).toEqual(["handoff", "person"]);
    expect(await f("extension=1003")).toEqual(["earlier"]);
    expect(await f("ai_agent=noor")).toEqual(["handoff", "aiOnly"]);
    expect(await f("has=transcript")).toEqual(["handoff", "aiOnly", "person", "earlier"]);
    expect(await f("has=recording")).toEqual(["handoff", "person"]);
    expect(await f("min_talk=80")).toEqual(["person"]);
    expect(await f("q=fatima")).toEqual(["person", "earlier"]);
    expect(await f("q=my%20order%20is%20late")).toEqual(["earlier"]);
    expect(await f("has=failed")).toEqual([]);
    expect(await f("has=partial")).toEqual([]);
    expect(await f("has=no_summary")).toEqual(["outbound","abandoned"]);
    expect(await f("q=parcel")).toEqual(["handoff"]);
    expect(await f("q=%2B97150777")).toEqual(["aiOnly"]);
    expect(await f("q=bob")).toEqual(["handoff", "person"]);
    expect(await f(`from=${encodeURIComponent(new Date(Date.now() - 100 * 60_000).toISOString())}`)).toEqual(["outbound", "abandoned", "handoff", "aiOnly"]);
    for (const bad of ["mood=happy", "handled=robot", "queue=1", "from=yesterday", "quality=good", "cursor=abc", "min_talk=-1", "language=Arabic!"]) {
      expect((await c.admin!.get(`${base()}/calls?${bad}`)).status, bad).toBe(422);
    }
  });

  it("pages newest first without repeating or skipping a call", async () => {
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 5; i++) {
      const r = await c.admin!.get(`${base()}/calls?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(r.status).toBe(200);
      seen.push(...keys(r.body.items) as string[]);
      cursor = r.body.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(["outbound", "abandoned", "handoff", "aiOnly", "person", "earlier"]);
    const filtered = await c.admin!.get(`${base()}/calls?limit=1&has=transcript`);
    expect(keys(filtered.body.items)).toEqual(["handoff"]);
    const next = await c.admin!.get(`${base()}/calls?limit=1&has=transcript&cursor=${encodeURIComponent(filtered.body.next_cursor)}`);
    expect(keys(next.body.items)).toEqual(["aiOnly"]);
  });

  it("totals the same filters", async () => {
    const all = (await c.admin!.get(`${base()}/calls/summary`)).body;
    expect(all).toMatchObject({
      total: 6, answered: 3, resolved_by_ai: 2, not_answered: 1, conversations: 5, with_transcript: 4, with_summary: 4, recorded: 2,
      with_mood: 4, positive: 2, negative: 1, scored: 3, rules_only: 1, below_pass: 1, needs_review: 1,
    });
    expect(all.avg_score_pct).toBeCloseTo((62 + 91 + 84) / 3, 1);
    expect(all.topics.map((t: any) => t.topic).sort()).toEqual(["Delivery delay", "Opening hours", "Payment reminder", "Refund status", "Where is my order"]);
    const ai = (await c.admin!.get(`${base()}/calls/summary?handled=ai`)).body;
    expect(ai).toMatchObject({ total: 2, resolved_by_ai: 2, answered: 0, scored: 0, rules_only: 1 });
  });

  it("gives one call's full record", async () => {
    const r = await c.admin!.get(`${base()}/calls/${uuid.handoff}`);
    expect(r.status).toBe(200);
    const d = r.body;
    expect(d.call).toMatchObject({ call_id: uuid.handoff, handled_by: "ai_then_person", summary: "Agent found the parcel." });
    expect(d.ai_session).toMatchObject({ agent_id: "noor", agent_name: "Noor", outcome: "handoff", handoff_reason: "caller_request", intent: "Where is my order" });
    expect(d.steps.map((s: any) => s.kind)).toEqual(["start", "ai", "queue", "talk", "end"]);
    expect(d.parts.map((p: any) => [p.kind, p.who, p.segments.length])).toEqual([["ai", "Noor", 2], ["person", "Bob Agent", 2]]);
    // The AI agent's own words are marked as the AI's; each line has its place on the whole call's clock.
    expect(d.parts[0].segments.map((s: any) => s.speaker)).toEqual(["ai", "customer"]);
    expect(d.parts[0].offset_ms).toBe(1000);
    expect(d.parts[0].segments[1].at_ms).toBe(5000);
    expect(d.parts[1].offset_ms).toBe(37000);
    expect(d.parts[1].segments[1]).toMatchObject({ speaker: "customer", text: "Where is my parcel", start_ms: 4000, at_ms: 41000 });
    expect(d.parts[0].summary).toMatchObject({ summary: "Noor (AI agent) handed the call to a person.", note: "Looked up the order" });
    expect(d.parts[1].summary.summary).toBe("Agent found the parcel.");
    expect(d.quality.map((e: any) => [e.part, e.scorecard_name, e.score_pct, e.pass_pct]).sort()).toEqual([["ai", "AI agent conversation", 75, 80], ["person", "Service standard", 84, 80]]);
    const person = d.quality.find((e: any) => e.part === "person");
    expect(person.answers[0]).toMatchObject({
      criterion_id: "resolution_ok", label: "Resolved the issue or gave a next step", section: "Resolution", value: "yes",
      evidence: [{ seq: 2, at_ms: 4000, quote: "Where is my parcel" }],
    });
    expect(d.quality.find((e: any) => e.part === "ai").answers[0]).toMatchObject({ label: "Told the customer it is an AI", auto_fail: true });
    expect(d.recording).toMatchObject({ available: true, offset_ms: 37000 });
    expect(d.line).toMatchObject({ codec: "PCMA", mos: 4.2 });

    const p = (await c.admin!.get(`${base()}/calls/${uuid.person}`)).body;
    expect(p.parts[0].segments[1]).toMatchObject({ text: "Ø£Ø±ÙŠØ¯ Ø§Ø³ØªØ±Ø¯Ø§Ø¯ Ø§Ù„Ù…Ø¨Ù„Øº", lang: "ar", translation: "I want a refund" });
    expect(p.insights).toMatchObject({ reason: "Refund status", action_items: [{ owner: "agent", text: "Call the customer back", due: "tomorrow" }], agent_talk_ratio: 0.6 });
    expect(p.customer).toMatchObject({
      name: "Fatima Customer", number: "+971508888888", language: "ar", calls: 2, calls_90d: 2, csat: { average: 5, answers: 1 },
      identities: [{ kind: "phone", value: "+971508888888" }, { kind: "email", value: "fatima@example.com" }],
    });
    expect(p.customer.other_calls.map((o: any) => [o.call_id, o.topic, o.mood, o.score.pct])).toEqual([[uuid.earlier, "Delivery delay", "negative", 62]]);
    expect(p.steps.map((s: any) => s.kind)).toEqual(["start", "queue", "talk", "survey", "end"]);

    const a = (await c.admin!.get(`${base()}/calls/${uuid.abandoned}`)).body;
    expect(a.parts).toEqual([]);
    expect(a.quality).toEqual([]);
    expect(a.summary).toBeNull();
    expect(a.steps.map((s: any) => [s.kind, s.tone])).toEqual([["start", "neutral"], ["queue", "danger"], ["end", "danger"]]);

    // The reason conversation intelligence recorded for the AI agent's part wins over the session's own.
    await q(`UPDATE insight_summaries SET fields = fields || '{"topic": "Delivery delay"}'::jsonb WHERE conversation_id IN
              (SELECT i.id FROM insight_conversations i JOIN rpt_ai_sessions a ON i.call_id = 'ai:' || a.session_id WHERE a.call_id::text = $1)`, [uuid.handoff]);
    const reason = (await c.admin!.get(`${base()}/calls/${uuid.handoff}`)).body;
    expect(reason.ai_session.intent).toBe("Delivery delay");
    expect(reason.steps[1].detail).toContain("Reason: Delivery delay");

    expect((await c.admin!.get(`${base()}/calls/${uuid.globex}`)).status).toBe(404);
    expect((await c.admin!.get(`${base()}/calls/${randomUUID()}`)).status).toBe(404);
    expect((await c.admin!.get(`${base()}/calls/not-a-call`)).status).toBe(404);
  });

  it("offers the queues, agents and AI agents to filter by", async () => {
    const r = await c.admin!.get(`${base()}/filters`);
    expect(r.status).toBe(200);
    expect(r.body.queues.map((x: any) => x.name)).toEqual(["Sales", "Support"]);
    expect(r.body.agents).toEqual([{ extension: "1002", name: "Bob Agent" }]);
    expect(r.body.ai_agents).toEqual([{ id: "noor", name: "Noor" }, { id: "rayan", name: "Rayan" }]);
  });

  it("limits a supervisor of some queues to those queues' calls and their agents'", async () => {
    expect((await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "own_queues" })).status).toBe(200);
    expect(keys(await list("sara"))).toEqual(["handoff", "person"]);
    expect((await c.sara!.get(`${base()}/calls/summary`)).body).toMatchObject({ total: 2, answered: 2 });
    expect((await c.sara!.get(`${base()}/calls/${uuid.person}`)).status).toBe(200);
    expect((await c.sara!.get(`${base()}/calls/${uuid.earlier}`)).status).toBe(404);
    expect((await c.sara!.get(`${base()}/calls/${uuid.aiOnly}`)).status).toBe(404);
    // The customer's other calls stay inside the same limit.
    expect((await c.sara!.get(`${base()}/calls/${uuid.person}`)).body.customer.other_calls).toEqual([]);
    const f = (await c.sara!.get(`${base()}/filters`)).body;
    expect(f.queues.map((x: any) => x.name)).toEqual(["Sales"]);
    expect(f.ai_agents).toEqual([]);
    expect(keys(await list("quinn"))).toHaveLength(6);
    expect((await c.admin!.put(`/tenants/${acme}/access-policy`, { supervisors_see: "company" })).status).toBe(200);
  });

  it("uses AI-only tone and topic consistently and protects confirmed summaries", async () => {
    const ai = `SELECT i.id FROM insight_conversations i JOIN rpt_ai_sessions a ON i.call_id='ai:'||a.session_id WHERE a.call_id=$1`;
    await q(`UPDATE insight_summaries SET fields='{"tone_end":"Negative","topic":"Holiday hours"}' WHERE conversation_id IN (${ai})`, [uuid.aiOnly]);
    expect(keys(await list("admin","mood=negative&topic=Holiday%20hours"))).toEqual(["aiOnly"]);
    expect((await c.admin!.get(`${base()}/calls/summary`)).body).toMatchObject({negative:2, positive:1, with_mood:4});
    const detail = async () => (await c.admin!.get(`${base()}/calls/${uuid.aiOnly}`)).body;
    expect((await detail()).call).toMatchObject({mood:"negative", topic:"Holiday hours", tone_estimated:false});
    await q(`UPDATE insight_conversations SET customer_sentiment=NULL WHERE id IN (${ai})`, [uuid.aiOnly]);
    await q(`UPDATE insight_summaries SET fields='{"tone_end":"unknown"}',method='extractive',summary='Old note' WHERE conversation_id IN (${ai})`, [uuid.aiOnly]);
    const d = await detail();
    expect(d.call.mood).toBeNull();
    expect(keys(await list("admin","mood=unrated"))).toContain("aiOnly");
    expect(d.summary.summary).toContain("When do you open?");
    expect(d.call.summary).toBe(d.summary.summary);
    expect(d.parts[0].summary.summary).toBe(d.summary.summary);
    expect(d.call).not.toHaveProperty("brief_turns");
    await q(`UPDATE insight_segments SET text='I am very frustrated' WHERE conversation_id IN (${ai}) AND speaker='customer'`, [uuid.aiOnly]);
    expect((await detail()).call).toMatchObject({mood:"negative",tone_estimated:true});
    await q(`UPDATE insight_summaries SET status='confirmed', confirmed_at=now() WHERE conversation_id IN (${ai})`, [uuid.aiOnly]);
    expect((await detail()).call.summary).toBe("Old note");
    await q(`UPDATE insight_call_insights SET method='rules',action_items='[{"owner":"agent","text":"Should I call you tomorrow?"}]'
             WHERE conversation_id IN (SELECT id FROM insight_conversations WHERE call_id=$1)`, [uuid.person]);
    const p = (await c.admin!.get(`${base()}/calls/${uuid.person}`)).body;
    expect(p.insights.action_items).toEqual([]);
    expect(p.call.follow_up).toBe(false);
  });
});
