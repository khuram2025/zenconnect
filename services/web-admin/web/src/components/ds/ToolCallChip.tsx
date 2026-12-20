import { Check, Clock, Loader2, ShieldAlert, Wrench, X } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * One AI tool call in a transcript or timeline (deck: "lookup_order(#48213) · 320 ms"). Monospace
 * name and a short argument summary, the outcome in words (icon + text), and the time it took.
 * Never shows full arguments: they may hold personal data (ADR 0023 audits only a hash).
 */
export type ToolCallState = "running" | "done" | "needs_approval" | "refused" | "failed";
const STATE: Record<ToolCallState, { label: string; icon: typeof Check; cls: string }> = {
  running: { label: "Running", icon: Loader2, cls: "text-ai" },
  done: { label: "Done", icon: Check, cls: "text-success dark:text-emerald-300" },
  needs_approval: { label: "Waiting for approval", icon: Clock, cls: "text-warning dark:text-amber-300" },
  refused: { label: "Refused by policy", icon: ShieldAlert, cls: "text-danger dark:text-red-300" },
  failed: { label: "Failed", icon: X, cls: "text-danger dark:text-red-300" },
};

export function ToolCallChip({ name, args, state = "done", ms, system, className }: {
  name: string; args?: string; state?: ToolCallState; ms?: number; system?: string; className?: string;
}) {
  const s = STATE[state];
  const Icon = s.icon;
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1.5 rounded-lg border border-dashed border-ai/40 bg-ai/5 px-2 py-1 ds-mono text-[11px] text-fg", className)}>
      <Wrench className="h-3 w-3 shrink-0 text-ai" aria-hidden />
      <span className="truncate"><span className="font-semibold text-ai">{name}</span>{args !== undefined && <span className="text-muted-fg">({args})</span>}</span>
      {system && <span className="hidden font-sans text-muted-fg sm:inline">· {system}</span>}
      <span className={cn("inline-flex shrink-0 items-center gap-1 font-sans font-medium", s.cls)}>
        <Icon className={cn("h-3 w-3", state === "running" && "animate-spin")} aria-hidden />{s.label}
      </span>
      {ms !== undefined && <span className="shrink-0 font-sans tabular text-muted-fg">{ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`}</span>}
    </span>
  );
}
