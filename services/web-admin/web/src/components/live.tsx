import { cn } from "@/lib/cn";
import type { AgentState } from "@/lib/live";
import { agentStatus } from "@/lib/presence-status";

export const STATE_META: Record<AgentState, { label: string; dot: string; chip: string }> = {
  available: { label: "Available", dot: "bg-st-available", chip: "bg-st-available/10 text-st-available ring-st-available/25" },
  ringing: { label: "Ringing", dot: "bg-st-ringing", chip: "bg-st-ringing/10 text-st-ringing ring-st-ringing/25" },
  busy: { label: "On a call", dot: "bg-st-busy", chip: "bg-st-busy/10 text-st-busy dark:text-rose-300 ring-st-busy/25" },
  wrap_up: { label: "Wrap-up", dot: "bg-st-wrap", chip: "bg-st-wrap/10 text-st-wrap ring-st-wrap/30" },
  away: { label: "Away", dot: "bg-st-away", chip: "bg-st-away/10 text-st-away dark:text-violet-300 ring-st-away/25" },
  offline: { label: "Offline", dot: "bg-st-offline", chip: "bg-st-offline/10 text-muted-fg ring-st-offline/25" },
};

/** An agent's state; with `reason`, why they are away, in words ("Away: missed a queue call"). */
export function StateChip({ state, reason, className, children }: { state: AgentState; reason?: string | null; className?: string; children?: React.ReactNode }) {
  const m = STATE_META[state] ?? STATE_META.offline;
  const words = state === "away" && reason ? agentStatus(state, reason) : null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] font-medium ring-1 ring-inset", m.chip, className)} title={words ? `${words.en} · ${words.ar}` : undefined}>
      <span className={cn("h-1.5 w-1.5 rounded-full", m.dot, state === "ringing" && "animate-pulse")} />
      {words?.en ?? m.label}
      {children}
    </span>
  );
}

/** Diverging sentiment encoding: red (negative) ← grey (neutral) → green (positive), always with a text label. */
export function sentimentMeta(s: number | null) {
  if (s === null) return { label: "No reading", tone: "text-muted-fg", bar: "bg-st-offline" };
  if (s <= -0.5) return { label: "Very negative", tone: "text-danger dark:text-red-300", bar: "bg-danger" };
  if (s < -0.15) return { label: "Negative", tone: "text-warning", bar: "bg-warning" };
  if (s <= 0.15) return { label: "Neutral", tone: "text-muted-fg", bar: "bg-st-offline" };
  return { label: "Positive", tone: "text-success", bar: "bg-success" };
}

export function SentimentBar({ score, className }: { score: number | null; className?: string }) {
  const m = sentimentMeta(score);
  const pct = score === null ? 50 : ((score + 1) / 2) * 100;
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-2 whitespace-nowrap", className)} title={`Sentiment: ${m.label}${score !== null ? ` (${score.toFixed(2)})` : ""}`}>
      <span className="relative h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <span className="absolute inset-y-0 left-1/2 w-px bg-border" />
        <span className={cn("absolute inset-y-0 rounded-full", m.bar)} style={score === null ? { left: "48%", width: "4%" } : score >= 0 ? { left: "50%", width: `${pct - 50}%` } : { left: `${pct}%`, width: `${50 - pct}%` }} />
      </span>
      <span className={cn("text-[12px] font-medium", m.tone)}>{m.label}</span>
    </span>
  );
}

export function LiveIndicator({ status, lag, simulated }: { status: string; lag: number | null; simulated: boolean }) {
  return (
    <div className="flex items-center gap-2">
      {simulated && <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11.5px] font-medium text-warning ring-1 ring-inset ring-warning/25">Simulated traffic</span>}
      <span className="inline-flex items-center gap-1.5 rounded-full bg-card px-2.5 py-1 text-[12px] font-medium ring-1 ring-inset ring-border">
        <span className="relative flex h-2 w-2">
          {status === "live" && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-60" />}
          <span className={cn("relative inline-flex h-2 w-2 rounded-full", status === "live" ? "bg-success" : "bg-warning")} />
        </span>
        {status === "live" ? `Live${lag !== null ? ` · ${lag < 1000 ? `${lag} ms` : `${(lag / 1000).toFixed(1)} s`}` : ""}` : status === "connecting" ? "Connecting…" : "Reconnecting…"}
      </span>
    </div>
  );
}

export const LANG_LABEL: Record<string, string> = { en: "EN", ar: "AR" };
