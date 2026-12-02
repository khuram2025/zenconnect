export type Severity = "error" | "warning";

/**
 * One validator finding. Errors block publishing; warnings are shown in the
 * builder but do not block. `path` is a JSON path into the flow
 * (e.g. "nodes[3].on_failure"); `node_id` lets the builder highlight the node.
 */
export interface Issue {
  severity: Severity;
  code: string;
  message: string;
  path?: string;
  node_id?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: number;
  warnings: number;
  issues: Issue[];
}

export function summarize(issues: Issue[]): ValidationResult {
  const errors = issues.filter((i) => i.severity === "error").length;
  return { ok: errors === 0, errors, warnings: issues.length - errors, issues };
}
