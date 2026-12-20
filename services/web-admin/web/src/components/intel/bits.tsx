import type { ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, Bot, Flag, PhoneMissed, Repeat2 } from "lucide-react";
import { AvatarChip, StatusPill } from "@/components/ds";
import { cn } from "@/lib/cn";
import { TONE_EMOJI, MOOD, OUTCOME, scoreTone, type CallRow, type CallScore, type Mood } from "@/lib/callIntel";

/** The small pieces the calls list and the call record share, so a call looks the same in both. */

export function MoodPill({ mood, estimated, className }: { mood: Mood | null; estimated?: boolean; className?: string }) {
  if (!mood) return <span className="text-xs text-muted-fg" title="Insufficient evidence to assess conversation tone">Unrated</span>;
  return (
    <StatusPill tone={MOOD[mood].tone} className={className}
      title={estimated ? "Estimated from the caller’s wording" : "Conversation tone"}>
      <span className="text-sm leading-none" aria-hidden>{TONE_EMOJI[mood]}</span>
      {MOOD[mood].label}{estimated && <span className="font-normal"> (est.)</span>}
    </StatusPill>
  );
}

export function ScorePill({ score, className }: { score: CallScore | null; className?: string }) {
  if (!score) return <span className="text-muted-fg" aria-label="Not scored">–</span>;
  const why = score.auto_fail ? "Failed on a must-pass question" : score.passed ? "Passed" : "Below the pass mark";
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      <StatusPill tone={scoreTone(score)} className="min-w-[38px] justify-center tabular" title={`${why}: ${score.pct} out of 100`}>
        {Math.round(score.pct)}<span className="sr-only"> out of 100, {why.toLowerCase()}</span>
      </StatusPill>
      {score.needs_review && <span title="Flagged for a person to review"><Flag className="h-3 w-3 text-warning dark:text-amber-300" aria-label="Flagged for review" /></span>}
    </span>
  );
}

export function OutcomePill({ call, className }: { call: Pick<CallRow, "outcome">; className?: string }) {
  const o = OUTCOME[call.outcome];
  return <StatusPill tone={o.tone} dot className={className}>{o.label}</StatusPill>;
}

const DIR = {
  inbound: { I: ArrowDownLeft, label: "Incoming call", cls: "bg-info/10 text-info dark:text-sky-300" },
  outbound: { I: ArrowUpRight, label: "Outgoing call", cls: "bg-ai/10 text-ai" },
  internal: { I: Repeat2, label: "Internal call", cls: "bg-muted text-muted-fg" },
} as const;

/** Which way the call went, red when nobody spoke to the customer. */
export function DirectionMark({ call, size = 28 }: { call: Pick<CallRow, "direction" | "outcome">; size?: number }) {
  const lost = call.outcome === "abandoned" || call.outcome === "missed" || call.outcome === "failed";
  const d = DIR[call.direction];
  const I = lost ? PhoneMissed : d.I;
  return (
    <span className={cn("inline-flex shrink-0 items-center justify-center rounded-full", lost ? "bg-danger/10 text-danger dark:text-red-300" : d.cls)}
      style={{ width: size, height: size }} title={lost ? `${d.label}, ${OUTCOME[call.outcome].label.toLowerCase()}` : d.label}>
      <I style={{ width: size * 0.5, height: size * 0.5 }} aria-hidden />
      <span className="sr-only">{lost ? `${d.label}, ${OUTCOME[call.outcome].label.toLowerCase()}` : d.label}</span>
    </span>
  );
}

/** Who spoke to the customer: a person, an AI agent, or an AI agent and then a person. */
export function HandledBy({ call, size = 26 }: { call: Pick<CallRow, "agent" | "ai_agent" | "handled_by" | "queue">; size?: number }) {
  const person = call.agent ? call.agent.name ?? `Extension ${call.agent.extension}` : null;
  const ai = call.ai_agent ? call.ai_agent.name ?? "AI agent" : null;
  if (call.handled_by === "ai_then_person" && person) {
    return <AvatarChip name={person} size={size} sub={<span className="inline-flex items-center gap-1"><Bot className="h-3 w-3 text-ai" aria-hidden />after AI agent {ai}</span>} />;
  }
  if (person && call.handled_by !== "none") return <AvatarChip name={person} size={size} sub={call.queue?.name ?? "Agent"} />;
  if (ai && call.handled_by === "ai") return <AvatarChip ai name={ai} size={size} sub="AI agent" />;
  return <span className="block truncate text-[12px] text-muted-fg">{call.queue?.name ? `Nobody · ${call.queue.name}` : "Nobody"}</span>;
}

const TILE_TONE = {
  primary: "bg-primary/10 text-primary", ai: "bg-ai/10 text-ai", success: "bg-success/10 text-success dark:text-emerald-300",
  warning: "bg-warning/10 text-warning dark:text-amber-300", danger: "bg-danger/10 text-danger dark:text-red-300",
  info: "bg-info/10 text-info dark:text-sky-300",
} as const;

/**
 * A figure tile in the wallboard's style: label, big number, one line under it, and the icon in a tinted
 * square at the top right. With onClick it is a toggle button that narrows the list to what it counts.
 */
export function StatTile({ label, value, hint, icon, tone = "primary", loading, onClick, active, testId }: {
  label: string; value: ReactNode; hint?: ReactNode; icon: ReactNode; tone?: keyof typeof TILE_TONE; loading?: boolean;
  onClick?: () => void; active?: boolean; testId?: string;
}) {
  const body = (
    <>
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 truncate pt-1 text-[12px] font-medium leading-tight text-muted-fg" title={label}>{label}</span>
        <span className={cn("inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", TILE_TONE[tone])} aria-hidden>{icon}</span>
      </span>
      {loading ? <span className="mt-1 block h-8 w-20 animate-pulse rounded bg-muted" />
        : <span className="mt-0.5 block h-8 text-[26px] font-semibold leading-8 tracking-tight tabular">{value}</span>}
      <span className="mt-1 block min-h-[16px] text-[11.5px] leading-snug text-muted-fg">{loading ? "" : hint}</span>
    </>
  );
  const cls = cn("zc-card flex min-w-0 flex-col items-stretch justify-start rounded-xl border bg-card p-3.5 text-left shadow-card transition-colors",
    active ? "border-primary ring-1 ring-primary/30" : "border-border", onClick && "hover:border-primary/50");
  return onClick
    ? <button type="button" className={cls} onClick={onClick} aria-pressed={!!active} data-testid={testId}>{body}</button>
    : <div className={cls} data-testid={testId}>{body}</div>;
}
