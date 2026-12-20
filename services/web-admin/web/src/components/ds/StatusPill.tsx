import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Status pill (deck: "Live", "AI", "Resolved", "Demo data"). A rounded label with an optional dot.
 * Tone carries meaning, the text says it too: never colour alone. Text on the 10-12% tint passes
 * WCAG AA in light and dark.
 */
const tones = {
  neutral: "bg-muted text-muted-fg",
  // dark: the base tokens are tuned for solid fills; text on a 10% tint needs the lighter shade
  info: "bg-info/10 text-info dark:text-sky-300",
  success: "bg-success/10 text-success dark:text-emerald-300",
  warning: "bg-warning/10 text-warning dark:text-amber-300",
  danger: "bg-danger/10 text-danger dark:text-red-300",
  ai: "bg-ai/10 text-ai",
  live: "bg-live/10 text-live",
  demo: "bg-demo/10 text-demo ring-1 ring-inset ring-demo/30",
} as const;
export type PillTone = keyof typeof tones;

export function StatusPill({ tone = "neutral", dot, pulse, icon, children, className, title }: {
  tone?: PillTone; dot?: boolean; pulse?: boolean; icon?: ReactNode; children: ReactNode; className?: string; title?: string;
}) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold leading-4", tones[tone], className)}>
      {(dot || pulse) && (
        <span className="relative inline-flex h-1.5 w-1.5" aria-hidden>
          {pulse && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-60" />}
          <span className="relative h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      )}
      {icon && <span className="[&>svg]:h-3 [&>svg]:w-3" aria-hidden>{icon}</span>}
      {children}
    </span>
  );
}

/** The marker every screen with sample numbers carries. */
export const DemoDataPill = () => <StatusPill tone="demo" title="Illustrative demo data, not real activity">Demo data</StatusPill>;
