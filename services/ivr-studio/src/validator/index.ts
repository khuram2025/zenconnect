// The publish gate. A flow with any error cannot be published.
//
// Checks (plan: "a static verifier blocks dead ends, infinite loops, missing
// timeout or error paths, a missing emergency bypass and any payment path that
// is not PCI-masked"):
//   dead_end            a port is missing or points at a node that does not exist
//   no_exit             a reachable node can never reach hangup/route/transfer
//   infinite_loop       a cycle with no exit, or one that never waits for the caller
//   missing_emergency   no emergency bypass, or one that misses the country pack
//   pci_*               sensitive digits spoken back, sent to AI, or put in URLs
//   missing_translation a prompt lacks one of the flow's languages
// plus range checks on every timeout and attempt count (structure.ts).

import {
  BUILTIN_VARS,
  edgesOf,
  isExit,
  nodeMap,
  promptTexts,
  referencedVars,
  stronglyConnected,
  waitsForCaller,
} from "../flow/graph.js";
import type { Condition, Flow, FlowNode, Prompt } from "../flow/types.js";
import { summarize, type Issue, type ValidationResult } from "./issues.js";
import { checkStructure } from "./structure.js";

export type { Issue, ValidationResult } from "./issues.js";

/** Optional knowledge of the tenant's configuration, to catch typos in names. */
export interface ValidationContext {
  queues?: string[];
  extensions?: string[];
  agents?: string[];
  /** Emergency numbers required by the tenant's country rules pack. */
  emergency_numbers?: string[];
}

export function validateFlow(input: unknown, ctx: ValidationContext = {}): ValidationResult {
  const issues = checkStructure(input);
  // Graph checks need objects with valid ids and types; stop if those are broken.
  const fatal = issues.some(
    (i) => i.path === "" || (i.path === "nodes" && i.code === "invalid_type") || /^nodes\[\d+\](\.id|\.type)?$/.test(i.path ?? ""),
  );
  if (!fatal) {
    try {
      issues.push(...checkGraph(input as Flow, ctx));
    } catch {
      // A malformed field the structure pass already reported; graph checks resume once it is fixed.
      if (!issues.some((i) => i.severity === "error")) throw new Error("validator failed on a structurally valid flow");
      issues.push({ severity: "warning", code: "graph_checks_skipped", message: "Fix the errors above to run the loop, dead-end and emergency checks." });
    }
  }
  return summarize(dedupe(issues));
}

function dedupe(issues: Issue[]): Issue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = `${i.code}|${i.path}|${i.node_id}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function checkGraph(flow: Flow, ctx: ValidationContext): Issue[] {
  const issues: Issue[] = [];
  const add = (severity: Issue["severity"], code: string, message: string, node_id?: string, path?: string) =>
    issues.push({ severity, code, message, ...(node_id ? { node_id } : {}), ...(path ? { path } : {}) });

  const nodes = nodeMap(flow);
  const indexOf = new Map(flow.nodes.map((n, i) => [n.id, i]));
  const p = (id: string) => `nodes[${indexOf.get(id)}]`;

  // ---- start and dangling references (dead ends) ----
  if (typeof flow.start === "string" && !nodes.has(flow.start))
    add("error", "dead_end", `start points at "${flow.start}", which does not exist.`, undefined, "start");

  const succ = new Map<string, string[]>();
  for (const n of nodes.values()) {
    const targets: string[] = [];
    for (const e of edgesOf(n)) {
      if (!nodes.has(e.to)) add("error", "dead_end", `"${n.id}" ${e.port} goes to "${e.to}", which does not exist.`, n.id, `${p(n.id)}`);
      else targets.push(e.to);
    }
    succ.set(n.id, targets);
  }
  const next = (id: string) => succ.get(id) ?? [];

  // ---- reachability ----
  const reachable = new Set<string>();
  if (nodes.has(flow.start)) {
    const q = [flow.start];
    reachable.add(flow.start);
    while (q.length) for (const t of next(q.shift()!)) if (!reachable.has(t)) (reachable.add(t), q.push(t));
  }
  for (const id of nodes.keys())
    if (!reachable.has(id) && nodes.has(flow.start)) add("warning", "unreachable_node", `"${id}" can never be reached from the start.`, id, p(id));

  // ---- every reachable node must be able to leave the flow ----
  const pred = new Map<string, string[]>();
  for (const [from, tos] of succ) for (const to of tos) pred.set(to, [...(pred.get(to) ?? []), from]);
  const canExit = new Set<string>();
  const q = [...nodes.values()].filter(isExit).map((n) => n.id);
  q.forEach((id) => canExit.add(id));
  while (q.length) for (const f of pred.get(q.shift()!) ?? []) if (!canExit.has(f)) (canExit.add(f), q.push(f));

  const sccs = stronglyConnected([...nodes.keys()], next);
  const sccOf = new Map<string, string[]>();
  for (const c of sccs) for (const id of c) sccOf.set(id, c);
  const isCycle = (c: string[]) => c.length > 1 || next(c[0]!).includes(c[0]!);

  const reportedScc = new Set<string[]>();
  for (const id of reachable) {
    if (canExit.has(id)) continue;
    const c = sccOf.get(id)!;
    if (isCycle(c)) {
      if (reportedScc.has(c)) continue;
      reportedScc.add(c);
      add("error", "infinite_loop", `Loop ${fmtLoop(c)} has no way out: no path from it reaches a hangup, route or transfer.`, c[0], p(c[0]!));
    } else {
      add("error", "no_exit", `From "${id}" the call can never end: no path reaches a hangup, route or transfer.`, id, p(id));
    }
  }

  // ---- loops that never wait for the caller would spin forever ----
  for (const c of sccs) {
    if (!isCycle(c) || reportedScc.has(c) || !c.some((id) => reachable.has(id))) continue;
    if (!c.some((id) => waitsForCaller(nodes.get(id)!)))
      add("error", "infinite_loop", `Loop ${fmtLoop(c)} never waits for the caller, so it could repeat forever. Put a menu or AI agent in the loop, or end it.`, c[0], p(c[0]!));
  }

  // ---- answer before media ----
  if (nodes.has(flow.start)) {
    const seen = new Set<string>([flow.start]);
    const bq = [flow.start];
    while (bq.length) {
      const id = bq.shift()!;
      const n = nodes.get(id)!;
      if (n.type === "answer") continue;
      if (n.type === "play" || n.type === "collect_dtmf" || n.type === "ai_agent") {
        add("warning", "not_answered", `"${id}" plays audio before the call is answered. Add an answer node first.`, id, p(id));
        continue;
      }
      for (const t of next(id)) if (!seen.has(t)) (seen.add(t), bq.push(t));
    }
  }

  checkEmergency(flow, ctx, nodes, add, p);
  checkLanguages(flow, nodes, add, p);
  checkVariables(flow, nodes, add, p);
  checkReferences(flow, ctx, nodes, add, p);
  return issues;
}

type AddFn = (severity: Issue["severity"], code: string, message: string, node_id?: string, path?: string) => void;
type NodeMap = Map<string, FlowNode>;
type PathFn = (id: string) => string;

function fmtLoop(c: string[]): string {
  const ids = c.slice(0, 5).map((s) => `"${s}"`).join(" → ");
  return c.length > 5 ? `${ids} → … (${c.length} nodes)` : ids;
}

function checkEmergency(flow: Flow, ctx: ValidationContext, nodes: NodeMap, add: AddFn, p: PathFn) {
  const e = flow.emergency;
  if (!e) {
    add("error", "missing_emergency", "The flow has no emergency bypass. Add emergency.numbers and emergency.destination (from the country rules pack).", undefined, "emergency");
    return;
  }
  if (!Array.isArray(e.numbers) || e.numbers.length === 0)
    add("error", "missing_emergency", "emergency.numbers is empty, so emergency calls would go through the IVR.", undefined, "emergency.numbers");
  if (typeof e.destination === "string" && !/^\+?[0-9]{2,15}$/.test(e.destination) && !/^sips?:\S+$/.test(e.destination))
    add("error", "missing_emergency", "emergency.destination must be a dialable number or sip: URI.", undefined, "emergency.destination");
  for (const req of ctx.emergency_numbers ?? [])
    if (!e.numbers?.includes(req))
      add("error", "missing_emergency", `Emergency number ${req} required by the country pack is not bypassed.`, undefined, "emergency.numbers");

  // A short menu would swallow the first digit of "911"/"112"/"999". One warning for the whole flow.
  const clashes: string[] = [];
  let firstNode: string | undefined;
  for (const n of nodes.values()) {
    if (n.type !== "collect_dtmf" || n.mode !== "menu") continue;
    for (const num of e.numbers ?? []) {
      if (n.max_digits >= num.length) continue;
      const clash = Object.keys(n.options ?? {}).find((k) => num.startsWith(k));
      if (clash) {
        clashes.push(`"${n.id}" option ${clash} (${num})`);
        firstNode ??= n.id;
      }
    }
  }
  if (clashes.length)
    add("warning", "emergency_prefix", `Some menu options are the first digit of an emergency number: ${clashes.slice(0, 4).join(", ")}${clashes.length > 4 ? ` and ${clashes.length - 4} more` : ""}. The runtime waits briefly for more digits after these keys so emergency numbers still get through, which delays those options slightly.`, firstNode, firstNode ? p(firstNode) : undefined);
}

function checkLanguages(flow: Flow, nodes: NodeMap, add: AddFn, p: PathFn) {
  const langs = Array.isArray(flow.languages) ? flow.languages : [];
  const check = (prompt: Prompt | undefined, id: string, field: string) => {
    if (!prompt) return;
    for (const l of langs)
      if (!prompt.say?.[l] && !prompt.audio?.[l])
        add("error", "missing_translation", `"${id}" ${field} has no ${l} text or audio; callers using ${l} would hear silence.`, id, `${p(id)}.${field}`);
  };
  for (const n of nodes.values()) {
    if (n.type === "play") check(n.prompt, n.id, "prompt");
    if (n.type === "collect_dtmf") {
      check(n.prompt, n.id, "prompt");
      check(n.retry_prompt, n.id, "retry_prompt");
      check(n.no_input_prompt, n.id, "no_input_prompt");
      check(n.invalid_prompt, n.id, "invalid_prompt");
      for (const [k, o] of Object.entries(n.options ?? {}))
        if (o.set?.language && !langs.includes(o.set.language))
          add("error", "invalid_value", `Option "${k}" switches to language "${o.set.language}", which is not in the flow's languages.`, n.id, `${p(n.id)}.options.${k}`);
    }
    if (n.type === "ai_agent" && n.language && n.language !== "caller" && !langs.includes(n.language))
      add("warning", "invalid_value", `AI agent "${n.id}" speaks ${n.language}, which is not one of the flow's languages.`, n.id, `${p(n.id)}.language`);
  }
}

function conditionVars(c: Condition, out: string[]) {
  if ("all" in c) c.all.forEach((x) => conditionVars(x, out));
  else if ("any" in c) c.any.forEach((x) => conditionVars(x, out));
  else if ("not" in c) conditionVars(c.not, out);
  else if ("var" in c) out.push(c.var.split(".")[0]!);
}

function conditionSchedules(c: Condition, out: string[]) {
  if ("all" in c) c.all.forEach((x) => conditionSchedules(x, out));
  else if ("any" in c) c.any.forEach((x) => conditionSchedules(x, out));
  else if ("not" in c) conditionSchedules(c.not, out);
  else if ("schedule" in c) out.push(c.schedule);
}

function checkVariables(flow: Flow, nodes: NodeMap, add: AddFn, p: PathFn) {
  const defined = new Set<string>(BUILTIN_VARS);
  const sensitive = new Set<string>();
  for (const [k, v] of Object.entries(flow.variables ?? {})) {
    defined.add(k);
    if (v?.sensitive) sensitive.add(k);
  }
  for (const n of nodes.values()) {
    if (n.type === "collect_dtmf") {
      if (n.save_as) defined.add(n.save_as);
      if (n.save_as && n.sensitive) sensitive.add(n.save_as);
      for (const o of Object.values(n.options ?? {})) for (const k of Object.keys(o.set ?? {})) defined.add(k);
    }
    if (n.type === "http_tool" && n.save_as) defined.add(n.save_as);
    if (n.type === "ai_agent") for (const v of n.outputs ?? []) defined.add(v);
  }

  const refsIn = (s: unknown) => referencedVars(typeof s === "string" ? s : JSON.stringify(s ?? ""));
  for (const n of nodes.values()) {
    const uses: Array<{ v: string; where: string }> = [];
    const spoken: string[] = [];
    if (n.type === "play" || n.type === "collect_dtmf") {
      for (const t of [...promptTexts(n.prompt), ...(n.type === "collect_dtmf" ? [...promptTexts(n.retry_prompt), ...promptTexts(n.no_input_prompt), ...promptTexts(n.invalid_prompt)] : [])])
        for (const v of referencedVars(t)) (uses.push({ v, where: "prompt" }), spoken.push(v));
    }
    if (n.type === "condition") {
      const vs: string[] = [];
      n.branches.forEach((b) => conditionVars(b.when, vs));
      vs.forEach((v) => uses.push({ v, where: "condition" }));
    }
    if (n.type === "http_tool") {
      for (const v of refsIn(n.url)) {
        uses.push({ v, where: "url" });
        if (sensitive.has(v))
          add("error", "pci_sensitive_in_url", `"${n.id}" puts sensitive variable "${v}" in the URL, where proxies and logs keep it. Send it in the body over https.`, n.id, `${p(n.id)}.url`);
      }
      const bodyVars = [...refsIn(n.body), ...refsIn(n.headers)];
      bodyVars.forEach((v) => uses.push({ v, where: "request" }));
      if (bodyVars.some((v) => sensitive.has(v)) && !n.url.startsWith("https://"))
        add("error", "pci_insecure_transport", `"${n.id}" sends sensitive data over plain http. Use https.`, n.id, `${p(n.id)}.url`);
    }
    if (n.type === "ai_agent") {
      const vs = [...(n.inputs ?? []), ...refsIn(n.instructions)];
      vs.forEach((v) => uses.push({ v, where: "agent" }));
      for (const v of vs)
        if (sensitive.has(v))
          add("error", "pci_sensitive_to_ai", `AI agent "${n.id}" would receive sensitive variable "${v}". Card numbers, CVVs and PINs must never reach a model.`, n.id, p(n.id));
    }
    for (const v of spoken)
      if (sensitive.has(v))
        add("error", "pci_sensitive_spoken", `"${n.id}" reads sensitive variable "${v}" back to the caller. Mask it instead.`, n.id, `${p(n.id)}.prompt`);
    for (const { v, where } of uses)
      if (!defined.has(v))
        add("warning", "undefined_variable", `"${n.id}" uses {{${v}}} in its ${where}, but nothing sets it.`, n.id, p(n.id));
  }

  // Sensitive collection must not be echoed through retry prompts or saved by menus.
  for (const n of nodes.values())
    if (n.type === "collect_dtmf" && n.sensitive && n.mode === "menu")
      add("warning", "pci_sensitive_menu", `Menu "${n.id}" is marked sensitive; only input nodes collect card data.`, n.id, p(n.id));
}

function checkReferences(flow: Flow, ctx: ValidationContext, nodes: NodeMap, add: AddFn, p: PathFn) {
  const schedules = new Set(Object.keys(flow.schedules ?? {}));
  for (const n of nodes.values()) {
    if (n.type === "condition") {
      const names: string[] = [];
      n.branches.forEach((b) => conditionSchedules(b.when, names));
      for (const s of names)
        if (!schedules.has(s)) add("error", "unknown_schedule", `"${n.id}" checks schedule "${s}", which the flow does not define.`, n.id, p(n.id));
    }
    if (n.type === "route" && n.target) {
      if (n.target.kind === "queue" && ctx.queues && !ctx.queues.includes(n.target.queue))
        add("warning", "unknown_queue", `"${n.id}" routes to queue "${n.target.queue}", which does not exist yet.`, n.id, `${p(n.id)}.target`);
      if ((n.target.kind === "extension" || n.target.kind === "voicemail") && ctx.extensions && !ctx.extensions.includes(n.target.extension))
        add("warning", "unknown_extension", `"${n.id}" routes to extension ${n.target.extension}, which does not exist.`, n.id, `${p(n.id)}.target`);
    }
    if (n.type === "ai_agent" && ctx.agents && !ctx.agents.includes(n.agent))
      add("warning", "unknown_agent", `"${n.id}" uses agent profile "${n.agent}", which does not exist yet.`, n.id, `${p(n.id)}.agent`);
  }
  (flow.tests ?? []).forEach((t, i) => {
    for (const id of [t.expect?.end_node, ...(t.expect?.visits ?? [])])
      if (id && !nodes.has(id)) add("warning", "test_unknown_node", `Test "${t.name}" expects node "${id}", which does not exist.`, undefined, `tests[${i}].expect`);
  });
}
