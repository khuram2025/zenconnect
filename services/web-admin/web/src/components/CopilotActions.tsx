import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Clock, Loader2, Play, ShieldAlert, Wand2, X } from "lucide-react";
import { toast } from "sonner";
import type { Envelope } from "@server/events/types";
import { svc, useServiceAvailable } from "@/lib/svc";
import { useNow } from "@/lib/live";
import { ApiError, errorText } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/cn";

/**
 * Copilot actions on the agent desktop (build plan P2-11). The copilot proposes actions from the company's action
 * catalogue (conv-intel reads it from integrations); the agent reviews the fields and presses Run. conv-intel asks
 * the AI gateway whether this agent and the copilot may run it (company permissions, customer agreement, approver
 * roles), runs it with a single-use grant, records and audits it with the agent's name, and the result appears as a
 * chip in the transcript. A failed or refused run says why; nothing is changed. An action the company reserves for a
 * supervisor is sent to one (the approvals card on the wallboard and Integrations); it runs for the agent when they
 * approve, and the agent sees it waiting with the time left.
 */

interface JsonSchema { type?: string; enum?: Array<string | number>; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; pattern?: string; format?: string; description?: string }
export interface CatalogueAction { name: string; description: string; input_schema: { required?: string[]; properties?: Record<string, JsonSchema> }; kind: "read" | "write"; risk: string; reversible: boolean; default_effect: string }
export interface ActionProposal { id: string; title: string; text: string; source: string; created_at: string; action: { tool: string; arguments: Record<string, unknown> } }
export interface ActionRun {
  id: string; suggestion_id: string | null; tool: string; status: "succeeded" | "failed" | "refused" | "needs_approval" | "needs_confirmation";
  reason: string | null; summary: string; run_id: string | null; by: string; created_at: string; customer_confirmed: boolean;
  approval_id?: string | null; approved_by?: string | null;
  /** Set when the run was sent to a supervisor for approval. */
  approval?: CopilotApproval;
}
export interface CopilotApproval {
  id: string; tool: string; status: "pending" | "approved" | "refused" | "expired"; expires_at: string; created_at: string;
  decided_role: string | null; note: string | null; copilot_action_id: string | null;
}
interface ActionsView { available: boolean; note?: string; catalogue: CatalogueAction[]; proposals: ActionProposal[]; runs: ActionRun[]; approvals?: CopilotApproval[] }

export const actionLabel = (name: string) => (name.charAt(0).toUpperCase() + name.slice(1)).replace(/_/g, " ");

/** Loads the call's catalogue, proposals and runs, and reloads when conv-intel says something changed. */
export function useCopilotActions(tid: string, callId: string | undefined, onEvent: (fn: (e: Envelope) => void) => () => void, enabled = true) {
  const up = useServiceAvailable("conv-intel");
  const [view, setView] = useState<ActionsView | null>(null);
  const path = callId ? `tenants/${tid}/conversations/${encodeURIComponent(callId)}/actions` : "";
  const load = useCallback(() => {
    if (!path) return;
    svc<ActionsView>("conv-intel", path).then(setView).catch(() => setView(null));
  }, [path]);
  useEffect(() => {
    setView(null);
    if (!enabled || !up || !path) return;
    load();
    return onEvent((e) => {
      const d = (e.data ?? {}) as Record<string, unknown>;
      if (d.call_id !== callId) return;
      if (e.type === "zc.insight.action_run" || e.type.startsWith("zc.insight.approval_") || (e.type === "zc.insight.suggestion_made" && d.kind === "action")) load();
    });
  }, [enabled, up, path]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = useCallback(async (tool: string, args: Record<string, unknown>, customerConfirmed: boolean, suggestionId?: string) => {
    const r = await svc<ActionRun>("conv-intel", path, { method: "POST", body: { tool, arguments: args, customer_confirmed: customerConfirmed, suggestion_id: suggestionId } });
    setView((v) => (v ? {
      ...v, runs: [...v.runs.filter((x) => x.id !== r.id), r],
      approvals: r.approval ? [...(v.approvals ?? []).filter((x) => x.id !== r.approval!.id), r.approval] : v.approvals,
    } : v));
    return r;
  }, [path]);
  return { view, run, reload: load };
}

const STATUS_TONE: Record<ActionRun["status"], [string, string]> = {
  succeeded: ["border-success/40 bg-success/10", "text-success"],
  failed: ["border-danger/40 bg-danger/10", "text-danger"],
  refused: ["border-danger/40 bg-danger/10", "text-danger"],
  needs_approval: ["border-warning/40 bg-warning/10", "text-warning"],
  needs_confirmation: ["border-warning/40 bg-warning/10", "text-warning"],
};

/** The result chip shown in the transcript. */
export function ActionChip({ run }: { run: ActionRun }) {
  const Icon = run.status === "succeeded" ? Check : run.status === "failed" || run.status === "refused" ? X : ShieldAlert;
  return (
    <div className="flex justify-center" data-testid="action-chip" data-status={run.status}>
      <div className={cn("max-w-[90%] rounded-xl border px-3 py-1.5 text-[12.5px]", STATUS_TONE[run.status][0])}>
        <div className="flex items-center gap-1.5 font-medium text-fg">
          <Icon className={cn("h-3.5 w-3.5 shrink-0", STATUS_TONE[run.status][1])} aria-hidden />
          <span>{run.summary}</span>
        </div>
        {run.reason && run.status !== "succeeded" && <div className="mt-0.5 text-[12px] text-fg/80">{run.reason}</div>}
        {run.approved_by && run.status === "succeeded" && <div className="mt-0.5 text-[12px] text-fg/80">Approved by a supervisor</div>}
      </div>
    </div>
  );
}

/** Proposals and the Run an action button, for the AI assist card (and the narrow-screen strip). */
export function CopilotActionsPanel({ view, run, compact }: {
  view: ActionsView | null;
  run: (tool: string, args: Record<string, unknown>, confirmed: boolean, suggestionId?: string) => Promise<ActionRun>;
  compact?: boolean;
}) {
  const [open, setOpen] = useState<{ action: CatalogueAction | null; proposal?: ActionProposal } | null>(null);
  if (!view) return null;
  if (!view.available) return <p className="text-[12px] text-muted-fg" data-testid="actions-note">{view.note ?? "Actions are not set up on this system."}</p>;
  const done = new Set(view.runs.filter((r) => r.status === "succeeded" && r.suggestion_id).map((r) => r.suggestion_id));
  const open_ = view.proposals.filter((p) => !done.has(p.id));
  const byName = (n: string) => view.catalogue.find((a) => a.name === n) ?? null;
  const waiting = (view.approvals ?? []).filter((a) => a.status === "pending");
  return (
    <div className={cn("space-y-2", compact && "flex flex-wrap items-center gap-2 space-y-0")} data-testid={compact ? "actions-narrow" : "actions-panel"}>
      {waiting.map((a) => <WaitingApproval key={a.id} a={a} compact={compact} />)}
      {open_.map((p) => {
        const act = byName(p.action.tool);
        return compact ? (
          <Button key={p.id} size="sm" variant="secondary" disabled={!act} onClick={() => setOpen({ action: act, proposal: p })}><Wand2 className="h-4 w-4" />{p.title}</Button>
        ) : (
          <div key={p.id} className="rounded-xl border border-primary/30 bg-primary/[0.04] p-3" data-testid="action-proposal">
            <div className="flex items-center gap-2 text-[12.5px] font-semibold"><Wand2 className="h-4 w-4 text-primary" aria-hidden />{p.title}</div>
            <p className="mt-1 text-[12.5px] leading-relaxed text-muted-fg">{p.text}</p>
            <Button size="sm" className="mt-2" disabled={!act} onClick={() => setOpen({ action: act, proposal: p })}><Play className="h-3.5 w-3.5" />Review and run</Button>
          </div>
        );
      })}
      {view.catalogue.length > 0 && (
        <Button size="sm" variant={compact ? "ghost" : "secondary"} className={cn(!compact && "w-full")} onClick={() => setOpen({ action: null })}><Play className="h-3.5 w-3.5" />Run an action</Button>
      )}
      {open && <RunActionDialog catalogue={view.catalogue} initial={open} run={run} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** An action sent to a supervisor, with the time left before it lapses. */
function WaitingApproval({ a, compact }: { a: CopilotApproval; compact?: boolean }) {
  const now = useNow();
  const left = Math.max(0, Math.round((Date.parse(a.expires_at) - now) / 1000));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return (
    <div role="status" data-testid="action-waiting"
      className={cn("flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[12.5px]", compact && "py-1")}>
      <Clock className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
      <span><b className="font-medium">{actionLabel(a.tool)}</b> is waiting for a supervisor<span className="tabular text-fg/80"> · {left > 0 ? `${clock} left` : "lapsing"}</span></span>
    </div>
  );
}

function RunActionDialog({ catalogue, initial, run, onClose }: {
  catalogue: CatalogueAction[];
  initial: { action: CatalogueAction | null; proposal?: ActionProposal };
  run: (tool: string, args: Record<string, unknown>, confirmed: boolean, suggestionId?: string) => Promise<ActionRun>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial.action?.name ?? "");
  const action = catalogue.find((a) => a.name === name) ?? null;
  const fields = useMemo(() => Object.entries(action?.input_schema.properties ?? {}), [action]);
  const required = new Set(action?.input_schema.required ?? []);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(initial.proposal?.action.arguments ?? {})) out[k] = String(v ?? "");
    return out;
  });
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ActionRun | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const needsAgreement = !!action && (action.kind === "write" || action.default_effect === "confirm");

  const pick = (n: string) => { setName(n); setValues({}); setErrors({}); setResult(null); setProblem(""); };
  const submit = async () => {
    if (!action) return;
    const args: Record<string, unknown> = {};
    const errs: Record<string, string> = {};
    for (const [k, s] of fields) {
      const raw = (values[k] ?? "").trim();
      if (!raw) { if (required.has(k)) errs[k] = "Required"; continue; }
      if (s.type === "integer" || s.type === "number") {
        const n = Number(raw);
        if (!Number.isFinite(n) || (s.type === "integer" && !Number.isInteger(n))) { errs[k] = s.type === "integer" ? "A whole number" : "A number"; continue; }
        args[k] = n;
      } else if (s.type === "boolean") args[k] = raw === "true";
      else args[k] = raw;
    }
    setErrors(errs); setProblem(""); setResult(null);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      const r = await run(action.name, args, agreed, initial.proposal && initial.proposal.action.tool === action.name ? initial.proposal.id : undefined);
      setResult(r);
      if (r.status === "succeeded") onClose();
      else if (r.approval) { toast.success(`${actionLabel(action.name)} sent to a supervisor for approval`); onClose(); }
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        const list = ((e.problem?.errors as string[] | undefined) ?? []).filter((x) => typeof x === "string");
        const per: Record<string, string> = {};
        for (const line of list) { const [f, ...m] = line.split(": "); if (f && m.length) per[f] = m.join(": "); }
        setErrors(per);
        setProblem(Object.keys(per).length ? "" : errorText(e));
      } else setProblem(errorText(e));
    } finally { setBusy(false); }
  };

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={action ? actionLabel(action.name) : "Run an action"}
      description={action ? action.description : "Pick an action from your company's catalogue. It runs with your permissions."}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} disabled={!action || busy || (needsAgreement && !agreed)} data-testid="action-run">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}Run
        </Button>
      </>}>
      <div className="space-y-4">
        {!initial.action && (
          <Field label="Action" htmlFor="action-pick">
            <Select id="action-pick" value={name} onValueChange={pick} placeholder="Choose an action"
              options={catalogue.map((a) => ({ value: a.name, label: actionLabel(a.name) }))} />
          </Field>
        )}
        {action && (
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={action.kind === "write" ? "warning" : "neutral"}>{action.kind === "write" ? "Changes data" : "Reads only"}</Badge>
            {action.reversible && action.kind === "write" && <Badge>Can be undone</Badge>}
            {initial.proposal && <Badge tone="info">Proposed by the copilot</Badge>}
          </div>
        )}
        {fields.map(([k, s]) => {
          const id = `action-field-${k}`;
          const label = `${actionLabel(k)}${required.has(k) ? "" : " (optional)"}`;
          const set = (v: string) => setValues((x) => ({ ...x, [k]: v }));
          return (
            <Field key={k} label={label} htmlFor={id} error={errors[k]} hint={s.description}>
              {s.enum ? (
                <Select id={id} value={values[k] ?? ""} onValueChange={set} placeholder="Choose"
                  options={s.enum.map((v) => ({ value: String(v), label: actionLabel(String(v)) }))} />
              ) : (s.maxLength ?? 0) > 200 ? (
                <Textarea id={id} rows={3} value={values[k] ?? ""} maxLength={s.maxLength} onChange={(e) => set(e.target.value)} aria-invalid={!!errors[k]} />
              ) : (
                <Input id={id} value={values[k] ?? ""} maxLength={s.maxLength} inputMode={s.type === "integer" || s.type === "number" ? "numeric" : undefined}
                  placeholder={s.format === "date-time" ? "2026-12-20T09:00:00Z" : undefined} onChange={(e) => set(e.target.value)} aria-invalid={!!errors[k]} />
              )}
            </Field>
          );
        })}
        {needsAgreement && (
          <label className="flex items-start gap-2.5 rounded-lg border border-border p-3 text-[13px]">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} data-testid="action-agreed" />
            <span><span className="font-medium">Customer agreed</span><span className="block text-muted-fg">You told the customer what this will do and they said yes.</span></span>
          </label>
        )}
        {result && result.status !== "succeeded" && (
          <div role="alert" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-[13px]" data-testid="action-result">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <div><div className="font-medium">{result.summary}</div>{result.reason && <div className="text-fg/80">{result.reason}</div>}</div>
          </div>
        )}
        {problem && <p role="alert" className="text-[13px] text-danger">{problem}</p>}
      </div>
    </Dialog>
  );
}
