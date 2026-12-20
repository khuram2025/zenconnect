import type { Edge, Flow, FlowNode, Prompt } from "./types.js";

/** Every outgoing edge of a node, with the port it leaves through. */
export function edgesOf(node: FlowNode): Edge[] {
  const out: Edge[] = [];
  const add = (port: string, to: unknown) => {
    if (typeof to === "string" && to !== "") out.push({ from: node.id, to, port });
  };
  switch (node.type) {
    case "answer":
    case "play":
      add("next", node.next);
      break;
    case "collect_dtmf":
      for (const [digits, opt] of Object.entries(node.options ?? {})) add(`option:${digits}`, opt?.next);
      add("next", node.next);
      add("on_failure", node.on_failure);
      add("on_no_input", node.on_no_input);
      add("on_invalid", node.on_invalid);
      add("on_timeout", node.on_timeout);
      add("direct_dial_failure", node.direct_dial?.on_failure);
      break;
    case "condition":
      (node.branches ?? []).forEach((b, i) => add(`branch:${i}`, b?.next));
      add("else", node.else);
      break;
    case "route":
    case "transfer":
      add("on_failure", node.on_failure);
      break;
    case "ai_agent":
      for (const [name, to] of Object.entries(node.outcomes ?? {})) add(`outcome:${name}`, to);
      add("on_error", node.on_error);
      break;
    case "http_tool":
      add("next", node.next);
      add("on_error", node.on_error);
      break;
    case "hangup":
      break;
  }
  return out;
}

export function allEdges(flow: Flow): Edge[] {
  return flow.nodes.flatMap(edgesOf);
}

export const edgeKey = (e: Edge) => `${e.from}|${e.port}|${e.to}`;

/** Nodes where a call can leave the flow: hangup, or a successful route/transfer. */
export function isExit(node: FlowNode): boolean {
  return node.type === "hangup" || node.type === "route" || node.type === "transfer";
}

/** Nodes where the caller (not the flow) decides what happens next. */
export function waitsForCaller(node: FlowNode): boolean {
  return node.type === "collect_dtmf" || node.type === "ai_agent";
}

export function nodeMap(flow: Flow): Map<string, FlowNode> {
  const m = new Map<string, FlowNode>();
  for (const n of flow.nodes) if (n && typeof n.id === "string" && !m.has(n.id)) m.set(n.id, n);
  return m;
}

/** Tarjan's strongly connected components over the node graph. */
export function stronglyConnected(ids: string[], succ: (id: string) => string[]): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];

  // Iterative to survive large flows without blowing the call stack.
  for (const root of ids) {
    if (idx.has(root)) continue;
    const work: Array<{ v: string; it: number; succs: string[] }> = [];
    const visit = (v: string) => {
      idx.set(v, index);
      low.set(v, index);
      index++;
      stack.push(v);
      onStack.add(v);
      work.push({ v, it: 0, succs: succ(v) });
    };
    visit(root);
    while (work.length) {
      const top = work[work.length - 1]!;
      if (top.it < top.succs.length) {
        const w = top.succs[top.it++]!;
        if (!idx.has(w)) visit(w);
        else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, idx.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1]!;
        low.set(parent.v, Math.min(low.get(parent.v)!, low.get(top.v)!));
      }
      if (low.get(top.v) === idx.get(top.v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.v);
        out.push(comp);
      }
    }
  }
  return out;
}

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)*)\s*\}\}/g;

/** Variable names referenced as {{name}} or {{name.field}} (returns the root name). */
export function referencedVars(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(VAR_RE)) out.push(m[1]!.split(".")[0]!);
  return out;
}

export function promptTexts(p: Prompt | undefined): string[] {
  if (!p) return [];
  return [...Object.values(p.say ?? {}), ...Object.values(p.audio ?? {})].filter((s) => typeof s === "string");
}

/** Replace {{var}} / {{var.field}} from a variable bag; unknown names become "". */
export function renderTemplate(text: string, vars: Record<string, unknown>): string {
  return text.replace(VAR_RE, (_, path: string) => {
    let cur: unknown = vars;
    for (const part of path.split(".")) {
      if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[part];
      } else return "";
    }
    return cur === undefined || cur === null ? "" : typeof cur === "object" ? JSON.stringify(cur) : String(cur);
  });
}

/** Built-in variables the runtime always provides. */
export const BUILTIN_VARS = ["caller_number", "called_number", "language", "call_id", "tenant_id"];
