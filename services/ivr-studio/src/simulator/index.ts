// Deterministic flow simulator. It walks a flow the way the call runtime will,
// using a scripted list of caller and outside-world events instead of a real
// call, and returns a transcript, the path taken and branch coverage.
// Nothing here touches the network or FreeSWITCH.

import { allEdges, edgeKey, nodeMap, renderTemplate } from "../flow/graph.js";
import { isOpen, scheduleDetail, scheduleState, stateMatches } from "../flow/schedule.js";
import type {
  Condition,
  Edge,
  Flow,
  FlowNode,
  FlowTest,
  Prompt,
  RouteTarget,
  Schedule,
  ScheduleState,
  SimEvent,
  SimOutcome,
  SimScenario,
} from "../flow/types.js";

export interface SimStep {
  node_id: string;
  type: FlowNode["type"];
  /** What the caller heard, in the call's language. */
  say?: string;
  /** What the caller or outside world did here (digits masked when sensitive). */
  input?: string;
  /** Port the call left through. */
  port?: string;
  note?: string;
}

export interface SimResult {
  outcome: SimOutcome;
  end_node: string | null;
  /** Queue, extension or number the call ended up at (routed/transferred/emergency). */
  target?: string;
  language: string;
  steps: SimStep[];
  visited_nodes: string[];
  visited_edges: string[];
  variables: Record<string, unknown>;
  error?: string;
  unused_events: number;
}

export interface SimOptions {
  max_steps?: number;
}

const DIRECT_DIAL_RE = /^[0-9]{3,6}$/;
const MASK = "••••";

export function simulate(flow: Flow, scenario: SimScenario, opts: SimOptions = {}): SimResult {
  const maxSteps = opts.max_steps ?? 200;
  const nodes = nodeMap(flow);
  const events = [...(scenario.events ?? [])];
  const now = scenario.now ? new Date(scenario.now) : new Date();
  const sensitive = new Set<string>(Object.entries(flow.variables ?? {}).filter(([, v]) => v?.sensitive).map(([k]) => k));
  for (const n of flow.nodes) if (n.type === "collect_dtmf" && n.sensitive && n.save_as) sensitive.add(n.save_as);

  const vars: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flow.variables ?? {})) if (v?.default !== undefined) vars[k] = v.default;
  Object.assign(vars, {
    caller_number: scenario.caller_number ?? "+971500000000",
    called_number: "",
    call_id: "sim",
    language: scenario.language ?? flow.default_language,
    ...scenario.vars,
  });

  const steps: SimStep[] = [];
  const visitedNodes: string[] = [];
  const visitedEdges: string[] = [];
  const lang = () => String(vars.language ?? flow.default_language);

  const finish = (outcome: SimOutcome, end: string | null, extra: Partial<SimResult> = {}): SimResult => ({
    outcome,
    end_node: end,
    language: lang(),
    steps,
    visited_nodes: visitedNodes,
    visited_edges: visitedEdges,
    variables: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, sensitive.has(k) ? MASK : v])),
    unused_events: events.length,
    ...extra,
  });

  const say = (p: Prompt | undefined): string | undefined => {
    if (!p) return undefined;
    const text = p.say?.[lang()] ?? p.say?.[flow.default_language];
    if (text !== undefined) return renderTemplate(text, maskedVars());
    const audio = p.audio?.[lang()] ?? p.audio?.[flow.default_language];
    return audio !== undefined ? `[audio ${audio}]` : undefined;
  };
  const maskedVars = () => Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, sensitive.has(k) ? MASK : v]));

  const emergency = (nodeId: string, digits: string) => {
    steps.push({ node_id: nodeId, type: nodes.get(nodeId)!.type, input: digits, note: "emergency number dialled: IVR bypassed" });
    return finish("emergency", nodeId, { target: flow.emergency?.destination });
  };
  const isEmergency = (d: string) => (flow.emergency?.numbers ?? []).includes(d);

  let current: string | undefined = flow.start;
  for (let step = 0; step < maxSteps; step++) {
    if (current === undefined) return finish("error", null, { error: "No next node." });
    const node = nodes.get(current);
    if (!node) return finish("error", current, { error: `Node "${current}" does not exist.` });
    visitedNodes.push(node.id);

    const go = (port: string, to: string | undefined): string | undefined => {
      if (to !== undefined) visitedEdges.push(edgeKey({ from: node.id, port, to }));
      return to;
    };
    const peek = () => events[0];
    const mismatch = (expected: string) =>
      finish("error", node.id, { error: `At "${node.id}" the script expected ${expected}, but the next event is ${JSON.stringify(peek())}.` });

    switch (node.type) {
      case "answer":
        steps.push({ node_id: node.id, type: node.type, port: "next" });
        current = go("next", node.next);
        break;

      case "play":
        steps.push({ node_id: node.id, type: node.type, say: say(node.prompt), port: "next" });
        current = go("next", node.next);
        break;

      case "collect_dtmf": {
        // Same rules as the runtime (pbx-control ivr.py): a failed attempt is "no_input" or "invalid"; the
        // next attempt starts with that kind's prompt (else retry_prompt); attempts end after max_attempts,
        // or max_no_input / max_invalid of one kind; then on_no_input / on_invalid, else on_failure.
        let chosen: { port: string; to: string | undefined } | undefined;
        let last: "no_input" | "invalid" | undefined;
        const count = { no_input: 0, invalid: 0 };
        const limit = { no_input: node.max_no_input ?? node.max_attempts, invalid: node.max_invalid ?? node.max_attempts };
        const fail = (kind: "no_input" | "invalid") => {
          last = kind;
          count[kind]++;
          return count[kind] >= limit[kind];
        };
        for (let attempt = 1; attempt <= node.max_attempts && !chosen; attempt++) {
          const lead = attempt > 1 ? say((last === "no_input" ? node.no_input_prompt : last === "invalid" ? node.invalid_prompt : undefined) ?? node.retry_prompt) : undefined;
          const heard = [lead, say(node.prompt)].filter(Boolean).join(" ");
          const ev = peek();
          if (ev && !("dtmf" in ev) && !("no_input" in ev)) return mismatch("digits or no_input");
          events.shift();
          if (!ev || "no_input" in ev) {
            steps.push({ node_id: node.id, type: node.type, say: heard, input: "(no input)", note: `attempt ${attempt}/${node.max_attempts}` });
            if (fail("no_input")) break;
            continue;
          }
          let digits = ev.dtmf;
          const pressed = digits !== "";
          if (node.terminator && digits.endsWith(node.terminator)) digits = digits.slice(0, -1);
          if (isEmergency(digits)) {
            steps.push({ node_id: node.id, type: node.type, say: heard });
            return emergency(node.id, digits);
          }
          const shown = node.sensitive ? MASK : digits;
          if (!digits) {
            steps.push({ node_id: node.id, type: node.type, say: heard, input: pressed ? "(terminator only)" : "(no input)", note: `attempt ${attempt}/${node.max_attempts}` });
            if (fail(pressed ? "invalid" : "no_input")) break;
            continue;
          }
          if (node.mode === "menu") {
            const opt = node.options?.[digits];
            if (!opt && node.direct_dial && DIRECT_DIAL_RE.test(digits)) {
              // Caller dialled an extension instead of a menu key.
              steps.push({ node_id: node.id, type: node.type, say: heard, input: shown, port: "direct_dial" });
              const rv = peek();
              let result: "answered" | "failed" = "answered";
              if (rv && "route_result" in rv) {
                events.shift();
                result = rv.route_result;
              }
              if (result === "answered") {
                steps.push({ node_id: node.id, type: node.type, input: result, note: `handed to extension:${digits}` });
                return finish("routed", node.id, { target: `extension:${digits}` });
              }
              steps.push({ node_id: node.id, type: node.type, input: result, port: "direct_dial_failure", note: `extension ${digits} did not answer` });
              chosen = { port: "direct_dial_failure", to: node.direct_dial.on_failure };
              continue;
            }
            if (opt) {
              Object.assign(vars, opt.set ?? {});
              if (node.save_as) vars[node.save_as] = digits;
              steps.push({ node_id: node.id, type: node.type, say: heard, input: shown, port: `option:${digits}` });
              chosen = { port: `option:${digits}`, to: opt.next };
            } else {
              steps.push({ node_id: node.id, type: node.type, say: heard, input: shown, note: `invalid choice, attempt ${attempt}/${node.max_attempts}` });
              if (fail("invalid")) break;
            }
          } else {
            const okLen = digits.length >= node.min_digits && digits.length <= node.max_digits;
            const okPat = !node.pattern || new RegExp(node.pattern).test(digits);
            if (okLen && okPat) {
              if (node.save_as) vars[node.save_as] = digits;
              steps.push({ node_id: node.id, type: node.type, say: heard, input: shown, port: "next" });
              chosen = { port: "next", to: node.next };
            } else {
              steps.push({ node_id: node.id, type: node.type, say: heard, input: shown, note: `invalid input, attempt ${attempt}/${node.max_attempts}` });
              if (fail("invalid")) break;
            }
          }
        }
        if (!chosen) {
          // on_timeout: the console's older name for on_no_input (flows saved before on_no_input existed)
          const silence = node.on_no_input ? "on_no_input" : node.on_timeout ? "on_timeout" : undefined;
          const port = last === "no_input" && silence ? silence : last === "invalid" && node.on_invalid ? "on_invalid" : "on_failure";
          steps.push({ node_id: node.id, type: node.type, port, note: `attempts used up (last: ${last === "no_input" ? "no input" : "invalid"})` });
          chosen = { port, to: port === "on_no_input" ? node.on_no_input : port === "on_timeout" ? node.on_timeout : port === "on_invalid" ? node.on_invalid : node.on_failure };
        }
        current = go(chosen.port, chosen.to);
        break;
      }

      case "condition": {
        const i = node.branches.findIndex((b) => evalCondition(b.when, vars, now, flow.schedules ?? {}, scenario.schedules));
        const port = i >= 0 ? `branch:${i}` : "else";
        const scheds = conditionScheduleNames(node.branches.map((b) => b.when));
        const note = scheds.length
          ? scheds
              .map((n) => `${n}: ${scenario.schedules?.[n] ? `${scenario.schedules[n]} (forced)` : flow.schedules?.[n] ? scheduleDetail(flow.schedules[n]!, now).state : "undefined"}`)
              .join(", ")
          : undefined;
        steps.push({ node_id: node.id, type: node.type, port, ...(note ? { note } : {}) });
        current = go(port, i >= 0 ? node.branches[i]!.next : node.else);
        break;
      }

      case "route":
      case "transfer": {
        const ev = peek();
        let result: "answered" | "failed" = "answered";
        if (ev && "route_result" in ev) {
          events.shift();
          result = ev.route_result;
        } else if (ev && !("dtmf" in ev) && !("no_input" in ev) && !("agent_outcome" in ev)) return mismatch("route_result");
        const target = node.type === "route" ? routeTargetKey(node.target) : node.to;
        if (result === "answered") {
          steps.push({ node_id: node.id, type: node.type, input: result, note: `handed to ${target}` });
          return finish(node.type === "route" ? "routed" : "transferred", node.id, { target });
        }
        steps.push({ node_id: node.id, type: node.type, input: result, port: "on_failure", note: `${target} did not answer` });
        current = go("on_failure", node.on_failure);
        break;
      }

      case "ai_agent": {
        const ev = peek();
        if (ev && !("agent_outcome" in ev) && !("agent_error" in ev)) return mismatch("agent_outcome or agent_error");
        events.shift();
        if (!ev || "agent_error" in ev) {
          steps.push({ node_id: node.id, type: node.type, input: ev ? "error" : "(timeout)", port: "on_error" });
          current = go("on_error", node.on_error);
          break;
        }
        if (ev.agent_outcome === "emergency") return emergency(node.id, "(caller asked for emergency help)");
        for (const [k, v] of Object.entries(ev.set ?? {})) {
          if (node.outputs && !node.outputs.includes(k))
            return finish("error", node.id, { error: `Agent "${node.id}" set "${k}", which is not in its outputs.` });
          vars[k] = v;
        }
        const to = node.outcomes[ev.agent_outcome];
        if (to === undefined) {
          steps.push({ node_id: node.id, type: node.type, input: ev.agent_outcome, port: "on_error", note: "unknown outcome" });
          current = go("on_error", node.on_error);
          break;
        }
        steps.push({ node_id: node.id, type: node.type, input: ev.agent_outcome, port: `outcome:${ev.agent_outcome}` });
        current = go(`outcome:${ev.agent_outcome}`, to);
        break;
      }

      case "http_tool": {
        const ev = peek();
        let status = 200;
        let body: unknown = {};
        let failed = false;
        if (ev && ("http_status" in ev || "http_error" in ev)) {
          events.shift();
          if ("http_error" in ev) failed = true;
          else ((status = ev.http_status), (body = ev.body ?? {}));
        } else if (ev && ("agent_outcome" in ev || "agent_error" in ev)) return mismatch("http_status or http_error");
        const url = renderTemplate(node.url, maskedVars());
        const ok = !failed && status >= 200 && status < 300;
        if (ok && node.save_as) vars[node.save_as] = body;
        steps.push({
          node_id: node.id,
          type: node.type,
          input: failed ? `${(ev as { http_error: string }).http_error}` : String(status),
          note: `${node.method} ${url}`,
          port: ok ? "next" : "on_error",
        });
        current = go(ok ? "next" : "on_error", ok ? node.next : node.on_error);
        break;
      }

      case "hangup":
        steps.push({ node_id: node.id, type: node.type, note: node.reason });
        return finish("hangup", node.id);
    }
  }
  return finish("step_limit", current ?? null, { error: `Stopped after ${maxSteps} steps.` });
}

// ---------------- conditions and schedules ----------------

function lookup(vars: Record<string, unknown>, path: string): unknown {
  let cur: unknown = vars;
  for (const part of path.split(".")) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

export function routeTargetKey(t: RouteTarget): string {
  if (t.kind === "queue") return `queue:${t.queue}`;
  if (t.kind === "voicemail") return `voicemail:${t.extension}`;
  return `extension:${t.extension}`;
}

function conditionScheduleNames(cs: Condition[], out: string[] = []): string[] {
  for (const c of cs) {
    if ("all" in c) conditionScheduleNames(c.all, out);
    else if ("any" in c) conditionScheduleNames(c.any, out);
    else if ("not" in c) conditionScheduleNames([c.not], out);
    else if ("schedule" in c && !out.includes(c.schedule)) out.push(c.schedule);
  }
  return out;
}

export function evalCondition(
  c: Condition,
  vars: Record<string, unknown>,
  now: Date,
  schedules: Record<string, Schedule>,
  forced: Record<string, ScheduleState> = {},
): boolean {
  if ("all" in c) return c.all.every((x) => evalCondition(x, vars, now, schedules, forced));
  if ("any" in c) return c.any.some((x) => evalCondition(x, vars, now, schedules, forced));
  if ("not" in c) return !evalCondition(c.not, vars, now, schedules, forced);
  if ("schedule" in c) {
    if (forced[c.schedule]) return stateMatches(forced[c.schedule]!, c.is);
    const s = schedules[c.schedule];
    // An undefined schedule counts as closed (the validator reports it).
    return stateMatches(s ? scheduleState(s, now) : "closed", c.is);
  }
  const v = lookup(vars, c.var);
  switch (c.op) {
    case "exists":
      return v !== undefined && v !== null && v !== "";
    case "not_exists":
      return v === undefined || v === null || v === "";
    case "eq":
      return v !== undefined && String(v) === String(c.value);
    case "neq":
      return v === undefined || String(v) !== String(c.value);
    case "in":
      return Array.isArray(c.value) && v !== undefined && c.value.map(String).includes(String(v));
    case "gt":
      return Number(v) > Number(c.value);
    case "lt":
      return Number(v) < Number(c.value);
    case "matches":
      return v !== undefined && new RegExp(String(c.value)).test(String(v));
  }
}

export { isOpen };

// ---------------- stored test cases and coverage ----------------

export interface TestResult {
  name: string;
  ok: boolean;
  failures: string[];
  result: SimResult;
}

export interface Coverage {
  edges_total: number;
  edges_covered: number;
  percent: number;
  uncovered_edges: Edge[];
  uncovered_nodes: string[];
}

export interface TestRun {
  passed: number;
  failed: number;
  results: TestResult[];
  coverage: Coverage;
}

export function runTest(flow: Flow, t: FlowTest): TestResult {
  const result = simulate(flow, t.scenario);
  const failures: string[] = [];
  const e = t.expect ?? {};
  if (e.outcome && result.outcome !== e.outcome) failures.push(`expected outcome ${e.outcome}, got ${result.outcome}${result.error ? ` (${result.error})` : ""}`);
  if (e.end_node && result.end_node !== e.end_node) failures.push(`expected to end at "${e.end_node}", ended at "${result.end_node}"`);
  if (e.target && result.target !== e.target) failures.push(`expected target ${e.target}, got ${result.target ?? "none"}`);
  for (const v of e.visits ?? []) if (!result.visited_nodes.includes(v)) failures.push(`expected to visit "${v}"`);
  if (result.outcome === "error" && !e.outcome) failures.push(result.error ?? "simulation error");
  return { name: t.name, ok: failures.length === 0, failures, result };
}

export function runTests(flow: Flow, tests: FlowTest[] = flow.tests ?? []): TestRun {
  const results = tests.map((t) => runTest(flow, t));
  return {
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    coverage: coverage(flow, results.map((r) => r.result)),
  };
}

export function coverage(flow: Flow, runs: SimResult[]): Coverage {
  const edges = allEdges(flow);
  const hit = new Set(runs.flatMap((r) => r.visited_edges));
  const visited = new Set(runs.flatMap((r) => r.visited_nodes));
  const uncovered = edges.filter((e) => !hit.has(edgeKey(e)));
  const covered = edges.length - uncovered.length;
  return {
    edges_total: edges.length,
    edges_covered: covered,
    percent: edges.length ? Math.round((covered / edges.length) * 1000) / 10 : 100,
    uncovered_edges: uncovered,
    uncovered_nodes: flow.nodes.map((n) => n.id).filter((id) => !visited.has(id)),
  };
}
