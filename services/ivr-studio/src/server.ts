// HTTP API (ADR 0003 section 4): /api/v1/tenants/{tenant_id}/ivr/..., JSON
// snake_case, RFC 9457 problem+json errors. Also serves the visual builder
// at /studio/ and the flow JSON Schema.

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { authorize, AuthError, ROLE, verifyJwt, type JwksSource, type Principal } from "./auth/jwt.js";
import { MAX_PROMPT_BYTES, parseWav, WavError } from "./audio/wav.js";
import type { EventPublisher } from "./events/index.js";
import { diffFlows } from "./flow/diff.js";
import { inlineSchedules } from "./flow/refs.js";
import { nextChange, overrideOn, scheduleDetail } from "./flow/schedule.js";
import type { Flow, Holiday, Schedule, ScheduleOverride, ScheduleWindow, SimScenario } from "./flow/types.js";
import { holidayPackList, suggestHolidays } from "./holidays/index.js";
import { assistantTurn, normalizeSpec, SpecError, type AssistantModel, type ChatMessage } from "./receptionist/assistant.js";
import type { AssistantContext } from "./receptionist/parse.js";
import { compileReceptionist, type ReceptionistSpec } from "./receptionist/spec.js";
import { generateFlow, GatewayError, MAX_PROMPT_CHARS, type FlowGenerator, type GenerateContext } from "./generator/index.js";
import { runTests, simulate } from "./simulator/index.js";
import { ConflictError, decodeCursor, encodeCursor, type FlowStore, type IvrNumberRecord, type ScheduleInput, type ScheduleRecord, type SurveyInput, type SurveyRecord } from "./store/types.js";
import { summarize, type ValidationResult } from "./validator/issues.js";
import { validateFlow, type ValidationContext } from "./validator/index.js";
import { checkSchedule } from "./validator/structure.js";

export interface AppDeps {
  store: FlowStore;
  events: EventPublisher;
  generator: FlowGenerator;
  fallbackGenerator?: FlowGenerator;
  /** Model for the receptionist chat; without one the rule-based assistant answers. */
  assistantModel?: AssistantModel;
  jwks?: JwksSource;
  /** Accept requests without a token as tenant_admin of the path tenant. Never in production. */
  devInsecureAuth?: boolean;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1024 * 1024;
const here = fileURLToPath(new URL(".", import.meta.url));
// Works from src/ (tsx) and dist/src/ (compiled).
const ROOT = resolve(here, here.includes(sep + "dist" + sep) ? "../.." : "..");
const WEB_DIR = join(ROOT, "web");
const SCHEMA_FILE = join(ROOT, "schema", "flow.v1.schema.json");

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  tenant: string;
  params: string[];
  principal: Principal;
  correlationId: string;
  body: (max?: number) => Promise<Record<string, unknown>>;
}

/** A handler that wrote the response itself (binary bodies). */
const RAW = Symbol("raw");

type Handler = (c: Ctx) => Promise<unknown>;
interface Route {
  method: string;
  re: RegExp;
  roles: readonly string[];
  handler: Handler;
}

export function createApp(deps: AppDeps): Server {
  const log = deps.log ?? ((m, f) => console.log(JSON.stringify({ level: "info", msg: m, ...f })));
  const routes: Route[] = [];
  const on = (method: string, path: string, roles: readonly string[], handler: Handler) =>
    routes.push({ method, re: new RegExp(`^/api/v1/tenants/([^/]+)/ivr${path.replace(/:\w+/g, "([^/]+)")}$`), roles, handler });

  // ---------- stateless tools ----------
  on("POST", "/validate", ROLE.author, async (c) => {
    const b = await c.body();
    return (await checked(c, b.flow, ctxOf(b.context))).validation;
  });

  on("POST", "/simulate", ROLE.author, async (c) => {
    const b = await c.body();
    const { flow, validation: v } = await checked(c, b.flow);
    if (!v.ok) throw new HttpError(422, "flow_invalid", "Fix the validation errors before simulating.", { validation: v });
    const scenario = b.scenario as SimScenario | undefined;
    if (!scenario || typeof scenario !== "object" || !Array.isArray(scenario.events))
      throw new HttpError(400, "bad_request", "scenario.events must be a list.");
    return simulate(flow as Flow, scenario);
  });

  on("POST", "/test", ROLE.author, async (c) => {
    const b = await c.body();
    const { flow, validation: v } = await checked(c, b.flow);
    if (!v.ok) throw new HttpError(422, "flow_invalid", "Fix the validation errors before running tests.", { validation: v });
    return runTests(flow as Flow);
  });

  on("POST", "/diff", ROLE.author, async (c) => {
    const b = await c.body();
    for (const k of ["from", "to"]) if (!Array.isArray((b[k] as Flow | undefined)?.nodes)) throw new HttpError(400, "bad_request", `${k} must be a flow.`);
    return diffFlows(b.from as Flow, b.to as Flow);
  });

  on("POST", "/generate", ROLE.author, async (c) => {
    const b = await c.body();
    if (typeof b.prompt !== "string" || !b.prompt.trim()) throw new HttpError(400, "bad_request", "prompt is required.");
    if (b.prompt.length > MAX_PROMPT_CHARS) throw new HttpError(400, "prompt_too_long", `prompt is limited to ${MAX_PROMPT_CHARS} characters.`);
    const languages = Array.isArray(b.languages) ? b.languages.filter((x): x is string => typeof x === "string").slice(0, 6) : undefined;
    try {
      return await generateFlow(
        deps.generator,
        { prompt: b.prompt, languages, tenant_id: c.tenant, correlation_id: c.correlationId, context: genCtxOf(b.context) },
        { fallback: deps.fallbackGenerator },
      );
    } catch (e) {
      if (e instanceof GatewayError) throw new HttpError(502, "generator_unavailable", e.message);
      throw e;
    }
  });

  // ---------- stored flows ----------
  on("GET", "/flows", ROLE.read, async (c) => {
    const limit = Math.min(Math.max(Number(c.url.searchParams.get("limit") ?? 50) || 50, 1), 200);
    try {
      return await deps.store.listFlows(c.tenant, { limit, cursor: c.url.searchParams.get("cursor") ?? undefined, q: c.url.searchParams.get("q") ?? undefined });
    } catch (e) {
      if (e instanceof RangeError) throw new HttpError(400, "bad_cursor", "cursor is not valid.");
      throw e;
    }
  });

  on("POST", "/flows", ROLE.author, async (c) => {
    const b = await c.body();
    const name = typeof b.name === "string" ? b.name.trim() : typeof (b.definition as Flow | undefined)?.name === "string" ? (b.definition as Flow).name.trim() : "";
    if (!name || name.length > 120) throw new HttpError(400, "bad_request", "name is required (1-120 characters).", { errors: [{ field: "name", message: "required" }] });
    const description = typeof b.description === "string" ? b.description.slice(0, 2000) : null;
    const flow = await deps.store.createFlow(c.tenant, { name, description }, c.principal.sub);
    let version = null;
    if (b.definition !== undefined) version = await saveVersion(c, flow.id, b.definition, null);
    c.res.statusCode = 201;
    await emit(c, "flow.created", { flow_id: flow.id, name }, `flow/${flow.id}`);
    return { ...(await deps.store.getFlow(c.tenant, flow.id)), version };
  });

  on("GET", "/flows/:id", ROLE.read, async (c) => mustFlow(c));

  on("PATCH", "/flows/:id", ROLE.author, async (c) => {
    const b = await c.body();
    const patch: { name?: string; description?: string | null } = {};
    if (b.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 120) throw new HttpError(400, "bad_request", "name must be 1-120 characters.");
      patch.name = b.name.trim();
    }
    if (b.description !== undefined) patch.description = typeof b.description === "string" ? b.description.slice(0, 2000) : null;
    const f = await deps.store.updateFlow(c.tenant, c.params[0]!, patch);
    if (!f) throw notFound();
    return f;
  });

  on("DELETE", "/flows/:id", ROLE.publish, async (c) => {
    const f = await mustFlow(c);
    const numbers = await deps.store.flowNumbers(c.tenant, f.id);
    if (numbers.length)
      throw new HttpError(409, "flow_has_numbers", `IVR number${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")} still run${numbers.length > 1 ? "" : "s"} this flow. Move or delete ${numbers.length > 1 ? "them" : "it"} first.`, { numbers });
    await deps.store.deleteFlow(c.tenant, f.id);
    await emit(c, "flow.deleted", { flow_id: f.id, name: f.name }, `flow/${f.id}`);
    c.res.statusCode = 204;
    return undefined;
  });

  on("GET", "/flows/:id/versions", ROLE.read, async (c) => {
    await mustFlow(c);
    return { items: await deps.store.listVersions(c.tenant, c.params[0]!), next_cursor: null };
  });

  on("POST", "/flows/:id/versions", ROLE.author, async (c) => {
    const b = await c.body();
    const f = await mustFlow(c);
    const prev = f.latest_version ? await deps.store.getVersion(c.tenant, f.id, f.latest_version) : null;
    const v = await saveVersion(c, f.id, b.definition, (prev?.definition as Flow | undefined) ?? null);
    c.res.statusCode = 201;
    return v;
  });

  on("GET", "/flows/:id/versions/:v", ROLE.read, async (c) => {
    await mustFlow(c);
    const v = await deps.store.getVersion(c.tenant, c.params[0]!, versionParam(c.params[1]!));
    if (!v) throw notFound("version");
    return v;
  });

  on("GET", "/flows/:id/versions/:v/diff", ROLE.read, async (c) => {
    await mustFlow(c);
    const v = versionParam(c.params[1]!);
    const against = versionParam(c.url.searchParams.get("against") ?? String(v - 1));
    const [a, b] = await Promise.all([deps.store.getVersion(c.tenant, c.params[0]!, against), deps.store.getVersion(c.tenant, c.params[0]!, v)]);
    if (!a || !b) throw notFound("version");
    return { from: against, to: v, ...diffFlows(a.definition as Flow, b.definition as Flow) };
  });

  // Publish (and roll back, by publishing an older version). The gate: no validator errors, all stored tests pass.
  on("POST", "/flows/:id/publish", ROLE.publish, async (c) => {
    const b = await c.body();
    const f = await mustFlow(c);
    const version = versionParam(String(b.version ?? f.latest_version));
    const v = await deps.store.getVersion(c.tenant, f.id, version);
    if (!v) throw notFound("version");
    const { flow: resolved, validation } = await checked(c, v.definition, ctxOf(b.context));
    if (!validation.ok) throw new HttpError(422, "flow_invalid", `Version ${version} has ${validation.errors} validation error(s).`, { validation });
    const tests = runTests(resolved as Flow);
    if (tests.failed) throw new HttpError(422, "flow_tests_failed", `${tests.failed} of ${tests.results.length} flow tests fail.`, { test_run: tests });
    const previous = f.published_version;
    const out = await deps.store.publish(c.tenant, f.id, version, c.principal.sub);
    if (!out) throw notFound();
    await emit(c, "flow.published", { flow_id: f.id, name: f.name, version, previous_version: previous, rollback: previous !== null && version < previous, published_by: c.principal.sub }, `flow/${f.id}`);
    log("flow published", { tenant: c.tenant, flow_id: f.id, version, previous_version: previous, correlation_id: c.correlationId });
    return { ...out, test_run: { passed: tests.passed, failed: tests.failed, coverage: tests.coverage.percent } };
  });

  // ---------- digital receptionist by chat ----------
  // Stateless: the console sends the conversation and the current spec (or a
  // flow to edit); the reply carries the new spec and the compiled, validated,
  // tested flow. Nothing is saved here: the console saves and publishes
  // through the flow endpoints, after the admin confirms.
  on("POST", "/assistant", ROLE.author, async (c) => {
    const b = await c.body();
    const messages: ChatMessage[] = (Array.isArray(b.messages) ? b.messages : [])
      .slice(-40)
      .map((m) => m as Record<string, unknown>)
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
      .map((m) => ({ role: m.role as "user" | "assistant", text: (m.text as string).slice(0, 4000) }));
    let spec: ReceptionistSpec | undefined;
    let flowId: string | undefined;
    try {
      if (b.spec) spec = normalizeSpec(b.spec);
      else if (typeof b.flow_id === "string") {
        const f = await deps.store.getFlow(c.tenant, b.flow_id);
        if (!f) throw notFound();
        flowId = f.id;
        const v = f.latest_version ? await deps.store.getVersion(c.tenant, f.id, f.latest_version) : null;
        const meta = (v?.definition as Flow | undefined)?.meta?.receptionist;
        if (!meta)
          throw new HttpError(409, "not_receptionist", `"${f.name}" was built on the canvas, so it can't be edited by chat. Edit it in the IVR builder, or start a new receptionist here.`);
        spec = normalizeSpec(meta);
        spec.name = f.name;
      }
    } catch (e) {
      if (e instanceof SpecError) throw new HttpError(400, "bad_request", e.message);
      throw e;
    }
    if (typeof b.flow_id === "string") flowId = b.flow_id;
    const ctxIn = (b.context && typeof b.context === "object" ? b.context : {}) as Record<string, unknown>;
    const schedules = await deps.store.listSchedules(c.tenant);
    const actx: AssistantContext = {
      queues: listOf(ctxIn.queues, (q) => (typeof q.name === "string" ? { name: q.name, number: typeof q.number === "string" ? q.number : null } : undefined)),
      extensions: listOf(ctxIn.extensions, (x) => (typeof x.number === "string" ? { number: x.number, name: typeof x.name === "string" ? x.name : null } : undefined)),
      numbers: listOf(ctxIn.numbers, (n) =>
        typeof n.e164 === "string" && typeof n.id === "string"
          ? { id: n.id, e164: n.e164, target_type: String(n.target_type ?? ""), target_value: String(n.target_value ?? ""), description: typeof n.description === "string" ? n.description : null }
          : undefined,
      ),
      agents: Array.isArray(ctxIn.agents) ? ctxIn.agents.filter((x): x is string => typeof x === "string") : undefined,
      schedules: schedules.map((r) => ({ id: r.id, name: r.name, timezone: r.timezone })),
      timezone: typeof ctxIn.timezone === "string" ? ctxIn.timezone : undefined,
      country: typeof ctxIn.country === "string" && /^[a-z]{2}$/.test(ctxIn.country) ? ctxIn.country : undefined,
      flow_id: flowId,
    };
    const turn = await assistantTurn({ messages, spec, context: actx, tenant_id: c.tenant, correlation_id: c.correlationId, model: deps.assistantModel });
    // A shared schedule is compiled with its current hours (the flow keeps the ref).
    if (turn.spec.hours.mode === "shared") {
      const r = schedules.find((x) => x.id === (turn.spec.hours as { schedule_id: string }).schedule_id);
      if (r) turn.spec.hours = { mode: "shared", schedule_id: r.id, schedule_name: r.name };
      else {
        turn.notes.push("The shared schedule this receptionist used no longer exists; it is always open until you pick hours.");
        turn.spec.hours = { mode: "always" };
      }
    }
    const shared = turn.spec.hours.mode === "shared" ? schedules.find((x) => x.id === (turn.spec.hours as { schedule_id: string }).schedule_id) : undefined;
    const specForCompile: ReceptionistSpec = shared
      ? { ...turn.spec, hours: { mode: "shared", schedule_id: shared.id, schedule_name: shared.name, snapshot: { timezone: shared.timezone, weekly: shared.weekly, holidays: shared.holidays } } }
      : turn.spec;
    const gctx = genCtxOf(ctxIn);
    const compiled = compileReceptionist(specForCompile, { emergency: gctx.emergency });
    compiled.flow.meta = { ...compiled.flow.meta, receptionist: turn.spec };
    const vctx: ValidationContext = { queues: actx.queues?.map((q) => q.name), extensions: actx.extensions?.map((x) => x.number) };
    if (!actx.queues?.length) delete vctx.queues;
    if (!actx.extensions?.length) delete vctx.extensions;
    const { flow: resolved, validation } = await checked(c, compiled.flow, vctx);
    const tests = validation.ok ? runTests(resolved as Flow) : null;
    return {
      ...turn,
      notes: [...turn.notes, ...compiled.notes],
      flow_id: flowId ?? null,
      flow: compiled.flow,
      validation,
      test_run: tests && {
        passed: tests.passed,
        failed: tests.failed,
        coverage: tests.coverage.percent,
        results: tests.results.map((r) => ({ name: r.name, ok: r.ok, failures: r.failures, outcome: r.result.outcome, target: r.result.target ?? null })),
      },
    };
  });

  // What the call runtime runs: the published version with shared schedules inlined.
  on("GET", "/flows/:id/runtime", ROLE.read, async (c) => {
    await mustFlow(c);
    const r = await deps.store.runtimeFlow(c.tenant, c.params[0]!);
    if (!r) throw new HttpError(404, "not_published", "This flow has no published version.");
    return r;
  });

  // ---------- shared business-hours schedules ----------
  on("GET", "/schedules", ROLE.read, async (c) => {
    const now = atParam(c);
    return { items: (await deps.store.listSchedules(c.tenant)).map((r) => withState(r, now)) };
  });

  on("POST", "/schedules", ROLE.publish, async (c) => {
    const input = scheduleInput(await c.body());
    const r = await deps.store.createSchedule(c.tenant, input, c.principal.sub);
    c.res.statusCode = 201;
    await emit(c, "schedule.created", { schedule_id: r.id, name: r.name }, `schedule/${r.id}`);
    return withState(r, new Date());
  });

  // State of an unsaved schedule (the editor's live "open now / closes at" line).
  on("POST", "/schedules/preview", ROLE.read, async (c) => {
    const b = await c.body();
    const issues: string[] = [];
    checkSchedule(b.schedule, "schedule", (_code, path, message) => issues.push(`${path}: ${message}`));
    if (issues.length) throw new HttpError(400, "bad_request", issues[0]!, { errors: issues });
    return stateOf(b.schedule as Schedule, atParam(c, b.at));
  });

  on("GET", "/schedules/:id", ROLE.read, async (c) => {
    const r = await mustSchedule(c);
    return { ...withState(r, atParam(c)), used_by: await deps.store.scheduleUses(c.tenant, r.id) };
  });

  on("PUT", "/schedules/:id", ROLE.publish, async (c) => {
    const input = scheduleInput(await c.body());
    const r = await deps.store.updateSchedule(c.tenant, c.params[0]!, input, c.principal.sub);
    if (!r) throw notFound("schedule");
    await emit(c, "schedule.updated", { schedule_id: r.id, name: r.name, change: "hours" }, `schedule/${r.id}`);
    return withState(r, new Date());
  });

  on("DELETE", "/schedules/:id", ROLE.publish, async (c) => {
    const r = await mustSchedule(c);
    const uses = await deps.store.scheduleUses(c.tenant, r.id);
    if (uses.length)
      throw new HttpError(409, "schedule_in_use", `${uses.map((u) => `"${u.name}"`).join(", ")} still use this schedule. Change those flows first.`, { used_by: uses });
    await deps.store.deleteSchedule(c.tenant, r.id);
    await emit(c, "schedule.deleted", { schedule_id: r.id, name: r.name }, `schedule/${r.id}`);
    c.res.statusCode = 204;
    return undefined;
  });

  // The "closed now" / emergency switch. Supervisors may flip it; it beats hours and holidays.
  on("PUT", "/schedules/:id/override", ROLE.override, async (c) => {
    const b = await c.body();
    const o: ScheduleOverride = { mode: b.mode as ScheduleOverride["mode"] };
    if (b.until !== undefined && b.until !== null) o.until = b.until as string;
    if (typeof b.reason === "string" && b.reason.trim()) o.reason = b.reason.trim();
    const issues: string[] = [];
    checkSchedule({ timezone: "UTC", weekly: [], override: o }, "schedule", (_c, path, message) => issues.push(`${path.replace("schedule.override.", "")}: ${message}`));
    if (issues.length) throw new HttpError(400, "bad_request", issues[0]!, { errors: issues });
    if (o.until && Date.parse(o.until) <= Date.now()) throw new HttpError(400, "bad_request", "until must be in the future.");
    const r = await deps.store.setOverride(c.tenant, c.params[0]!, { ...o, set_by: c.principal.sub, set_at: new Date().toISOString() }, c.principal.sub);
    if (!r) throw notFound("schedule");
    await emit(c, "schedule.updated", { schedule_id: r.id, name: r.name, change: "override", override: o }, `schedule/${r.id}`);
    log("schedule override set", { tenant: c.tenant, schedule_id: r.id, mode: o.mode, until: o.until ?? null, by: c.principal.sub });
    return withState(r, new Date());
  });

  on("DELETE", "/schedules/:id/override", ROLE.override, async (c) => {
    const r = await deps.store.setOverride(c.tenant, c.params[0]!, null, c.principal.sub);
    if (!r) throw notFound("schedule");
    await emit(c, "schedule.updated", { schedule_id: r.id, name: r.name, change: "override", override: null }, `schedule/${r.id}`);
    return withState(r, new Date());
  });

  on("GET", "/schedules/:id/state", ROLE.read, async (c) => {
    const r = await mustSchedule(c);
    return withState(r, atParam(c)).current;
  });

  // ---------- IVR numbers (migration 044, docs/ivr-numbers.md) ----------
  // A dialable four-digit number runs a flow (from a node, in a language). Numbers inside 8000-8099
  // that are not IVR numbers stay ACD queues; one number space per company is enforced by PostgreSQL.
  on("GET", "/numbers", ROLE.read, async (c) => {
    const numbers = await deps.store.listNumbers(c.tenant);
    const now = new Date();
    return { items: numbers.map((n) => ({ ...n, override_active: numberOverrideActive(n, now) })) };
  });

  on("GET", "/numbers/:number", ROLE.read, async (c) => withNumberState(await mustNumber(c)));

  on("PUT", "/numbers/:number", ROLE.publish, async (c) => {
    const number = numberParam(c);
    const b = await c.body();
    const errors: string[] = [];
    const flowId = typeof b.flow_id === "string" ? b.flow_id.toLowerCase() : "";
    if (!UUID_RE.test(flowId)) errors.push("flow_id: the id of an IVR flow.");
    const opt = (v: unknown) => (v === undefined || v === null || v === "" ? null : v);
    const rawNode = opt(b.start_node);
    const startNode = typeof rawNode === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(rawNode) ? rawNode : null;
    if (rawNode !== null && startNode === null) errors.push("start_node: a node id of the flow.");
    const rawLang = opt(b.language);
    const language = typeof rawLang === "string" && LANG_RE.test(rawLang) ? rawLang : null;
    if (rawLang !== null && language === null) errors.push('language: a code such as "en" or "ar".');
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
    if (name !== null && name.length > 120) errors.push("name: up to 120 characters.");
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") errors.push("enabled: true or false.");
    if (errors.length) throw new HttpError(400, "bad_request", errors[0]!, { errors });
    const flow = await deps.store.getFlow(c.tenant, flowId);
    if (!flow) throw new HttpError(400, "bad_request", "flow_id: no such flow in this company.", { errors: ["flow_id: no such flow in this company."] });
    // start node and language are checked against what will run: the published version (else the latest)
    const ver = flow.published_version ?? flow.latest_version;
    const def = ver ? ((await deps.store.getVersion(c.tenant, flow.id, ver))?.definition as Flow | undefined) : undefined;
    if (startNode && def && !(def.nodes ?? []).some((n) => n.id === startNode))
      throw new HttpError(400, "bad_request", `start_node: the flow has no node "${startNode}".`, { errors: [`start_node: the flow has no node "${startNode}".`] });
    if (language && def && Array.isArray(def.languages) && !def.languages.includes(language))
      throw new HttpError(400, "bad_request", `language: the flow speaks ${def.languages.join(", ")}.`, { errors: [`language: the flow speaks ${def.languages.join(", ")}.`] });
    const { record, created } = await deps.store.putNumber(c.tenant, number, { flow_id: flow.id, start_node: startNode, language, name, enabled: b.enabled !== false }, c.principal.sub);
    if (created) c.res.statusCode = 201;
    await emit(c, created ? "number.created" : "number.updated", { number, flow_id: flow.id, enabled: record.enabled }, `number/${number}`);
    log("ivr number saved", { tenant: c.tenant, number, flow_id: flow.id, by: c.principal.sub });
    return withNumberState(record, flow.published_version === null ? ["The flow is not published yet: callers hear \"not available\" until it is."] : []);
  });

  on("DELETE", "/numbers/:number", ROLE.publish, async (c) => {
    const n = await mustNumber(c);
    await deps.store.deleteNumber(c.tenant, n.number);
    await emit(c, "number.deleted", { number: n.number, flow_id: n.flow_id }, `number/${n.number}`);
    c.res.statusCode = 204;
    return undefined;
  });

  // Per-number schedule override: every schedule condition of calls on this number sees `mode` while it is on.
  on("PUT", "/numbers/:number/override", ROLE.override, async (c) => {
    const b = await c.body();
    const o: ScheduleOverride = { mode: b.mode as ScheduleOverride["mode"] };
    if (b.from !== undefined && b.from !== null) o.from = b.from as string;
    if (b.until !== undefined && b.until !== null) o.until = b.until as string;
    if (typeof b.reason === "string" && b.reason.trim()) o.reason = b.reason.trim();
    const issues: string[] = [];
    checkSchedule({ timezone: "UTC", weekly: [], override: o }, "schedule", (_c, path, message) => issues.push(`${path.replace("schedule.override.", "")}: ${message}`));
    if (issues.length) throw new HttpError(400, "bad_request", issues[0]!, { errors: issues });
    if (o.until && Date.parse(o.until) <= Date.now()) throw new HttpError(400, "bad_request", "until must be in the future.");
    const r = await deps.store.setNumberOverride(c.tenant, numberParam(c), { ...o, set_by: c.principal.sub, set_at: new Date().toISOString() }, c.principal.sub);
    if (!r) throw notFound("IVR number");
    await emit(c, "number.updated", { number: r.number, flow_id: r.flow_id, change: "override", override: o }, `number/${r.number}`);
    log("ivr number override set", { tenant: c.tenant, number: r.number, mode: o.mode, from: o.from ?? null, until: o.until ?? null, by: c.principal.sub });
    return withNumberState(r);
  });

  on("DELETE", "/numbers/:number/override", ROLE.override, async (c) => {
    const r = await deps.store.setNumberOverride(c.tenant, numberParam(c), null, c.principal.sub);
    if (!r) throw notFound("IVR number");
    await emit(c, "number.updated", { number: r.number, flow_id: r.flow_id, change: "override", override: null }, `number/${r.number}`);
    return withNumberState(r);
  });

  // ---------- post-call CSAT surveys (migration 054, docs/csat-and-cdr-export.md) ----------
  // Opt-in per flow: the phone system records the keys pressed on the survey's questions only while
  // enabled is true. Answers stay on the appliance; the webhook is a second switch (and the call-export
  // worker a third), all off by default.
  on("GET", "/surveys", ROLE.read, async (c) => ({ items: await Promise.all((await deps.store.listSurveys(c.tenant)).map((v) => withSurveyState(v))) }));

  on("GET", "/surveys/:flowId", ROLE.read, async (c) => withSurveyState(await mustSurvey(c)));

  on("PUT", "/surveys/:flowId", ROLE.publish, async (c) => {
    const flow = await mustFlow(c);
    const b = await c.body();
    const ver = flow.published_version ?? flow.latest_version;
    const def = ver ? ((await deps.store.getVersion(c.tenant, flow.id, ver))?.definition as Flow | undefined) : undefined;
    const input = surveyInput(b, def);
    const { record, created } = await deps.store.putSurvey(c.tenant, flow.id, input, c.principal.sub);
    if (created) c.res.statusCode = 201;
    await emit(c, created ? "survey.created" : "survey.updated", { flow_id: flow.id, enabled: record.enabled, transfer_alias: record.transfer_alias }, `survey/${flow.id}`);
    log("csat survey saved", { tenant: c.tenant, flow_id: flow.id, enabled: record.enabled, webhook: record.webhook_enabled, by: c.principal.sub });
    const warnings: string[] = [];
    if (flow.published_version === null) warnings.push("The flow is not published yet: nothing runs until it is.");
    const numbers = await deps.store.flowNumbers(c.tenant, flow.id);
    if (record.enabled && !numbers.length && !record.transfer_alias)
      warnings.push("No IVR number and no transfer alias reach this survey: give it a number (PUT /numbers/{n}) or a transfer_alias.");
    if (record.webhook_enabled)
      warnings.push("The webhook also needs the call-export worker switched on with this URL on its allow-list (CALL_EXPORT_CSAT_WEBHOOK=on, CALL_EXPORT_WEBHOOK_ALLOW).");
    return withSurveyState(record, warnings);
  });

  on("DELETE", "/surveys/:flowId", ROLE.publish, async (c) => {
    const v = await mustSurvey(c);
    await deps.store.deleteSurvey(c.tenant, v.flow_id);
    await emit(c, "survey.deleted", { flow_id: v.flow_id, transfer_alias: v.transfer_alias }, `survey/${v.flow_id}`);
    c.res.statusCode = 204;
    return undefined;
  });

  // Finished surveys (completed / abandoned) as zenconnect.csat/v1 documents, oldest first; ?from, ?to (RFC 3339,
  // on started_at), ?status, ?limit (1-1000, default 200), ?cursor (next_cursor of the previous page).
  on("GET", "/surveys/:flowId/responses", ROLE.read, async (c) => {
    const flowId = c.params[0]!.toLowerCase();
    if (!UUID_RE.test(flowId)) throw notFound("survey");
    const sp = c.url.searchParams;
    const time = (k: string) => {
      const v = sp.get(k);
      if (v === null || v === "") return undefined;
      if (Number.isNaN(Date.parse(v))) throw new HttpError(400, "bad_request", `${k}: an RFC 3339 time.`);
      return new Date(v).toISOString();
    };
    const status = sp.get("status") || undefined;
    if (status !== undefined && status !== "completed" && status !== "abandoned") throw new HttpError(400, "bad_request", "status: completed or abandoned.");
    const limit = Number(sp.get("limit") ?? 200);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, "bad_request", "limit: 1 to 1000.");
    let after: [string, string] | undefined;
    try {
      after = decodeCursor(sp.get("cursor") ?? undefined);
    } catch {
      throw new HttpError(400, "bad_request", "cursor: use next_cursor from the previous page.");
    }
    const items = await deps.store.listSurveyResponses(c.tenant, flowId, { from: time("from"), to: time("to"), status: status as "completed" | "abandoned" | undefined, limit, after });
    const last = items[items.length - 1];
    return { items, next_cursor: items.length === limit && last ? encodeCursor(last.started_at, last.id) : null };
  });

  // Public-holiday suggestions (fixed dates exact, lunar dates estimated).
  on("GET", "/holiday-packs", ROLE.read, async () => ({ items: holidayPackList() }));

  on("GET", "/holiday-packs/:country", ROLE.read, async (c) => {
    const year = Number(c.url.searchParams.get("year") ?? new Date().getUTCFullYear());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(400, "bad_request", "year must be 2000-2100.");
    const items = suggestHolidays(c.params[0]!, year);
    if (!items) throw notFound("holiday list");
    return { country: c.params[0]!.toLowerCase(), year, items };
  });

  // ---------- recorded prompts ----------
  on("GET", "/prompts", ROLE.read, async (c) => ({ items: await deps.store.listPrompts(c.tenant) }));

  on("PUT", "/prompts/:name/:lang", ROLE.author, async (c) => {
    const [name, language] = promptKey(c);
    const b = await c.body(Math.ceil((MAX_PROMPT_BYTES * 4) / 3) + 64 * 1024);
    if (typeof b.audio_base64 !== "string" || !b.audio_base64) throw new HttpError(400, "bad_request", "audio_base64 (a WAV file) is required.");
    const audio = Buffer.from(b.audio_base64, "base64");
    let info;
    try {
      info = parseWav(audio);
    } catch (e) {
      if (e instanceof WavError) throw new HttpError(422, "bad_audio", e.message);
      throw e;
    }
    const description = typeof b.description === "string" ? b.description.slice(0, 500) : null;
    const sha256 = createHash("sha256").update(audio).digest("hex");
    const meta = await deps.store.putPrompt(c.tenant, { name, language, description, audio, sample_rate: info.sample_rate, duration_ms: info.duration_ms, sha256 }, c.principal.sub);
    await emit(c, "prompt.updated", { name, language, sha256 }, `prompt/${name}/${language}`);
    return meta;
  });

  on("GET", "/prompts/:name/:lang/audio", ROLE.read, async (c) => {
    const [name, language] = promptKey(c);
    const p = await deps.store.getPromptAudio(c.tenant, name, language);
    if (!p) throw notFound("recording");
    c.res.writeHead(200, { "content-type": "audio/wav", "content-length": p.audio.length, "cache-control": "no-store", etag: `"${p.meta.sha256}"` });
    c.res.end(p.audio);
    return RAW;
  });

  on("DELETE", "/prompts/:name/:lang", ROLE.author, async (c) => {
    const [name, language] = promptKey(c);
    if (!(await deps.store.deletePrompt(c.tenant, name, language))) throw notFound("recording");
    await emit(c, "prompt.deleted", { name, language }, `prompt/${name}/${language}`);
    c.res.statusCode = 204;
    return undefined;
  });

  // ---------- helpers bound to deps ----------
  /** Inline shared schedules, then validate; a ref to a missing schedule is an error. */
  async function checked(c: Ctx, def: unknown, vctx: ValidationContext = {}): Promise<{ flow: unknown; validation: ValidationResult }> {
    let flow = def;
    let missing: string[] = [];
    const refs = (def as Flow | null)?.schedules;
    if (refs && typeof refs === "object" && Object.values(refs).some((x) => x && typeof x === "object" && typeof x.ref === "string")) {
      const all = new Map((await deps.store.listSchedules(c.tenant)).map((r) => [r.id, r]));
      ({ flow, missing } = inlineSchedules(def, (id) => all.get(id)));
    }
    const v = validateFlow(flow, vctx);
    if (!missing.length) return { flow, validation: v };
    const issues = [
      ...v.issues,
      ...missing.map((n) => ({ severity: "error" as const, code: "unknown_schedule_ref", path: `schedules.${n}.ref`, message: `Schedule "${n}" points at a shared schedule that no longer exists. Pick another one.` })),
    ];
    return { flow, validation: summarize(issues) };
  }

  async function mustSchedule(c: Ctx) {
    const r = await deps.store.getSchedule(c.tenant, c.params[0]!);
    if (!r) throw notFound("schedule");
    return r;
  }


  async function mustNumber(c: Ctx) {
    const n = await deps.store.getNumber(c.tenant, numberParam(c));
    if (!n) throw notFound("IVR number");
    return n;
  }

  function numberOverrideActive(n: IvrNumberRecord, at: Date) {
    const { set_by: _b, set_at: _a, ...o } = n.schedule_override ?? ({} as NonNullable<IvrNumberRecord["schedule_override"]>);
    return n.schedule_override ? overrideOn(o as ScheduleOverride, at) : false;
  }

  async function withNumberState(n: IvrNumberRecord, warnings: string[] = []) {
    const f = await deps.store.getFlow(c_tenant(n), n.flow_id);
    return {
      ...n,
      flow_name: f?.name ?? null,
      published: f ? f.published_version !== null : false,
      override_active: numberOverrideActive(n, new Date()),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async function mustSurvey(c: Ctx) {
    const v = await deps.store.getSurvey(c.tenant, c.params[0]!.toLowerCase());
    if (!v) throw notFound("survey");
    return v;
  }

  async function withSurveyState(v: SurveyRecord, warnings: string[] = []) {
    const f = await deps.store.getFlow(v.tenant_id, v.flow_id);
    return {
      ...v,
      flow_name: f?.name ?? null,
      published: f ? f.published_version !== null : false,
      ivr_numbers: await deps.store.flowNumbers(v.tenant_id, v.flow_id),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async function mustFlow(c: Ctx) {
    const f = await deps.store.getFlow(c.tenant, c.params[0]!);
    if (!f) throw notFound();
    return f;
  }

  async function saveVersion(c: Ctx, flowId: string, definition: unknown, previous: Flow | null) {
    if (!definition || typeof definition !== "object" || Array.isArray(definition)) throw new HttpError(400, "bad_request", "definition must be a flow object.");
    // Shared schedules are stored as a snapshot next to their ref; the runtime reads the live one.
    const checkedDef = await checked(c, definition);
    definition = checkedDef.flow;
    const validation = checkedDef.validation;
    let change_summary: string | null = null;
    if (previous && Array.isArray((definition as Flow).nodes)) {
      try {
        change_summary = diffFlows(previous, definition as Flow).summary;
      } catch {
        change_summary = null;
      }
    }
    const v = await deps.store.addVersion(c.tenant, flowId, { definition, validation_ok: validation.ok, errors: validation.errors, warnings: validation.warnings, change_summary }, c.principal.sub);
    if (!v) throw notFound();
    await emit(c, "flow.version_created", { flow_id: flowId, version: v.version, validation_ok: v.validation_ok, change_summary }, `flow/${flowId}`);
    const { definition: _d, ...meta } = v;
    return { ...meta, validation };
  }

  async function emit(c: Ctx, event: string, data: unknown, subject: string) {
    try {
      await deps.events.publish(c.tenant, event, data, { correlationId: c.correlationId, subject });
    } catch (e) {
      // The database is the source of truth; a lost event is logged, not fatal.
      log("event publish failed", { event, error: (e as Error).message, correlation_id: c.correlationId });
    }
  }

  async function authenticate(req: IncomingMessage, tenant: string): Promise<Principal> {
    const h = req.headers.authorization;
    if (!h) {
      if (deps.devInsecureAuth) return { sub: "dev-user", tid: tenant, roles: ["tenant_admin"], dev: true };
      throw new AuthError("Missing bearer token.");
    }
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) throw new AuthError("Authorization must be a bearer token.");
    if (!deps.jwks) throw new AuthError("Token verification is not configured.");
    return verifyJwt(m[1]!, deps.jwks, { audience: "ivr-studio" });
  }

  // ---------- server ----------
  return createServer(async (req, res) => {
    const correlationId = headerId(req.headers["x-correlation-id"]) ?? randomUUID();
    res.setHeader("x-correlation-id", correlationId);
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { status: "ok" });
      if (req.method === "GET" && url.pathname === "/readyz") {
        try {
          await deps.store.ping();
          return json(res, 200, { status: "ok" });
        } catch {
          return json(res, 503, { status: "unavailable" });
        }
      }
      if (req.method === "GET" && url.pathname === "/api/v1/ivr/schema") {
        res.setHeader("content-type", "application/schema+json");
        return res.end(await readFile(SCHEMA_FILE));
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/studio")) {
        res.writeHead(302, { location: "/studio/" });
        return res.end();
      }
      if (req.method === "GET" && url.pathname.startsWith("/studio/")) return serveStatic(res, url.pathname.slice("/studio/".length) || "index.html", deps.devInsecureAuth ?? false);

      for (const r of routes) {
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        if (r.method !== req.method) continue;
        const tenant = decodeURIComponent(m[1]!).toLowerCase();
        if (!UUID_RE.test(tenant)) throw new HttpError(404, "not_found", "Unknown tenant.");
        const principal = await authenticate(req, tenant);
        authorize(principal, tenant, r.roles);
        let bodyCache: Promise<Record<string, unknown>> | undefined;
        const c: Ctx = { req, res, url, tenant, params: m.slice(2).map(decodeURIComponent), principal, correlationId, body: (max?: number) => (bodyCache ??= readJson(req, max)) };
        const out = await r.handler(c);
        if (out === RAW) return;
        if (res.statusCode === 204) return res.end();
        return json(res, res.statusCode || 200, out);
      }
      if (routes.some((r) => r.re.test(url.pathname))) throw new HttpError(405, "method_not_allowed", "Method not allowed.");
      throw new HttpError(404, "not_found", "Not found.");
    } catch (e) {
      if (e instanceof AuthError) return problem(res, e.status, e.status === 401 ? "unauthorized" : "forbidden", e.message);
      if (e instanceof HttpError) return problem(res, e.status, e.code, e.message, e.extra);
      if (e instanceof ConflictError) return problem(res, 409, e.code, e.message);
      log("request failed", { error: (e as Error).stack, path: url.pathname, correlation_id: correlationId });
      return problem(res, 500, "internal", "Internal error.");
    }
  });
}

// ---------------- plumbing ----------------

function ctxOf(v: unknown): ValidationContext {
  if (!v || typeof v !== "object") return {};
  const o = v as Record<string, unknown>;
  const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is string => typeof x === "string") : undefined);
  return { queues: list("queues"), extensions: list("extensions"), agents: list("agents"), emergency_numbers: list("emergency_numbers") };
}

function genCtxOf(v: unknown): GenerateContext {
  const base = ctxOf(v);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out: GenerateContext = { queues: base.queues, extensions: base.extensions, agents: base.agents };
  if (typeof o.timezone === "string") out.timezone = o.timezone;
  const e = o.emergency as Record<string, unknown> | undefined;
  if (e && typeof e.pack === "string" && Array.isArray(e.numbers) && typeof e.destination === "string")
    out.emergency = { pack: e.pack, numbers: e.numbers.filter((x): x is string => typeof x === "string"), destination: e.destination };
  return out;
}

const PROMPT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

function promptKey(c: Ctx): [string, string] {
  const [name, lang] = [c.params[0]!, c.params[1]!];
  if (!PROMPT_NAME_RE.test(name)) throw new HttpError(400, "bad_request", "Prompt names use a-z, 0-9, _ and - (max 64), e.g. main-greeting.");
  if (!LANG_RE.test(lang)) throw new HttpError(400, "bad_request", 'The language must be a code such as "en" or "ar".');
  return [name, lang];
}

const c_tenant = (n: IvrNumberRecord) => n.tenant_id;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALIAS_RE = /^[a-z][a-z0-9_.-]{1,31}$/;
const TAG_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** PUT /surveys/{flowId} body -> SurveyInput (omitted fields take the 054 defaults). Questions must be
 * key-collecting nodes of the flow that are not marked sensitive. */
function surveyInput(b: Record<string, unknown>, def: Flow | undefined): SurveyInput {
  const errors: string[] = [];
  const bool = (k: string, dflt: boolean) => {
    if (b[k] === undefined || b[k] === null) return dflt;
    if (typeof b[k] !== "boolean") errors.push(`${k}: true or false.`);
    return b[k] === true;
  };
  const opt = (v: unknown) => (v === undefined || v === null || v === "" ? null : v);
  const slug = opt(b.campaign_slug) ?? "post-call-csat";
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) errors.push('campaign_slug: lower-case letters, digits and "-", e.g. post-call-csat.');
  const alias = opt(b.transfer_alias);
  if (alias !== null && (typeof alias !== "string" || !ALIAS_RE.test(alias) || /^(zc_|zen_)/.test(alias)))
    errors.push('transfer_alias: a name agents transfer to, starting with a letter, e.g. "csat" (not a number; zc_ and zen_ are reserved).');
  const url = opt(b.webhook_url);
  if (url !== null) {
    let ok = typeof url === "string" && url.length <= 500;
    try {
      const u = new URL(String(url));
      ok = ok && (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/\S*)?$/.test(String(url));
    } catch {
      ok = false;
    }
    if (!ok) errors.push("webhook_url: an http(s) URL without user name or password (up to 500 characters).");
  }
  const questions: Array<{ node: string; tag: string }> = [];
  const nodes = new Map((def?.nodes ?? []).map((n) => [n.id, n as unknown as Record<string, unknown>]));
  if (b.questions !== undefined && b.questions !== null) {
    if (!Array.isArray(b.questions) || b.questions.length > 10) errors.push("questions: up to 10 items {node, tag}.");
    else
      for (const [i, q] of (b.questions as unknown[]).entries()) {
        const o = (q ?? {}) as Record<string, unknown>;
        const node = typeof o.node === "string" ? o.node : "";
        const tag = typeof o.tag === "string" ? o.tag : node.toLowerCase();
        const n = nodes.get(node);
        if (!n) errors.push(`questions[${i}].node: the flow has no node "${node}".`);
        else if (n.type !== "collect_dtmf") errors.push(`questions[${i}].node: "${node}" does not collect keys.`);
        else if (n.sensitive === true) errors.push(`questions[${i}].node: "${node}" is marked sensitive and is never recorded.`);
        if (!TAG_RE.test(tag)) errors.push(`questions[${i}].tag: lower-case letters, digits and _, starting with a letter.`);
        if (questions.some((x) => x.tag === tag || x.node === node)) errors.push(`questions[${i}]: each node and tag once.`);
        questions.push({ node, tag });
      }
  }
  const input: SurveyInput = {
    enabled: bool("enabled", false),
    campaign_slug: String(slug),
    transfer_alias: alias === null ? null : String(alias),
    questions,
    store_abandoned: bool("store_abandoned", true),
    webhook_enabled: bool("webhook_enabled", false),
    webhook_url: url === null ? null : String(url),
  };
  if (input.webhook_enabled && !input.webhook_url) errors.push("webhook_url: needed when webhook_enabled is true.");
  if (errors.length) throw new HttpError(400, "bad_request", errors[0]!, { errors });
  return input;
}

function numberParam(c: Ctx): string {
  const n = c.params[0]!;
  if (!/^[0-9]{4}$/.test(n)) throw new HttpError(400, "bad_request", "IVR numbers are four digits, e.g. 8000.");
  return n;
}

function atParam(c: Ctx, body?: unknown): Date {
  const v = typeof body === "string" ? body : c.url.searchParams.get("at");
  if (!v) return new Date();
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, "bad_request", "at must be an RFC 3339 time.");
  return new Date(t);
}

function scheduleInput(b: Record<string, unknown>): ScheduleInput {
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const errors: string[] = [];
  if (!name || name.length > 120) errors.push("name: A schedule needs a name (1-120 characters).");
  if (b.description !== undefined && b.description !== null && (typeof b.description !== "string" || b.description.length > 500))
    errors.push("description: up to 500 characters.");
  const doc = { timezone: b.timezone, weekly: b.weekly ?? [], holidays: b.holidays ?? [] };
  checkSchedule(doc, "schedule", (_code, path, message) => errors.push(`${path.replace(/^schedule\./, "")}: ${message}`));
  if (errors.length) throw new HttpError(400, "bad_request", errors[0]!, { errors });
  const holidays = (doc.holidays as Holiday[]).map((h) => ({
    name: h.name.trim(),
    date: h.date,
    ...(h.end_date && h.end_date !== h.date ? { end_date: h.end_date } : {}),
    ...(h.recurring ? { recurring: h.recurring } : {}),
    ...(h.hours?.length ? { hours: h.hours.map((r) => ({ open: r.open, close: r.close })) } : {}),
  }));
  holidays.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  const weekly = (doc.weekly as ScheduleWindow[]).map((w) => ({ days: [...new Set(w.days)], open: w.open, close: w.close }));
  return { name, description: typeof b.description === "string" && b.description.trim() ? b.description.trim() : null, timezone: doc.timezone as string, weekly, holidays };
}

function stateOf(s: Schedule, now: Date) {
  const d = scheduleDetail(s, now);
  return {
    at: now.toISOString(),
    state: d.state,
    source: d.source,
    ...(d.holiday ? { holiday: d.holiday } : {}),
    ...(d.override_reason ? { override_reason: d.override_reason } : {}),
    local_date: d.local.date,
    local_time: d.local.hm,
    next_change: nextChange(s, now),
  };
}

function withState(r: ScheduleRecord, now: Date) {
  const { set_by: _b, set_at: _a, ...o } = r.override ?? ({} as NonNullable<ScheduleRecord["override"]>);
  const s: Schedule = { timezone: r.timezone, weekly: r.weekly, holidays: r.holidays, ...(r.override ? { override: o as ScheduleOverride } : {}) };
  return { ...r, current: stateOf(s, now) };
}

function listOf<T>(v: unknown, map: (o: Record<string, unknown>) => T | undefined): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .slice(0, 500)
    .map((x) => (x && typeof x === "object" ? map(x as Record<string, unknown>) : undefined))
    .filter((x): x is T => x !== undefined);
}

function versionParam(s: string): number {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "bad_request", "version must be a positive whole number.");
  return n;
}

const notFound = (what = "flow") => new HttpError(404, "not_found", `${what[0]!.toUpperCase()}${what.slice(1)} not found.`);

function headerId(v: string | string[] | undefined): string | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  return s && /^[A-Za-z0-9._:-]{1,128}$/.test(s) ? s : undefined;
}

async function readJson(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/(json|[\w.+-]+\+json)\b/i.test(type)) throw new HttpError(415, "unsupported_media_type", "Send application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "payload_too_large", `Body is larger than ${Math.round(max / 1024 / 1024)} MB.`);
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, "bad_json", "Body must be a JSON object.");
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function problem(res: ServerResponse, status: number, code: string, detail: string, extra: Record<string, unknown> = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "application/problem+json; charset=utf-8");
  if (status === 401) res.setHeader("www-authenticate", 'Bearer realm="ivr-studio"');
  res.end(JSON.stringify({ type: `https://zenconnect.dev/errors/${code}`, title: TITLES[status] ?? "Error", status, detail, code, ...extra }));
}

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not found",
  405: "Method not allowed",
  409: "Conflict",
  413: "Payload too large",
  415: "Unsupported media type",
  422: "Unprocessable content",
  500: "Internal error",
  502: "Bad gateway",
};

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml" };

async function serveStatic(res: ServerResponse, rel: string, dev: boolean) {
  const path = normalize(join(WEB_DIR, rel));
  if (!path.startsWith(WEB_DIR + sep) || !MIME[extname(path)]) return problem(res, 404, "not_found", "Not found.");
  let body: Buffer;
  try {
    body = await readFile(path);
  } catch {
    return problem(res, 404, "not_found", "Not found.");
  }
  if (rel === "index.html") body = Buffer.from(body.toString("utf8").replace("__DEV_AUTH__", dev ? "true" : "false"));
  res.writeHead(200, {
    "content-type": MIME[extname(path)]!,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
  });
  res.end(body);
}
