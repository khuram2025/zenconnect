import { Bot, CheckCircle2, ShieldAlert, ShieldCheck } from "lucide-react";
import type { AiBrief } from "@server/live/projection";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
import { shortDuration } from "@/lib/format";

const REASON: Record<string, string> = {
  caller_request: "Caller asked for a person",
  policy: "Needs a person by company rules",
  low_confidence: "The AI could not finish it",
  error: "The AI had a problem",
  supervisor: "Taken over by a supervisor",
  other: "Handed over",
};

const MOOD = {
  negative: { label: "Upset", tone: "warning" },
  neutral: { label: "Calm", tone: "neutral" },
  positive: { label: "Happy", tone: "success" },
} as const;

const OUTCOME_TONE: Record<string, "success" | "warning" | "neutral" | "info"> = {
  done: "success",
  simulated: "info",
  "not approved": "warning",
  "not allowed": "warning",
  "caller said no": "neutral",
  failed: "warning",
};

const humanize = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/**
 * What the AI agent tells the person taking over its call (P2-06): who is calling, what they
 * asked, what the AI already did, their mood, and whether they are verified (so the agent does
 * not ask again). Shown while the call rings and at the top of the call once answered.
 */
export function AiBriefCard({ brief, now, compact = false }: { brief: AiBrief; now: number; compact?: boolean }) {
  const mood = brief.sentiment ? MOOD[brief.sentiment] : null;
  const verified = brief.identity.verified;
  return (
    <section
      aria-label="Handover from the AI agent"
      data-testid="ai-brief"
      className={cn("rounded-xl border border-primary/25 bg-primary/[0.04] text-left", compact ? "px-4 py-3" : "w-full max-w-xl p-4")}
    >
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted-fg">
        <span className="inline-flex items-center gap-1.5 font-medium text-primary">
          <Bot className="h-4 w-4" />
          {brief.agent.name ? `From ${brief.agent.name}` : "From the AI agent"}
        </span>
        <span aria-hidden="true">·</span>
        <span>{REASON[brief.reason ?? "other"] ?? humanize(brief.reason ?? "other")}</span>
        <span aria-hidden="true">·</span>
        <span>handed over {shortDuration(Math.max(0, (now - brief.at) / 1000))} ago</span>
      </div>
      {brief.brief && <p className={cn("mt-1.5 font-semibold tracking-tight", compact ? "text-[13.5px]" : "text-[15px]")}>{brief.brief}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {verified ? (
          <Badge tone="success" data-testid="ai-brief-verified">
            <ShieldCheck className="h-3 w-3" />
            Verified{brief.identity.method ? ` by ${brief.identity.method}` : ""}. No need to ask again
          </Badge>
        ) : (
          <Badge tone="neutral" data-testid="ai-brief-unverified"><ShieldAlert className="h-3 w-3" />Not verified yet</Badge>
        )}
        {mood && <Badge tone={mood.tone}>Mood: {mood.label}</Badge>}
        {brief.intent && <Badge tone="info" className="dark:text-blue-300">{humanize(brief.intent)}</Badge>}
      </div>
      {brief.summary && <p dir="auto" className="mt-2.5 text-[13px] leading-relaxed text-fg">{brief.summary}</p>}
      {brief.actions.length > 0 && (
        <div className="mt-3">
          <div className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">What the AI did</div>
          <ul className="mt-1.5 space-y-1">
            {brief.actions.map((a, i) => (
              <li key={i} className="flex items-center justify-between gap-3 text-[12.5px]">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-muted-fg" />
                  <span className="truncate">{a.label}</span>
                </span>
                <Badge tone={OUTCOME_TONE[a.outcome] ?? "neutral"} className={OUTCOME_TONE[a.outcome] === "info" ? "dark:text-blue-300" : undefined}>{humanize(a.outcome)}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
