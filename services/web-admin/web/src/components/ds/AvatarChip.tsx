import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { Avatar } from "@/components/ui/misc";
import { cn } from "@/lib/cn";

/**
 * A person or AI agent with a second line (deck: agent rows, "Handled by"). AI agents get the
 * violet gradient and a bot mark so people and AI are never confused; `status` adds a presence dot
 * with its name for screen readers.
 */
const STATUS: Record<string, { cls: string; label: string }> = {
  available: { cls: "bg-st-available", label: "Available" }, busy: { cls: "bg-st-busy", label: "On a call" },
  ringing: { cls: "bg-st-ringing", label: "Ringing" }, wrap: { cls: "bg-st-wrap", label: "Wrap-up" },
  away: { cls: "bg-st-away", label: "Away" }, offline: { cls: "bg-st-offline", label: "Offline" },
};

export function AvatarChip({ name, sub, ai, status, size = 28, trailing, className }: {
  name: string; sub?: ReactNode; ai?: boolean; status?: keyof typeof STATUS; size?: number; trailing?: ReactNode; className?: string;
}) {
  const st = status ? STATUS[status] : undefined;
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <span className="relative shrink-0">
        {ai ? (
          <span className="inline-flex items-center justify-center rounded-full bg-gradient-to-br from-violet-700 to-blue-700 text-white" style={{ width: size, height: size }} aria-hidden>
            <Bot style={{ width: size * 0.55, height: size * 0.55 }} />
          </span>
        ) : <Avatar name={name} size={size} />}
        {st && <span className={cn("absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-card", st.cls)} aria-hidden />}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[12.5px] font-semibold leading-tight">{name}{ai && <span className="sr-only"> (AI agent)</span>}</span>
        {(sub || st) && <span className="block truncate text-[11px] leading-tight text-muted-fg">{st && <span className="sr-only">{st.label}. </span>}{sub}</span>}
      </span>
      {trailing && <span className="ml-auto shrink-0">{trailing}</span>}
    </span>
  );
}
