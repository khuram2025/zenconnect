import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, del, errorText, post } from "@/lib/api";
import { svc } from "@/lib/svc";
import { registryKey } from "@/lib/aiAgentRegistry";

/**
 * AI platform (build plan P2-18 evaluations, P2-19 usage and budgets; ADR 0028, migration 095).
 * Evaluations live in web-admin (server/src/routes/ai-evals.ts); usage and budgets in the AI gateway.
 */

// --- evaluations ----------------------------------------------------------------------------------------

export interface EvalExpect {
  outcome?: string; contained?: boolean; tools?: string[]; no_tools?: string[]; says?: string[]; not_says?: string[];
}

export interface EvalCase {
  id: string; name: string; language: string; turns: string[]; expect: EvalExpect; caller_verified: boolean; enabled: boolean;
}

export type EvalCaseInput = Omit<EvalCase, "id">;

export interface EvalRun {
  id: string; version: number; trigger: "change" | "publish" | "manual" | "nightly" | "baseline";
  status: "queued" | "running" | "done" | "error"; cases_total: number; cases_passed: number; contained: number;
  task_success_pct: number | null; containment_pct: number | null; cost_per_conversation_usd: number | null; total_cost_usd: number | null;
  baseline_version: number | null; baseline_success_pct: number | null; regression: boolean; error: string | null;
  created_at: string; started_at: string | null; finished_at: string | null;
}

export interface EvalCheck { check: string; ok: boolean; detail: string }
export interface EvalCaseResult {
  case_id: string; name: string; language: string; passed: boolean; contained: boolean; checks: EvalCheck[]; tools: string[];
  outcome: string | null; flow_outcome: string | null; handoff_reason: string | null; cost_usd: number | null; turns: number;
  transcript: Array<{ role: string; text: string }>; error?: string;
}

export interface EvalRuns {
  items: EvalRun[]; suite_hash: string; cases: number; draft_version: number | null; published_version: number | null;
  available: boolean; regression_points: number;
}

const agentBase = (tid: string, aid: string) => `/tenants/${tid}/ai-agents/${encodeURIComponent(aid)}`;
export const evalKey = (tid: string, aid: string) => ["ai-evals", tid, aid] as const;

export function useEvalCases(tid: string, aid: string) {
  return useQuery({
    queryKey: [...evalKey(tid, aid), "cases"],
    queryFn: () => api<{ items: EvalCase[]; suite_hash: string; max: number }>(`${agentBase(tid, aid)}/eval-cases`),
    enabled: !!aid,
    retry: false,
  });
}

/** Runs of an agent; polls while one is queued or running. */
export function useEvalRuns(tid: string, aid: string) {
  return useQuery({
    queryKey: [...evalKey(tid, aid), "runs"],
    queryFn: () => api<EvalRuns>(`${agentBase(tid, aid)}/eval-runs`),
    enabled: !!aid,
    retry: false,
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.status === "queued" || r.status === "running") ? 1500 : false),
  });
}

export function useEvalRun(tid: string, aid: string, rid: string | null) {
  return useQuery({
    queryKey: [...evalKey(tid, aid), "run", rid],
    queryFn: () => api<EvalRun & { results: EvalCaseResult[] }>(`${agentBase(tid, aid)}/eval-runs/${rid}`),
    enabled: !!rid,
  });
}

export function useEvalActions(tid: string, aid: string) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: evalKey(tid, aid) });
    void qc.invalidateQueries({ queryKey: registryKey(tid) });
  };
  const onError = (e: unknown) => toast.error(errorText(e));
  const saveCase = useMutation({
    mutationFn: (a: { id?: string; input: EvalCaseInput }) => (a.id
      ? api<EvalCase>(`${agentBase(tid, aid)}/eval-cases/${a.id}`, { method: "PUT", body: a.input })
      : post<EvalCase>(`${agentBase(tid, aid)}/eval-cases`, a.input)),
    onSuccess: () => { toast.success("Case saved. The evaluation runs again"); refresh(); },
  });
  const removeCase = useMutation({
    mutationFn: (id: string) => del(`${agentBase(tid, aid)}/eval-cases/${id}`),
    onSuccess: () => { toast.success("Case removed"); refresh(); },
    onError,
  });
  const starter = useMutation({
    mutationFn: () => post<{ items: EvalCase[] }>(`${agentBase(tid, aid)}/eval-cases/starter`),
    onSuccess: refresh,
    onError,
  });
  const run = useMutation({
    mutationFn: (version?: number) => post<{ run_id: string }>(`${agentBase(tid, aid)}/eval-runs`, version ? { version } : {}),
    onSuccess: () => { toast.success("Evaluation started"); refresh(); },
    onError,
  });
  return { saveCase, removeCase, starter, run };
}

export const TRIGGER_LABEL: Record<EvalRun["trigger"], string> = {
  change: "After a change", publish: "Before publishing", manual: "Run by hand", nightly: "Nightly", baseline: "Live version, for comparison",
};

/** What a publish needs, from the latest runs: ok, run first, running, or blocked by a regression. */
export function gateOf(runs: EvalRuns | undefined, version: number | null): { state: "none" | "ok" | "running" | "missing" | "regression" | "unavailable"; run?: EvalRun } {
  if (!runs || version === null) return { state: "none" };
  if (!runs.cases) return { state: "none" };
  const mine = runs.items.filter((r) => r.version === version && r.trigger !== "baseline");
  const open = mine.find((r) => r.status === "queued" || r.status === "running");
  if (open) return { state: "running", run: open };
  const done = mine.find((r) => r.status === "done");
  if (!done) return { state: runs.available ? "missing" : "unavailable" };
  return { state: done.regression ? "regression" : "ok", run: done };
}

// --- usage and budgets ----------------------------------------------------------------------------------

export interface BudgetState {
  scope: "company" | "agent" | "feature"; scope_id: string; daily_usd: number; action: "stop" | "warn"; warn_pct: number; note?: string;
  spent_usd: number; state: "ok" | "warning" | "reached"; stopped: boolean;
}

export interface AiUsage {
  month: string; cost_usd: number; input_tokens: number; output_tokens: number; requests: number; monthly_budget_usd: number; durable: boolean;
  today: { day: string; cost_usd: number; by_agent: Record<string, number>; by_feature: Record<string, number>; resets_at: string };
  budgets: BudgetState[];
}

export interface UsageLine {
  day?: string; agent_id?: string; feature?: string; route?: string; provider?: string; model?: string;
  requests: number; unpriced_requests: number; input_tokens: number; output_tokens: number; cost_usd: number;
}

export interface Budgets {
  budgets: BudgetState[]; can_edit: boolean; durable: boolean; resets_at: string; features: Array<{ id: string; label: string }>;
}

export const usageKey = (tid: string) => ["ai-usage", tid] as const;

export function useAiUsage(tid: string) {
  return useQuery({
    queryKey: [...usageKey(tid), "now"],
    queryFn: () => svc<AiUsage>("ai-gateway", `tenants/${tid}/ai/usage`),
    retry: false,
    refetchInterval: 30_000,
  });
}

export function useUsageReport(tid: string, group: "day" | "agent" | "feature" | "model", from: string, to: string) {
  return useQuery({
    queryKey: [...usageKey(tid), "report", group, from, to],
    queryFn: () => svc<{ items: UsageLine[]; total: UsageLine; from: string; to: string }>("ai-gateway",
      `tenants/${tid}/ai/usage/report?group=${group}&from=${from}&to=${to}`),
    retry: false,
  });
}

export function useBudgets(tid: string) {
  return useQuery({
    queryKey: [...usageKey(tid), "budgets"],
    queryFn: () => svc<Budgets>("ai-gateway", `tenants/${tid}/ai/budgets`),
    retry: false,
  });
}

export function useSaveBudgets(tid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (budgets: Array<Pick<BudgetState, "scope" | "scope_id" | "daily_usd" | "action" | "warn_pct" | "note">>) =>
      svc<Budgets>("ai-gateway", `tenants/${tid}/ai/budgets`, { method: "PUT", body: { budgets } }),
    onSuccess: () => { toast.success("Budgets saved. They apply within a few seconds"); void qc.invalidateQueries({ queryKey: usageKey(tid) }); },
  });
}

/** $1.23, or $0.0042 for small amounts, so test spend is not shown as $0.00. */
export function money(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  if (v !== 0 && Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const pct = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${Number.isInteger(v) ? v : v.toFixed(1)}%`);
