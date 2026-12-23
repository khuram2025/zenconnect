import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Db, Tx } from "../lib/db.js";
import { conflict, notFound, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { serviceUrl } from "./services.js";
import { makeEvent } from "../events/envelope.js";
import type { Bus } from "../events/bus.js";
import { evalRunner, publishGate, type GateResult } from "./ai-evals.js";

/**
 * AI agent registry (build plan P2-01, migration 071, ADR 0026). Companies keep their AI agents in the
 * database as numbered versions of a definition (the shape of an agent in the voice agent's file).
 *
 *   GET    /tenants/:tid/ai-agents                       list (supervisor, tenant_admin)
 *   POST   /tenants/:tid/ai-agents                       {agent_id, definition, note?}: new agent, draft v1
 *   GET    /tenants/:tid/ai-agents/:aid                  agent + draft + published definitions
 *   PUT    /tenants/:tid/ai-agents/:aid/draft            {definition, note?}: save the draft
 *   GET    /tenants/:tid/ai-agents/:aid/versions         every version, newest first
 *   POST   /tenants/:tid/ai-agents/:aid/publish          {version?}: publish the draft, or roll back to a version
 *   POST   /tenants/:tid/ai-agents/:aid/archive          take the agent off calls
 *   POST   /tenants/:tid/ai-agents/:aid/test-calls       {version?, caller_verified?}: start a test call (P2-04) of the
 *                                                        draft (default), the live version or any version; the turns
 *                                                        then go to the voice agent through /svc/voice-agent
 *
 * Publishing copies the definition to the NATS key-value bucket zc_ai_agents (key <tid>.<agent_id>),
 * which the voice agent watches: the next call uses it, no restart. Archiving deletes the key. An
 * agent cannot be published without a handover queue that exists in the company's ACD, nor (P2-18,
 * ai-evals.ts) without an evaluation of the version when it has evaluation cases, nor when that
 * evaluation's task success is more than 5 points below the live version's.
 *
 * Tools may only use the mock, knowledge and integration executors. Service addresses are never part
 * of a company's definition: the voice agent fills them in from its own configuration.
 */

export const KV_BUCKET = "zc_ai_agents";
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;
const RESERVED_IDS = new Set(["live", "new"]);

const Lang = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "A language code like en or ar");
const Texts = z.record(Lang, z.string().max(1000));
const Slug = (max: number) => z.string().regex(new RegExp(`^[a-z][a-z0-9_]{1,${max - 1}}$`), "Lower-case letters, digits and _");

const Executor = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mock"),
    result: z.unknown().optional(),
    results_by_argument: z.object({ argument: z.string().max(64), values: z.record(z.string().max(100), z.unknown()) }).strict().optional(),
    delay_ms: z.number().int().min(0).max(10_000).optional(),
    error: z.string().max(200).optional(),
  }).strict(),
  z.object({ type: z.literal("knowledge"), limit: z.number().int().min(1).max(10).optional(), timeout_ms: z.number().int().min(200).max(10_000).optional() }).strict(),
  z.object({ type: z.literal("integration"), tool: Slug(64).optional(), timeout_ms: z.number().int().min(200).max(20_000).optional() }).strict(),
]);

const Tool = z.object({
  name: Slug(64),
  description: z.string().min(1).max(500),
  parameters: z.record(z.string(), z.unknown()).refine((p) => p.type === "object", "A JSON schema with type object"),
  executor: Executor.default({ type: "mock" }),
  facts: z.record(z.string().regex(/^[a-z_]+(\.[a-z_]+)*$/), z.string().max(64)).optional(),
  confirm_prompt: Texts.optional(),
  slow_ok: z.boolean().optional(),
}).strict();

const Handoff = z.object({
  queue: Slug(40).optional(),
  queue_number: z.string().regex(/^[0-9]{2,6}$/).optional(),
  skills_by_language: z.record(Lang, z.array(z.string().max(40)).max(10)).optional(),
  priority: z.number().int().min(0).max(9).optional(),
  say: Texts.optional(),
  on_caller_request: z.boolean().optional(),
  fallback: z.object({ type: z.enum(["voicemail", "extension", "queue"]), value: z.string().regex(/^[0-9a-z_]{1,40}$/) }).strict().optional(),
  // Topics that always go to a person (P2-05): ai-gateway blocks them before any model call and the
  // voice agent hands over. Same limits as the gateway's deny_topics.
  topics: z.array(z.string().trim().min(2).max(80)).max(50).optional(),
}).strict();

// End-of-call satisfaction question (P1-03): asked after a resolved call; answers kept by channels.
const Survey = z.object({
  enabled: z.boolean(),
  question: Texts.optional(),
  thanks: Texts.optional(),
}).strict();

const Outcome = z.union([z.null(), z.object({ type: z.enum(["hangup", "transfer"]), value: z.string().max(40).optional() }).strict()]);

export const Definition = z.object({
  name: z.string().trim().min(1).max(80),
  profile: Slug(40),
  instructions: z.string().max(8000).default(""),
  languages: z.array(Lang).min(1).max(8),
  default_language: Lang,
  greeting: Texts.optional(),
  disclosure: Texts.optional(),
  goodbye: Texts.optional(),
  voices: z.record(Lang, z.string().max(80)).optional(),
  tools: z.array(Tool).max(20).optional(),
  outcomes: z.record(Slug(40), Outcome).optional(),
  handoff: Handoff.optional(),
  survey: Survey.optional(),
  holding_phrases: z.record(Lang, z.array(z.string().max(200)).max(5)).optional(),
  reprompt: Texts.optional(),
  max_turns: z.number().int().min(1).max(100).optional(),
  timeout_s: z.number().int().min(30).max(3600).optional(),
  no_input_s: z.number().min(2).max(60).optional(),
  max_reprompts: z.number().int().min(0).max(5).optional(),
  max_tool_rounds: z.number().int().min(1).max(8).optional(),
  hold_after_ms: z.number().int().min(0).max(5000).optional(),
  barge_in: z.boolean().optional(),
  barge_confirm_ms: z.number().int().min(0).max(3000).optional(),
  lexicon: z.record(Lang, z.record(z.string().max(60), z.string().max(120))).optional(),
  date_order: z.enum(["dmy", "mdy", "ymd"]).optional(),
  intent: z.string().max(80).optional(),
}).strict().superRefine((d, ctx) => {
  if (!d.languages.includes(d.default_language)) ctx.addIssue({ code: "custom", path: ["default_language"], message: "Must be one of the agent's languages" });
  if (d.outcomes && "handoff" in d.outcomes) ctx.addIssue({ code: "custom", path: ["outcomes", "handoff"], message: "handoff is reserved" });
  const names = new Set<string>();
  for (const [i, t] of (d.tools ?? []).entries()) {
    if (names.has(t.name)) ctx.addIssue({ code: "custom", path: ["tools", i, "name"], message: "Two tools have this name" });
    names.add(t.name);
  }
});
export type Definition = z.infer<typeof Definition>;

const NewAgent = z.object({
  agent_id: z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/, "2-40 lower-case letters, digits, - and _, starting with a letter")
    .refine((v) => !RESERVED_IDS.has(v), "This id is reserved"),
  definition: Definition,
  note: z.string().max(200).optional(),
}).strict();
const SaveDraft = z.object({ definition: Definition, note: z.string().max(200).optional() }).strict();
const Publish = z.object({ version: z.number().int().positive().optional() }).strict();
const TestCall = z.object({ version: z.number().int().positive().optional(), caller_verified: z.boolean().optional() }).strict();

interface AgentRow {
  agent_id: string; name: string; status: "draft" | "published" | "archived";
  draft_version: number | null; published_version: number | null; paused_version: number | null; created_at: string; updated_at: string;
}

async function loadAgent(c: Tx, tid: string, aid: string): Promise<AgentRow> {
  const r = await c.query<AgentRow>(
    `SELECT agent_id, name, status, draft_version, published_version, paused_version, created_at, updated_at
       FROM ai_agents WHERE tenant_id = $1 AND agent_id = $2 FOR UPDATE`, [tid, aid]);
  if (!r.rows[0]) throw notFound("AI agent");
  return r.rows[0];
}

async function definitionOf(c: Tx, tid: string, aid: string, version: number | null) {
  if (!version) return null;
  const r = await c.query<{ version: number; definition: Definition; note: string | null; created_at: string; updated_at: string; published_at: string | null }>(
    `SELECT version, definition, note, created_at, updated_at, published_at FROM ai_agent_versions
      WHERE tenant_id = $1 AND agent_id = $2 AND version = $3`, [tid, aid, version]);
  return r.rows[0] ?? null;
}

/** The value the voice agent reads for one published agent. */
function kvValue(tid: string, aid: string, version: number, publishedAt: string, definition: Definition) {
  return JSON.stringify({ tenant_id: tid, agent_id: aid, version, published_at: publishedAt, definition });
}

/** Copies every published agent of the companies that have one into the bucket (start-up, after a NATS loss). */
export async function syncPublishedAgents(db: Db, bus: Bus, log?: { warn: (o: unknown, m: string) => void }): Promise<number> {
  const tenants = await db.platform((c) => c.query<{ t: string }>("SELECT t FROM ai_agent_registry_tenants() AS t"));
  let n = 0;
  for (const { t } of tenants.rows) {
    const rows = await db.tenant(t, (c) => c.query<{ agent_id: string; version: number; definition: Definition; published_at: string }>(
      `SELECT a.agent_id, v.version, v.definition, v.published_at
         FROM ai_agents a JOIN ai_agent_versions v
           ON v.tenant_id = a.tenant_id AND v.agent_id = a.agent_id AND v.version = a.published_version
        WHERE a.tenant_id = $1 AND a.status = 'published'`, [t]));
    for (const r of rows.rows) {
      try {
        await bus.kvPut(KV_BUCKET, `${t}.${r.agent_id}`, kvValue(t, r.agent_id, r.version, new Date(r.published_at).toISOString(), r.definition));
        n++;
      } catch (e) {
        log?.warn({ err: e, agent: r.agent_id }, "could not copy a published AI agent to NATS");
      }
    }
  }
  return n;
}

export async function aiAgentRegistryRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/ai-agents";
  // P2-18: every saved change is evaluated; a publish needs an evaluation that is not a regression.
  const evals = evalRunner(ctx, { info: (m) => api.log.info(m), warn: (o, m) => api.log.warn(o as object, m) });
  // Queued before the answer, so the page shows the run at once; playing it happens in the background.
  const evaluate = (tid: string, aid: string, version: number, by: string) =>
    evals.enqueue(tid, aid, version, "change", by).then(() => undefined, (e) => api.log.warn({ err: e }, "could not queue an AI evaluation"));
  type P = { Params: { tid: string; aid: string } };

  /** Pushes the agent's current published state to the bucket; false when NATS refused it. */
  async function sync(tid: string, aid: string, pub: { version: number; published_at: string; definition: Definition } | null): Promise<boolean> {
    try {
      if (pub) await ctx.bus.kvPut(KV_BUCKET, `${tid}.${aid}`, kvValue(tid, aid, pub.version, new Date(pub.published_at).toISOString(), pub.definition));
      else await ctx.bus.kvDelete(KV_BUCKET, `${tid}.${aid}`);
      return true;
    } catch (e) {
      api.log.warn({ err: e, tid, aid }, "AI agent registry: NATS key-value write failed (copied again at the next start)");
      return false;
    }
  }

  api.get<P>(base, async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    const r = await ctx.db.tenant(tid, (c) => c.query(
      `SELECT a.agent_id, a.name, a.status, a.draft_version, a.published_version, a.paused_version, a.updated_at,
              v.definition->'languages' AS languages, v.definition->>'profile' AS profile,
              (v.definition->'handoff'->>'queue') AS handoff_queue, jsonb_array_length(coalesce(v.definition->'tools', '[]')) AS tools
         FROM ai_agents a
         LEFT JOIN ai_agent_versions v ON v.tenant_id = a.tenant_id AND v.agent_id = a.agent_id
                                      AND v.version = coalesce(a.published_version, a.paused_version, a.draft_version)
        WHERE a.tenant_id = $1
        ORDER BY a.status = 'archived', a.name`, [tid]));
    return { items: r.rows };
  });

  api.post<P>(base, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(NewAgent, req.body);
    await ctx.db.tenant(tid, async (c) => {
      const dup = await c.query("SELECT 1 FROM ai_agents WHERE tenant_id = $1 AND agent_id = $2", [tid, b.agent_id]);
      if (dup.rowCount) throw conflict("agent_exists", `An AI agent with id ${b.agent_id} already exists`);
      await c.query(
        `INSERT INTO ai_agents (tenant_id, agent_id, name, status, draft_version, created_by) VALUES ($1, $2, $3, 'draft', 1, $4)`,
        [tid, b.agent_id, b.definition.name, principal.id]);
      await c.query(
        `INSERT INTO ai_agent_versions (tenant_id, agent_id, version, definition, note, created_by) VALUES ($1, $2, 1, $3, $4, $5)`,
        [tid, b.agent_id, JSON.stringify(b.definition), b.note ?? null, principal.id]);
      await audit(c, tid, principal.id, "ai_agent.create", b.agent_id, { version: 1 });
    });
    reply.code(201);
    return { agent_id: b.agent_id, status: "draft", draft_version: 1, published_version: null };
  });

  api.get<P>(`${base}/:aid`, async (req) => {
    const { tid, aid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      return { ...a, draft: await definitionOf(c, tid, aid, a.draft_version), published: await definitionOf(c, tid, aid, a.published_version), paused: await definitionOf(c, tid, aid, a.paused_version) };
    });
  });

  api.get<P>(`${base}/:aid/versions`, async (req) => {
    const { tid, aid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      const r = await c.query<{ version: number; note: string | null; created_at: string; updated_at: string; published_at: string | null }>(
        `SELECT version, note, created_at, updated_at, published_at FROM ai_agent_versions
          WHERE tenant_id = $1 AND agent_id = $2 ORDER BY version DESC`, [tid, aid]);
      return { items: r.rows.map((v) => ({ ...v, is_draft: v.version === a.draft_version, is_published: v.version === a.published_version })) };
    });
  });

  api.put<P>(`${base}/:aid/draft`, async (req) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(SaveDraft, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      let version = a.draft_version;
      if (version) {
        await c.query(
          `UPDATE ai_agent_versions SET definition = $4, note = coalesce($5, note), updated_at = now()
            WHERE tenant_id = $1 AND agent_id = $2 AND version = $3`,
          [tid, aid, version, JSON.stringify(b.definition), b.note ?? null]);
      } else {
        const m = await c.query<{ v: number }>("SELECT max(version) AS v FROM ai_agent_versions WHERE tenant_id = $1 AND agent_id = $2", [tid, aid]);
        version = (m.rows[0]?.v ?? 0) + 1;
        await c.query(
          `INSERT INTO ai_agent_versions (tenant_id, agent_id, version, definition, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
          [tid, aid, version, JSON.stringify(b.definition), b.note ?? null, principal.id]);
      }
      // An archived agent comes back as a draft when someone edits it.
      await c.query(
        `UPDATE ai_agents SET draft_version = $3, name = CASE WHEN status = 'published' OR paused_version IS NOT NULL THEN name ELSE $4 END,
                status = CASE WHEN status = 'archived' AND paused_version IS NULL THEN 'draft' ELSE status END, updated_at = now()
          WHERE tenant_id = $1 AND agent_id = $2`, [tid, aid, version, b.definition.name]);
      await audit(c, tid, principal.id, "ai_agent.save_draft", aid, { version });
      return { agent_id: aid, draft_version: version, published_version: a.published_version };
    }).then(async (r) => {
      await evaluate(tid, aid, r.draft_version!, principal.id);
      return r;
    });
  });

  api.post<P>(`${base}/:aid/publish`, async (req) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(Publish, req.body);
    const pub = await ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      const version = b.version ?? a.draft_version;
      if (!version) throw conflict("nothing_to_publish", "There is no draft to publish. Name a version to roll back to");
      const v = await definitionOf(c, tid, aid, version);
      if (!v) throw notFound("Version");
      const def = Definition.parse(v.definition);
      const queue = def.handoff?.queue;
      if (!queue) {
        throw new Problem(422, "handover_queue_required", "Choose a handover queue",
          "An AI agent needs a queue of people to hand callers to before it can take calls", [{ field: "handoff.queue", message: "Required to publish" }]);
      }
      const q = await c.query("SELECT 1 FROM acd_queues WHERE tenant_id = $1 AND name = $2", [tid, queue]);
      if (!q.rowCount) {
        throw new Problem(422, "unknown_queue", "Choose a handover queue", `There is no queue named ${queue}`, [{ field: "handoff.queue", message: "No such queue" }]);
      }
      const evaluation: GateResult | null = await publishGate(c, evals, tid, aid, version, a.published_version, v.published_at !== null, principal.id);
      const r = await c.query<{ published_at: string }>(
        `UPDATE ai_agent_versions SET published_at = coalesce(published_at, now())
          WHERE tenant_id = $1 AND agent_id = $2 AND version = $3 RETURNING published_at`, [tid, aid, version]);
      await c.query(
        `UPDATE ai_agents SET status = 'published', published_version = $3, paused_version = NULL, name = $4,
                draft_version = CASE WHEN draft_version = $3 THEN NULL ELSE draft_version END, updated_at = now()
          WHERE tenant_id = $1 AND agent_id = $2`, [tid, aid, version, def.name]);
      const rollback = a.published_version !== null && version < a.published_version;
      await audit(c, tid, principal.id, rollback ? "ai_agent.rollback" : "ai_agent.publish", aid, { version, previous: a.published_version, evaluation });
      return { version, published_at: r.rows[0]!.published_at, definition: def, previous: a.published_version, evaluation };
    });
    const synced = await sync(tid, aid, pub);
    const ev = makeEvent({ tenantId: tid, domain: "ai", event: "agent.published", data: { agent_id: aid, version: pub.version, previous_version: pub.previous } });
    await ctx.bus.publish(ev.subject, ev.envelope);
    return { agent_id: aid, status: "published", published_version: pub.version, synced, evaluation: pub.evaluation };
  });

  // Test call (P2-04): the voice agent runs the chosen version with simulated speech and dry-run tools.
  api.post<P>(`${base}/:aid/test-calls`, async (req, reply) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...VIEW]);
    const b = parse(TestCall, req.body ?? {});
    const picked = await ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      const version = b.version ?? a.draft_version ?? a.published_version;
      if (!version) throw conflict("nothing_to_test", "This agent has no version to test");
      const v = await definitionOf(c, tid, aid, version);
      if (!v) throw notFound("Version");
      await audit(c, tid, principal.id, "ai_agent.test_call", aid, { version });
      const label = version === a.draft_version ? `version ${version} (draft)` : version === a.published_version ? `version ${version} (live)` : `version ${version}`;
      return { version, label, definition: v.definition };
    });
    const url = serviceUrl("voice-agent");
    if (!url) throw new Problem(503, "voice_agent_unavailable", "Test calls need the voice agent", "The voice agent is not installed here");
    const token = await ctx.issuer.mint({ sub: "service:web-admin", aud: "voice-agent", tid, roles: [], act: { sub: principal.id }, ttlSeconds: 60 });
    const facts = b.caller_verified ? { identity: { verified: true, otp_verified: true } } : undefined;
    let res: Response;
    try {
      res = await fetch(`${url}/api/v1/tenants/${tid}/voice/test-calls`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ agent_id: aid, definition: picked.definition, version: picked.label, facts }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Problem(503, "voice_agent_unavailable", "Test calls need the voice agent", "The voice agent did not answer");
    }
    const body = await res.json().catch(() => ({}));
    reply.code(res.ok ? 201 : res.status).type(res.ok ? "application/json" : "application/problem+json");
    return body;
  });

  // Changes only the last published version. New drafts stay separate until explicitly published.
  api.post<P>(`${base}/:aid/availability`, async (req) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const { enabled, version } = parse(z.object({ enabled:z.boolean(), version:z.number().int().positive() }).strict(), req.body);
    await ctx.db.tenant(tid, async c => {
      const a = await loadAgent(c, tid, aid);
      if (version !== (enabled ? a.paused_version : a.published_version)) {
        throw conflict("version_changed", "The live version changed. Refresh the agent list before trying again.");
      }
      const v = await definitionOf(c, tid, aid, version);
      if (!v?.published_at) throw conflict("not_published", "Publish a reviewed version before enabling this agent.");
      const definition = Definition.parse(v.definition);
      if (enabled) {
        const q = await c.query("SELECT 1 FROM acd_queues WHERE tenant_id=$1 AND name=$2", [tid, definition.handoff?.queue]);
        if (!q.rowCount) throw new Problem(422,"unknown_queue","Handover unavailable","Configure an existing handover queue before enabling calls.");
        await publishGate(c, evals, tid, aid, version, null, true, principal.id);
      }
      await c.query(`UPDATE ai_agents SET status=$3, published_version=$4, paused_version=$5, updated_at=now()
        WHERE tenant_id=$1 AND agent_id=$2`, [tid, aid, enabled?"published":"archived", enabled?version:null, enabled?null:version]);
      await audit(c,tid,principal.id,enabled?"ai_agent.enable":"ai_agent.disable",aid,{version});
      // Keep the row locked until the voice registry accepts the update.
      // A tombstone also blocks a built-in fallback that happens to share this ID.
      const synced = enabled
        ? await sync(tid,aid,{version,definition,published_at:new Date(v.published_at).toISOString()})
        : await ctx.bus.kvPut(KV_BUCKET,tid+"."+aid,JSON.stringify({tenant_id:tid,agent_id:aid,paused:true})).then(()=>true,()=>false);
      if (!synced) throw new Problem(503,"registry_unavailable","Voice registry unavailable","Could not confirm the change. Check the voice service and retry.");
    });
    const ev = makeEvent({ tenantId:tid, domain:"ai", event:enabled?"agent.published":"agent.archived",
      data:{agent_id:aid,version:enabled?version:null,previous_version:enabled?null:version} });
    await ctx.bus.publish(ev.subject,ev.envelope);
    return {agent_id:aid, enabled, version, synced:true};
  });

  api.post<P>(`${base}/:aid/archive`, async (req) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const prev = await ctx.db.tenant(tid, async (c) => {
      const a = await loadAgent(c, tid, aid);
      await c.query(
        `UPDATE ai_agents SET status = 'archived', published_version = NULL, paused_version = NULL, updated_at = now() WHERE tenant_id = $1 AND agent_id = $2`, [tid, aid]);
      await audit(c, tid, principal.id, "ai_agent.archive", aid, { previous: a.published_version });
      return a.published_version;
    });
    const synced = await sync(tid, aid, null);
    const ev = makeEvent({ tenantId: tid, domain: "ai", event: "agent.archived", data: { agent_id: aid, previous_version: prev } });
    await ctx.bus.publish(ev.subject, ev.envelope);
    return { agent_id: aid, status: "archived", synced };
  });
}
