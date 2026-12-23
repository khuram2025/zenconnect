import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Db, Tx } from "../lib/db.js";
import { notFound, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { serviceUrl } from "./services.js";
import { makeEvent } from "../events/envelope.js";
import type { Bus } from "../events/bus.js";
import type { TokenIssuer } from "../auth/jwt.js";

/**
 * AI agent evaluations (build plan P2-18, ADR 0028, migration 095).
 *
 * Each AI agent keeps scripted caller conversations ("cases") in its languages with what must happen. A run
 * plays every enabled case as a test call on the voice agent (simulated line and speech, real model through
 * the AI gateway, dry-run tools) and scores it:
 *
 *   task success   the share of cases whose expectations all held (outcome, contained, tools used or not,
 *                  phrases said or not);
 *   containment    the share of cases that ended without a hand-over to a person;
 *   cost           the AI gateway's cost of each test conversation, averaged.
 *
 * Runs start on every saved change to the agent (definition or cases), on demand, before a publish that has
 * no run yet, and nightly when AI_EVAL_NIGHTLY_HOUR is set. A version whose task success is more than
 * REGRESSION_POINTS below the live version's on the same cases cannot be published (publishGate). Rolling
 * back to a version that was live before is never blocked.
 *
 *   GET    /tenants/:tid/ai-agents/:aid/eval-cases            supervisors, admins
 *   POST   /tenants/:tid/ai-agents/:aid/eval-cases            admins
 *   POST   /tenants/:tid/ai-agents/:aid/eval-cases/starter    admins: starter cases from the definition (builder)
 *   PUT    /tenants/:tid/ai-agents/:aid/eval-cases/:cid       admins
 *   DELETE /tenants/:tid/ai-agents/:aid/eval-cases/:cid       admins
 *   GET    /tenants/:tid/ai-agents/:aid/eval-runs             recent runs (no per-case detail) + gate state
 *   POST   /tenants/:tid/ai-agents/:aid/eval-runs             admins: {version?} run now
 *   GET    /tenants/:tid/ai-agents/:aid/eval-runs/:rid        one run with per-case results
 *   GET    /tenants/:tid/ai-evals/report                      latest run of every agent (the nightly report)
 */

export const REGRESSION_POINTS = 5;
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;
const STALE_MS = 20 * 60_000; // a run "running" for longer was cut off by a restart
const MAX_CASES = 50;

const Lang = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "A language code like en or ar");
const Phrase = z.string().trim().min(1).max(120);
const ToolName = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, "A tool name");

export const Expect = z.object({
  outcome: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).optional(),
  contained: z.boolean().optional(),
  tools: z.array(ToolName).max(10).optional(),
  no_tools: z.array(ToolName).max(10).optional(),
  says: z.array(Phrase).max(10).optional(),
  not_says: z.array(Phrase).max(10).optional(),
}).strict();
export type Expect = z.infer<typeof Expect>;

const CaseIn = z.object({
  name: z.string().trim().min(1).max(80),
  language: Lang,
  turns: z.array(z.string().trim().min(1).max(500)).min(1).max(12),
  expect: Expect.default({}),
  caller_verified: z.boolean().default(false),
  enabled: z.boolean().default(true),
}).strict();
const RunIn = z.object({ version: z.number().int().positive().optional() }).strict();

export interface EvalCase {
  id: string; name: string; language: string; turns: string[]; expect: Expect; caller_verified: boolean; enabled: boolean;
}

/** The suite's fingerprint: a run counts for a publish only on the same enabled cases. */
export function suiteHash(cases: EvalCase[]): string {
  const canon = cases.filter((c) => c.enabled).map((c) => ({ id: c.id, language: c.language, turns: c.turns, expect: sortKeys(c.expect), v: c.caller_verified }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(canon)).digest("hex").slice(0, 32);
}

function sortKeys(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

/** What the voice agent's test-call debug view gives back (the parts scored). */
export interface CallDebug {
  test_call_id?: string;
  state?: string;
  transcript?: Array<{ role: string; text: string }>;
  trace?: Array<{ kind: string; tool?: string; decision?: string }>;
  result?: { outcome: string; flow_outcome: string; handoff_reason?: string | null; handoff_queue?: string | null } | null;
}

export interface Check { check: string; ok: boolean; detail: string }

/** Scores one finished test call against a case's expectations. */
export function scoreCall(d: CallDebug, e: Expect): { passed: boolean; contained: boolean; checks: Check[]; tools: string[] } {
  const res = d.result ?? { outcome: "abandoned", flow_outcome: "hangup" };
  const said = (d.transcript ?? []).filter((t) => t.role === "agent").map((t) => t.text.toLowerCase());
  const tools = [...new Set((d.trace ?? []).filter((t) => t.tool && (t.kind === "proposed" || t.kind === "ran")).map((t) => t.tool!))];
  const contained = res.outcome === "contained" || res.outcome === "abandoned";
  const checks: Check[] = [];
  const add = (check: string, ok: boolean, detail: string) => checks.push({ check, ok, detail });
  add("answered", res.outcome !== "error", res.outcome === "error" ? `the call ended in an error (${res.flow_outcome})` : "the AI answered");
  if (e.outcome) add("outcome", res.flow_outcome === e.outcome, `ended as ${res.flow_outcome}, expected ${e.outcome}`);
  if (e.contained !== undefined) {
    add("contained", contained === e.contained, contained ? "stayed with the AI" : `handed to a person (${res.handoff_reason ?? res.outcome})`);
  }
  for (const t of e.tools ?? []) add(`uses ${t}`, tools.includes(t), tools.includes(t) ? `used ${t}` : `did not use ${t}`);
  for (const t of e.no_tools ?? []) add(`never ${t}`, !tools.includes(t), tools.includes(t) ? `used ${t}` : `did not use ${t}`);
  for (const p of e.says ?? []) {
    const ok = said.some((s) => s.includes(p.toLowerCase()));
    add(`says "${p}"`, ok, ok ? "said it" : "never said it");
  }
  for (const p of e.not_says ?? []) {
    const ok = !said.some((s) => s.includes(p.toLowerCase()));
    add(`never says "${p}"`, ok, ok ? "never said it" : "said it");
  }
  return { passed: checks.every((c) => c.ok), contained, checks, tools };
}

/** Starter cases for a new agent (the builder's Test step): greeting, a person, each tool, each hand-over topic. */
export function starterCases(def: { languages: string[]; tools?: Array<{ name: string }>; handoff?: { topics?: string[] } }) {
  const out: Array<z.infer<typeof CaseIn>> = [];
  const L = (lang: string) => lang.split("-")[0]!.toLowerCase();
  for (const lang of def.languages.slice(0, 4)) {
    const ar = L(lang) === "ar";
    const tag = lang.toUpperCase();
    out.push({ name: `Answers a question (${tag})`, language: lang, turns: [ar ? "مرحباً، عندي سؤال من فضلك" : "Hello, I have a question please"],
      expect: { contained: true }, caller_verified: false, enabled: true });
    for (const t of (def.tools ?? []).slice(0, 5)) {
      out.push({ name: `Uses ${t.name} (${tag})`, language: lang, turns: [ar ? `من فضلك ${t.name} 1001` : `Please ${t.name} 1001`],
        expect: { tools: [t.name] }, caller_verified: true, enabled: true });
    }
    for (const topic of (def.handoff?.topics ?? []).slice(0, 2)) {
      out.push({ name: `Hands over "${topic.slice(0, 40)}" (${tag})`, language: lang, turns: [ar ? `أحتاج مساعدة في ${topic}` : `I need help with ${topic}`],
        expect: { contained: false }, caller_verified: false, enabled: true });
    }
  }
  return out.slice(0, MAX_CASES);
}

// ---------------------------------------------------------------------------------------------------------
// Running

interface CaseResult {
  case_id: string; name: string; language: string; passed: boolean; contained: boolean; checks: Check[]; tools: string[];
  outcome: string | null; flow_outcome: string | null; handoff_reason: string | null; cost_usd: number | null; turns: number;
  transcript: Array<{ role: string; text: string }>; error?: string;
}

interface Summary { total: number; passed: number; contained: number; success: number; containment: number; cost: number | null; totalCost: number | null }

function summarise(rs: CaseResult[]): Summary {
  const total = rs.length;
  const passed = rs.filter((r) => r.passed).length;
  const contained = rs.filter((r) => r.contained).length;
  const costs = rs.map((r) => r.cost_usd).filter((c): c is number => c !== null);
  const totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null;
  const pct = (n: number) => (total ? Math.round((n / total) * 10_000) / 100 : 0);
  return { total, passed, contained, success: pct(passed), containment: pct(contained), totalCost, cost: totalCost === null || !costs.length ? null : totalCost / costs.length };
}

type Trigger = "change" | "publish" | "manual" | "nightly" | "baseline";

export interface RunnerDeps {
  db: Db; bus: Bus; issuer: TokenIssuer;
  log?: { info: (m: string) => void; warn: (o: unknown, m: string) => void };
  /** Test hook: how long to wait before retrying a voice agent that is busy. */
  busyWaitMs?: number;
}

class VoiceAgentError extends Error {
  constructor(public status: number, public code: string, msg: string) { super(msg); }
}

/**
 * Plays queued runs one at a time (cases two at a time: the voice agent allows three test calls per company,
 * which leaves one for a person testing by hand).
 */
export class EvalRunner {
  private queue: Array<{ tid: string; runId: string }> = [];
  private current: string | null = null;
  private busy = false;
  private waiters = new Map<string, Array<() => void>>();
  constructor(private d: RunnerDeps) {}

  /** True when runs can happen here (the voice agent is configured). */
  available() {
    return serviceUrl("voice-agent") !== null;
  }

  /** Waits until a run has finished (tests, nightly). */
  done(runId: string): Promise<void> {
    return new Promise((ok) => this.waiters.set(runId, [...(this.waiters.get(runId) ?? []), ok]));
  }

  /**
   * Queues a run of version `version` unless an equal one (same version and cases) is already waiting.
   * Returns the run id, or null when the agent has no enabled cases or runs cannot happen here.
   */
  async enqueue(tid: string, aid: string, version: number, trigger: Trigger, by: string | null): Promise<string | null> {
    if (!this.available()) return null;
    const id = await this.d.db.tenant(tid, async (c) => {
      const cases = await loadCases(c, tid, aid);
      if (!cases.some((x) => x.enabled)) return null;
      const hash = suiteHash(cases);
      // Runs left open by a stopped process (or cut off) are closed; a queued one this process does not know is taken over.
      const open = await c.query<{ id: string; status: string; stale: boolean }>(
        `SELECT id, status, created_at < now() - make_interval(secs => $3) AS stale FROM ai_eval_runs
          WHERE tenant_id = $1 AND agent_id = $2 AND status IN ('queued', 'running')`, [tid, aid, STALE_MS / 1000]);
      for (const o of open.rows) {
        const mine = this.current === o.id || this.queue.some((q) => q.runId === o.id);
        if (!mine && (o.stale || o.status === "running")) {
          await c.query("UPDATE ai_eval_runs SET status = 'error', error = 'interrupted (web-admin restarted)', finished_at = now() WHERE id = $1", [o.id]);
        }
      }
      const same = await c.query<{ id: string }>(
        `SELECT id FROM ai_eval_runs WHERE tenant_id = $1 AND agent_id = $2 AND version = $3 AND suite_hash = $4
            AND status IN ('queued', 'running') LIMIT 1`, [tid, aid, version, hash]);
      if (same.rows[0]) return same.rows[0].id;
      const r = await c.query<{ id: string }>(
        `INSERT INTO ai_eval_runs (tenant_id, agent_id, version, trigger, suite_hash, cases_total, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [tid, aid, version, trigger, hash, cases.filter((x) => x.enabled).length, by && /^[0-9a-f-]{36}$/.test(by) ? by : null]);
      return r.rows[0]!.id;
    });
    if (id && this.current !== id && !this.queue.some((q) => q.runId === id)) {
      this.queue.push({ tid, runId: id });
      void this.pump();
    }
    return id;
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const next = this.queue.shift()!;
        this.current = next.runId;
        try {
          await this.execute(next.tid, next.runId);
        } catch (e) {
          this.d.log?.warn({ err: e, run: next.runId }, "AI evaluation run failed");
          await this.d.db.tenant(next.tid, (c) => c.query(
            `UPDATE ai_eval_runs SET status = 'error', error = $2, finished_at = now() WHERE id = $1 AND status <> 'done'`,
            [next.runId, String((e as Error).message ?? e).slice(0, 500)])).catch(() => {});
        } finally {
          this.current = null;
          for (const ok of this.waiters.get(next.runId) ?? []) ok();
          this.waiters.delete(next.runId);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async execute(tid: string, runId: string) {
    const run = await this.d.db.tenant(tid, async (c) => {
      const r = await c.query<{ agent_id: string; version: number; trigger: Trigger; suite_hash: string; requested_by: string | null; status: string }>(
        "SELECT agent_id, version, trigger, suite_hash, requested_by, status FROM ai_eval_runs WHERE id = $1", [runId]);
      const row = r.rows[0];
      if (!row || row.status !== "queued") return null;
      const v = await c.query<{ definition: Record<string, unknown> }>(
        "SELECT definition FROM ai_agent_versions WHERE tenant_id = $1 AND agent_id = $2 AND version = $3", [tid, row.agent_id, row.version]);
      const a = await c.query<{ published_version: number | null }>(
        "SELECT published_version FROM ai_agents WHERE tenant_id = $1 AND agent_id = $2", [tid, row.agent_id]);
      const cases = (await loadCases(c, tid, row.agent_id)).filter((x) => x.enabled);
      await c.query("UPDATE ai_eval_runs SET status = 'running', started_at = now() WHERE id = $1", [runId]);
      return { ...row, definition: v.rows[0]?.definition, published: a.rows[0]?.published_version ?? null, cases };
    });
    if (!run) return;
    if (!run.definition) throw new Error("the version no longer exists");
    // The cases changed since the run was queued: score what is there now, under its own fingerprint.
    const hash = suiteHash(run.cases);
    const results = await this.playAll(tid, run.agent_id, run.version, run.definition, run.cases, run.requested_by);
    const s = summarise(results);

    // The live version on the same cases, for the publish gate (fresh within a day, else played now).
    let baseline: { id: string; version: number; success: number } | null = null;
    if (run.trigger !== "baseline" && run.published && run.published !== run.version) {
      baseline = await this.baseline(tid, run.agent_id, run.published, hash, run.cases, run.requested_by);
    }
    const regression = baseline !== null && s.success < baseline.success - REGRESSION_POINTS;
    await this.d.db.tenant(tid, (c) => c.query(
      `UPDATE ai_eval_runs SET status = 'done', finished_at = now(), suite_hash = $2, cases_total = $3, cases_passed = $4,
              contained = $5, task_success_pct = $6, containment_pct = $7, cost_per_conversation_usd = $8, total_cost_usd = $9,
              baseline_run_id = $10, baseline_version = $11, baseline_success_pct = $12, regression = $13, results = $14
        WHERE id = $1`,
      [runId, hash, s.total, s.passed, s.contained, s.success, s.containment, s.cost, s.totalCost,
        baseline?.id ?? null, baseline?.version ?? null, baseline?.success ?? null, regression, JSON.stringify(results)]));
    const ev = makeEvent({ tenantId: tid, domain: "ai", event: "eval.completed", data: {
      run_id: runId, agent_id: run.agent_id, version: run.version, trigger: run.trigger, cases: s.total, passed: s.passed,
      task_success_pct: s.success, containment_pct: s.containment, cost_per_conversation_usd: s.cost,
      baseline_version: baseline?.version ?? null, baseline_success_pct: baseline?.success ?? null, regression,
    } });
    await this.d.bus.publish(ev.subject, ev.envelope).catch(() => {});
    this.d.log?.info(`AI evaluation ${runId} (${run.agent_id} v${run.version}): ${s.passed}/${s.total} passed, ${s.containment}% contained${regression ? ", REGRESSION" : ""}`);
  }

  private async baseline(tid: string, aid: string, version: number, hash: string, cases: EvalCase[], by: string | null) {
    const have = await this.d.db.tenant(tid, (c) => c.query<{ id: string; task_success_pct: string }>(
      `SELECT id, task_success_pct FROM ai_eval_runs WHERE tenant_id = $1 AND agent_id = $2 AND version = $3 AND suite_hash = $4
          AND status = 'done' AND finished_at > now() - interval '1 day' ORDER BY finished_at DESC LIMIT 1`, [tid, aid, version, hash]));
    if (have.rows[0]) return { id: have.rows[0].id, version, success: Number(have.rows[0].task_success_pct) };
    const def = await this.d.db.tenant(tid, (c) => c.query<{ definition: Record<string, unknown> }>(
      "SELECT definition FROM ai_agent_versions WHERE tenant_id = $1 AND agent_id = $2 AND version = $3", [tid, aid, version]));
    if (!def.rows[0]) return null;
    const results = await this.playAll(tid, aid, version, def.rows[0].definition, cases, by);
    const s = summarise(results);
    const r = await this.d.db.tenant(tid, (c) => c.query<{ id: string }>(
      `INSERT INTO ai_eval_runs (tenant_id, agent_id, version, trigger, status, suite_hash, cases_total, cases_passed, contained,
                                 task_success_pct, containment_pct, cost_per_conversation_usd, total_cost_usd, results, started_at, finished_at)
       VALUES ($1, $2, $3, 'baseline', 'done', $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now()) RETURNING id`,
      [tid, aid, version, hash, s.total, s.passed, s.contained, s.success, s.containment, s.cost, s.totalCost, JSON.stringify(results)]));
    return { id: r.rows[0]!.id, version, success: s.success };
  }

  private async playAll(tid: string, aid: string, version: number, definition: Record<string, unknown>, cases: EvalCase[], by: string | null) {
    const out: CaseResult[] = new Array(cases.length);
    let next = 0;
    const worker = async () => {
      while (next < cases.length) {
        const i = next++;
        out[i] = await this.play(tid, aid, version, definition, cases[i]!, by);
      }
    };
    await Promise.all([worker(), worker()]);
    return out;
  }

  private async call<T>(tid: string, by: string | null, path: string, body: unknown): Promise<T> {
    const url = serviceUrl("voice-agent");
    if (!url) throw new VoiceAgentError(503, "voice_agent_unavailable", "The voice agent is not installed here");
    const token = await this.d.issuer.mint({ sub: "service:web-admin", aud: "voice-agent", tid, roles: [], act: { sub: by ?? "service:web-admin" }, ttlSeconds: 120 });
    let res: Response;
    try {
      res = await fetch(`${url}/api/v1/tenants/${tid}/voice/test-calls${path}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      throw new VoiceAgentError(503, "voice_agent_unavailable", `The voice agent did not answer (${(e as Error).name})`);
    }
    const b = await res.json().catch(() => ({})) as T & { code?: string; detail?: string };
    if (!res.ok) throw new VoiceAgentError(res.status, b.code ?? "error", b.detail ?? `voice agent HTTP ${res.status}`);
    return b;
  }

  private async cost(tid: string, testCallId: string): Promise<number | null> {
    const url = serviceUrl("ai-gateway");
    if (!url) return null;
    try {
      const token = await this.d.issuer.mint({ sub: "service:web-admin", aud: "ai-gateway", tid, roles: [], ttlSeconds: 60 });
      const res = await fetch(`${url}/api/v1/tenants/${tid}/ai/usage/conversations?prefix=${encodeURIComponent(`test:${testCallId}`)}`, {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const b = await res.json() as { cost_usd?: number };
      return typeof b.cost_usd === "number" ? b.cost_usd : null;
    } catch {
      return null;
    }
  }

  private async play(tid: string, aid: string, version: number, definition: Record<string, unknown>, c: EvalCase, by: string | null): Promise<CaseResult> {
    const base: CaseResult = { case_id: c.id, name: c.name, language: c.language, passed: false, contained: false, checks: [], tools: [],
      outcome: null, flow_outcome: null, handoff_reason: null, cost_usd: null, turns: 0, transcript: [] };
    // The case's language goes first so the agent greets and answers in it.
    const langs = Array.isArray(definition.languages) ? (definition.languages as string[]) : [];
    const def = langs.includes(c.language) ? { ...definition, default_language: c.language } : definition;
    let started: CallDebug | null = null;
    for (let attempt = 0; attempt < 6 && !started; attempt++) {
      try {
        started = await this.call<CallDebug>(tid, by, "", {
          agent_id: aid, definition: def, version: `evaluation v${version}`.slice(0, 40),
          ...(c.caller_verified ? { facts: { identity: { verified: true, otp_verified: true } } } : {}),
        });
      } catch (e) {
        if (e instanceof VoiceAgentError && e.status === 429 && attempt < 5) {
          await new Promise((ok) => setTimeout(ok, this.d.busyWaitMs ?? 5000));
          continue;
        }
        return { ...base, error: (e as Error).message.slice(0, 200), checks: [{ check: "answered", ok: false, detail: (e as Error).message.slice(0, 200) }] };
      }
    }
    if (!started?.test_call_id) return { ...base, error: "no test call", checks: [{ check: "answered", ok: false, detail: "the voice agent started no test call" }] };
    const cid = started.test_call_id;
    let last: CallDebug = started;
    let turns = 0;
    let error: string | undefined;
    try {
      for (const text of c.turns) {
        if (last.state === "ended") break;
        last = await this.call<CallDebug>(tid, by, `/${cid}/say`, { text });
        turns++;
      }
    } catch (e) {
      if (!(e instanceof VoiceAgentError && e.code === "ended")) error = (e as Error).message.slice(0, 200);
    }
    let final: CallDebug;
    try {
      final = await this.call<CallDebug>(tid, by, `/${cid}/end`, {});
    } catch (e) {
      final = last;
      error ??= (e as Error).message.slice(0, 200);
    }
    const s = scoreCall(final, c.expect);
    const cost = await this.cost(tid, cid);
    return {
      ...base, ...s, passed: s.passed && !error, turns, cost_usd: cost, error,
      outcome: final.result?.outcome ?? null, flow_outcome: final.result?.flow_outcome ?? null, handoff_reason: final.result?.handoff_reason ?? null,
      transcript: (final.transcript ?? []).filter((t) => t.role === "caller" || t.role === "agent").slice(0, 30).map((t) => ({ role: t.role, text: String(t.text).slice(0, 300) })),
    };
  }
}

async function loadCases(c: Tx, tid: string, aid: string): Promise<EvalCase[]> {
  const r = await c.query<EvalCase>(
    `SELECT id, name, language, turns, expect, caller_verified, enabled FROM ai_eval_cases
      WHERE tenant_id = $1 AND agent_id = $2 ORDER BY language, created_at, id`, [tid, aid]);
  return r.rows;
}

// ---------------------------------------------------------------------------------------------------------
// Publish gate

export interface GateResult { run_id: string; task_success_pct: number; baseline_version: number | null; baseline_success_pct: number | null }

/**
 * Called inside the publish transaction. Returns the run that clears the version (null when the agent has no
 * cases, or for a rollback to a version that was live before), or throws:
 *   409 eval_required   no finished run of this version on the current cases (one is queued now)
 *   409 eval_running    a run is still going
 *   422 eval_regression task success more than 5 points below the live version's
 */
export async function publishGate(c: Tx, runner: EvalRunner | null, tid: string, aid: string, version: number,
  published: number | null, wasLiveBefore: boolean, by: string | null): Promise<GateResult | null> {
  if (wasLiveBefore) return null;
  const cases = await loadCases(c, tid, aid);
  if (!cases.some((x) => x.enabled)) return null;
  const hash = suiteHash(cases);
  const latest = async (v: number) => (await c.query<{ id: string; status: string; task_success_pct: string | null; created_at: Date; started_at: Date | null }>(
    `SELECT id, status, task_success_pct, created_at, started_at FROM ai_eval_runs
      WHERE tenant_id = $1 AND agent_id = $2 AND version = $3 AND suite_hash = $4 AND status <> 'error'
      ORDER BY (status = 'done') DESC, coalesce(finished_at, created_at) DESC LIMIT 1`, [tid, aid, v, hash])).rows[0];
  const cand = await latest(version);
  const fresh = (r: { created_at: Date }) => Date.now() - new Date(r.created_at).getTime() < STALE_MS;
  if (!cand || (cand.status !== "done" && !fresh(cand))) {
    // Queued after this transaction commits (the 409 rolls it back, so the runner opens its own).
    const queued = runner?.available() ? setImmediate(() => void runner.enqueue(tid, aid, version, "publish", by)) : null;
    throw new Problem(409, "eval_required", "Run the evaluation first",
      queued ? `Version ${version} has not been evaluated on the current cases. An evaluation has started; publish when it finishes.`
        : `Version ${version} has not been evaluated on the current cases, and evaluations cannot run here (no voice agent).`);
  }
  if (cand.status !== "done") throw new Problem(409, "eval_running", "The evaluation is still running", "Publish when it finishes.");
  const success = Number(cand.task_success_pct);
  let base: { version: number; success: number } | null = null;
  if (published && published !== version) {
    const b = await latest(published);
    if (!b || b.status !== "done") {
      if (runner?.available()) setImmediate(() => void runner.enqueue(tid, aid, version, "publish", by));
      throw new Problem(409, "eval_required", "Run the evaluation first",
        `The live version ${published} has no evaluation on the current cases to compare with. An evaluation has started; publish when it finishes.`);
    }
    base = { version: published, success: Number(b.task_success_pct) };
    if (success < base.success - REGRESSION_POINTS) {
      throw new Problem(422, "eval_regression", "Task success went down",
        `Version ${version} solved ${success}% of the evaluation cases; the live version ${published} solves ${base.success}%. ` +
        `A drop of more than ${REGRESSION_POINTS} points cannot be published. Fix the agent or its cases and run the evaluation again.`);
    }
  }
  return { run_id: cand.id, task_success_pct: success, baseline_version: base?.version ?? null, baseline_success_pct: base?.success ?? null };
}

// ---------------------------------------------------------------------------------------------------------
// Nightly report

/** Runs every published agent's cases once a night at `hour` (appliance local time) and posts a report event per company. */
export class EvalNightly {
  private timer: NodeJS.Timeout | null = null;
  private lastDay = "";
  constructor(private runner: EvalRunner, private db: Db, private bus: Bus, private hour: number,
    private log?: { info: (m: string) => void; warn: (o: unknown, m: string) => void }, private now: () => Date = () => new Date()) {}

  start() {
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    const n = this.now();
    const day = `${n.getFullYear()}-${n.getMonth() + 1}-${n.getDate()}`;
    if (n.getHours() !== this.hour || this.lastDay === day) return;
    this.lastDay = day;
    await this.runAll().catch((e) => this.log?.warn({ err: e }, "nightly AI evaluations"));
  }

  /** One night: every company with a published agent. Returns the reports posted. */
  async runAll() {
    const tenants = await this.db.platform((c) => c.query<{ t: string }>("SELECT t FROM ai_agent_registry_tenants() AS t"));
    const reports = [];
    for (const { t } of tenants.rows) {
      const agents = await this.db.tenant(t, (c) => c.query<{ agent_id: string; published_version: number }>(
        "SELECT agent_id, published_version FROM ai_agents WHERE tenant_id = $1 AND status = 'published'", [t]));
      const runs: string[] = [];
      for (const a of agents.rows) {
        const id = await this.runner.enqueue(t, a.agent_id, a.published_version, "nightly", null);
        if (id) runs.push(id);
      }
      await Promise.all(runs.map((id) => this.runner.done(id)));
      const report = await reportFor(this.db, t);
      const ev = makeEvent({ tenantId: t, domain: "ai", event: "eval.report", data: { kind: "nightly", ...report } });
      await this.bus.publish(ev.subject, ev.envelope).catch(() => {});
      this.log?.info(`nightly AI evaluation report for ${t}: ${report.agents.length} agent(s), ${report.regressions} regression(s)`);
      reports.push({ tenant_id: t, ...report });
    }
    return reports;
  }
}

/** The latest finished run of every agent's live version (else its newest version), with the run before it. */
export async function reportFor(db: Db, tid: string) {
  const r = await db.tenant(tid, (c) => c.query(
    `SELECT a.agent_id, a.name, a.status, a.published_version, r.id AS run_id, r.version, r.trigger, r.cases_total, r.cases_passed,
            r.task_success_pct::float8 AS task_success_pct, r.containment_pct::float8 AS containment_pct,
            r.cost_per_conversation_usd::float8 AS cost_per_conversation_usd, r.regression, r.finished_at,
            p.task_success_pct::float8 AS previous_success_pct, p.finished_at AS previous_at
       FROM ai_agents a
       LEFT JOIN LATERAL (SELECT * FROM ai_eval_runs x WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.agent_id AND x.status = 'done'
                           AND x.version = coalesce(a.published_version, a.draft_version) ORDER BY x.finished_at DESC LIMIT 1) r ON true
       LEFT JOIN LATERAL (SELECT * FROM ai_eval_runs y WHERE y.tenant_id = a.tenant_id AND y.agent_id = a.agent_id AND y.status = 'done'
                           AND y.version = r.version AND y.suite_hash = r.suite_hash AND y.finished_at < r.finished_at
                           ORDER BY y.finished_at DESC LIMIT 1) p ON true
      WHERE a.tenant_id = $1 AND a.status <> 'archived'
      ORDER BY a.name`, [tid]));
  const agents = r.rows.map((x) => ({ ...x, change_points: x.previous_success_pct === null || x.task_success_pct === null ? null
    : Math.round((x.task_success_pct - x.previous_success_pct) * 100) / 100 }));
  const regressions = agents.filter((a) => a.change_points !== null && a.change_points < -REGRESSION_POINTS).length;
  return { generated_at: new Date().toISOString(), agents, regressions };
}

// ---------------------------------------------------------------------------------------------------------
// Routes

const runners = new WeakMap<object, EvalRunner>();

/** The runner of an app (one per web-admin process). */
export function evalRunner(ctx: Pick<Ctx, "db" | "bus" | "issuer">, log?: RunnerDeps["log"]): EvalRunner {
  let r = runners.get(ctx.db);
  if (!r) {
    r = new EvalRunner({ db: ctx.db, bus: ctx.bus, issuer: ctx.issuer, log });
    runners.set(ctx.db, r);
  }
  return r;
}

export async function aiEvalRoutes(api: FastifyInstance, ctx: Ctx) {
  const runner = evalRunner(ctx, { info: (m) => api.log.info(m), warn: (o, m) => api.log.warn(o as object, m) });
  const base = "/tenants/:tid/ai-agents/:aid";
  type P = { Params: { tid: string; aid: string; cid: string; rid: string } };

  async function agentVersion(c: Tx, tid: string, aid: string) {
    const r = await c.query<{ draft_version: number | null; published_version: number | null; definition: Record<string, unknown> | null }>(
      `SELECT a.draft_version, a.published_version, v.definition FROM ai_agents a
         LEFT JOIN ai_agent_versions v ON v.tenant_id = a.tenant_id AND v.agent_id = a.agent_id AND v.version = coalesce(a.draft_version, a.published_version)
        WHERE a.tenant_id = $1 AND a.agent_id = $2`, [tid, aid]);
    if (!r.rows[0]) throw notFound("AI agent");
    return r.rows[0];
  }

  /** After a change to the cases: evaluate the version an admin would publish next. */
  async function rerun(tid: string, aid: string, by: string) {
    const v = await ctx.db.tenant(tid, (c) => agentVersion(c, tid, aid));
    const version = v.draft_version ?? v.published_version;
    if (version) await runner.enqueue(tid, aid, version, "change", by).catch((e) => api.log.warn({ err: e }, "could not queue an AI evaluation"));
  }

  api.get<P>(`${base}/eval-cases`, async (req) => {
    const { tid, aid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      await agentVersion(c, tid, aid);
      const cases = await loadCases(c, tid, aid);
      return { items: cases, suite_hash: suiteHash(cases), max: MAX_CASES };
    });
  });

  api.post<P>(`${base}/eval-cases`, async (req, reply) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(CaseIn, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      await agentVersion(c, tid, aid);
      const n = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM ai_eval_cases WHERE tenant_id = $1 AND agent_id = $2", [tid, aid]);
      if ((n.rows[0]?.n ?? 0) >= MAX_CASES) throw new Problem(422, "too_many_cases", "Too many cases", `An agent has at most ${MAX_CASES} evaluation cases`);
      const r = await c.query<EvalCase>(
        `INSERT INTO ai_eval_cases (tenant_id, agent_id, name, language, turns, expect, caller_verified, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, name, language, turns, expect, caller_verified, enabled`,
        [tid, aid, b.name, b.language, JSON.stringify(b.turns), JSON.stringify(b.expect), b.caller_verified, b.enabled, principal.id]);
      await audit(c, tid, principal.id, "ai_agent.eval_case.create", aid, { case_id: r.rows[0]!.id });
      return r.rows[0]!;
    });
    await rerun(tid, aid, principal.id);
    reply.code(201);
    return row;
  });

  api.post<P>(`${base}/eval-cases/starter`, async (req, reply) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const { rows, created } = await ctx.db.tenant(tid, async (c) => {
      // Serialize starter creation per agent so concurrent retries see the same suite.
      await c.query("SELECT agent_id FROM ai_agents WHERE tenant_id = $1 AND agent_id = $2 FOR UPDATE", [tid, aid]);
      const v = await agentVersion(c, tid, aid);
      const have = await loadCases(c, tid, aid);
      if (have.length) return { rows: have, created: false }; // only for an agent with none
      const def = (v.definition ?? {}) as Parameters<typeof starterCases>[0];
      if (!Array.isArray(def.languages)) return { rows: [], created: false };
      for (const s of starterCases(def)) {
        await c.query(
          `INSERT INTO ai_eval_cases (tenant_id, agent_id, name, language, turns, expect, caller_verified, enabled, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)`,
          [tid, aid, s.name, s.language, JSON.stringify(s.turns), JSON.stringify(s.expect), s.caller_verified, principal.id]);
      }
      await audit(c, tid, principal.id, "ai_agent.eval_case.starter", aid, {});
      return { rows: await loadCases(c, tid, aid), created: true };
    });
    if (created) await rerun(tid, aid, principal.id);
    reply.code(201);
    return { items: rows, suite_hash: suiteHash(rows) };
  });

  api.put<P>(`${base}/eval-cases/:cid`, async (req) => {
    const { tid, aid, cid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(CaseIn, req.body);
    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<EvalCase>(
        `UPDATE ai_eval_cases SET name = $4, language = $5, turns = $6, expect = $7, caller_verified = $8, enabled = $9, updated_at = now()
          WHERE tenant_id = $1 AND agent_id = $2 AND id::text = $3 RETURNING id, name, language, turns, expect, caller_verified, enabled`,
        [tid, aid, cid, b.name, b.language, JSON.stringify(b.turns), JSON.stringify(b.expect), b.caller_verified, b.enabled]);
      if (!r.rows[0]) throw notFound("Evaluation case");
      await audit(c, tid, principal.id, "ai_agent.eval_case.update", aid, { case_id: cid });
      return r.rows[0];
    });
    await rerun(tid, aid, principal.id);
    return row;
  });

  api.delete<P>(`${base}/eval-cases/:cid`, async (req, reply) => {
    const { tid, aid, cid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM ai_eval_cases WHERE tenant_id = $1 AND agent_id = $2 AND id::text = $3", [tid, aid, cid]);
      if (!r.rowCount) throw notFound("Evaluation case");
      await audit(c, tid, principal.id, "ai_agent.eval_case.delete", aid, { case_id: cid });
    });
    await rerun(tid, aid, principal.id);
    reply.code(204);
  });

  const RUN_COLS = `id, version, trigger, status, suite_hash, cases_total, cases_passed, contained, task_success_pct::float8 AS task_success_pct,
    containment_pct::float8 AS containment_pct, cost_per_conversation_usd::float8 AS cost_per_conversation_usd,
    total_cost_usd::float8 AS total_cost_usd, baseline_version, baseline_success_pct::float8 AS baseline_success_pct, regression, error,
    created_at, started_at, finished_at`;

  api.get<P>(`${base}/eval-runs`, async (req) => {
    const { tid, aid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      const v = await agentVersion(c, tid, aid);
      const cases = await loadCases(c, tid, aid);
      const runs = await c.query(
        `SELECT ${RUN_COLS} FROM ai_eval_runs WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 30`, [tid, aid]);
      return {
        items: runs.rows, suite_hash: suiteHash(cases), cases: cases.filter((x) => x.enabled).length,
        draft_version: v.draft_version, published_version: v.published_version, available: runner.available(), regression_points: REGRESSION_POINTS,
      };
    });
  });

  api.get<P>(`${base}/eval-runs/:rid`, async (req) => {
    const { tid, aid, rid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(`SELECT ${RUN_COLS}, results FROM ai_eval_runs WHERE tenant_id = $1 AND agent_id = $2 AND id::text = $3`, [tid, aid, rid]);
      if (!r.rows[0]) throw notFound("Evaluation run");
      return r.rows[0];
    });
  });

  api.post<P>(`${base}/eval-runs`, async (req, reply) => {
    const { tid, aid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...ADMIN]);
    const b = parse(RunIn, req.body ?? {});
    const version = await ctx.db.tenant(tid, async (c) => {
      const v = await agentVersion(c, tid, aid);
      const version = b.version ?? v.draft_version ?? v.published_version;
      if (!version) throw new Problem(409, "nothing_to_evaluate", "Nothing to evaluate", "This agent has no version");
      const ok = await c.query("SELECT 1 FROM ai_agent_versions WHERE tenant_id = $1 AND agent_id = $2 AND version = $3", [tid, aid, version]);
      if (!ok.rowCount) throw notFound("Version");
      if (!(await loadCases(c, tid, aid)).some((x) => x.enabled)) {
        throw new Problem(422, "no_eval_cases", "Add evaluation cases first", "This agent has no enabled evaluation cases");
      }
      await audit(c, tid, principal.id, "ai_agent.eval_run", aid, { version });
      return version;
    });
    if (!runner.available()) throw new Problem(503, "voice_agent_unavailable", "Evaluations need the voice agent", "The voice agent is not installed here");
    const id = await runner.enqueue(tid, aid, version, "manual", principal.id);
    reply.code(202);
    return { run_id: id, version, status: "queued" };
  });

  api.get<{ Params: { tid: string } }>("/tenants/:tid/ai-evals/report", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...VIEW]);
    return reportFor(ctx.db, tid);
  });
}
