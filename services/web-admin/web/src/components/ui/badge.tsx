import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

const tones = {
  neutral: "bg-muted text-muted-fg ring-border",
  primary: "bg-primary/10 text-primary ring-primary/20",
  // dark: the base tokens are tuned for solid fills; text on a 10% tint needs the lighter shade (as in ds/StatusPill)
  success: "bg-success/10 text-success ring-success/20 dark:text-emerald-300",
  warning: "bg-warning/10 text-warning ring-warning/25 dark:text-amber-300",
  danger: "bg-danger/10 text-danger ring-danger/20 dark:text-red-300",
  info: "bg-info/10 text-info ring-info/20 dark:text-sky-300",
} as const;

export function Badge({ tone = "neutral", className, ...p }: HTMLAttributes<HTMLSpanElement> & { tone?: keyof typeof tones }) {
  return <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11.5px] font-medium ring-1 ring-inset", tones[tone], className)} {...p} />;
}
