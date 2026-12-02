// Structural diff between two flow versions ("+1 node, 2 edges changed").
// Canvas positions (ui) are ignored, so moving boxes around is not a change.

import { allEdges, edgeKey } from "./graph.js";
import type { Edge, Flow, FlowNode } from "./types.js";

export interface FlowDiff {
  nodes_added: string[];
  nodes_removed: string[];
  nodes_changed: Array<{ id: string; fields: string[] }>;
  edges_added: Edge[];
  edges_removed: Edge[];
  settings_changed: string[];
  summary: string;
}

const strip = (n: FlowNode) => {
  const { ui: _ui, ...rest } = n;
  return rest as Record<string, unknown>;
};
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  ) ?? "undefined";

export function diffFlows(from: Flow, to: Flow): FlowDiff {
  const a = new Map(from.nodes.map((n) => [n.id, n]));
  const b = new Map(to.nodes.map((n) => [n.id, n]));
  const nodes_added = [...b.keys()].filter((id) => !a.has(id));
  const nodes_removed = [...a.keys()].filter((id) => !b.has(id));
  const nodes_changed: FlowDiff["nodes_changed"] = [];
  for (const [id, na] of a) {
    const nb = b.get(id);
    if (!nb) continue;
    const sa = strip(na);
    const sb = strip(nb);
    const fields = [...new Set([...Object.keys(sa), ...Object.keys(sb)])].filter((k) => stable(sa[k]) !== stable(sb[k])).sort();
    if (fields.length) nodes_changed.push({ id, fields });
  }
  const ea = new Map(allEdges(from).map((e) => [edgeKey(e), e]));
  const eb = new Map(allEdges(to).map((e) => [edgeKey(e), e]));
  const edges_added = [...eb].filter(([k]) => !ea.has(k)).map(([, e]) => e);
  const edges_removed = [...ea].filter(([k]) => !eb.has(k)).map(([, e]) => e);
  const settings_changed = ["name", "description", "languages", "default_language", "start", "emergency", "schedules", "variables", "tests"].filter(
    (k) => stable((from as unknown as Record<string, unknown>)[k]) !== stable((to as unknown as Record<string, unknown>)[k]),
  );

  const parts: string[] = [];
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (nodes_added.length) parts.push(`+${plural(nodes_added.length, "node")}`);
  if (nodes_removed.length) parts.push(`-${plural(nodes_removed.length, "node")}`);
  if (nodes_changed.length) parts.push(`${plural(nodes_changed.length, "node")} changed`);
  const edgeChanges = edges_added.length + edges_removed.length;
  if (edgeChanges) parts.push(`${plural(edgeChanges, "edge")} changed`);
  if (settings_changed.length) parts.push(`settings changed: ${settings_changed.join(", ")}`);
  return {
    nodes_added,
    nodes_removed,
    nodes_changed,
    edges_added,
    edges_removed,
    settings_changed,
    summary: parts.length ? parts.join(", ") : "no changes",
  };
}
