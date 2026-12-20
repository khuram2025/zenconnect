import { cn } from "@/lib/cn";
import { formatValue } from "@/components/charts/SeriesChart";

/**
 * A value with a thin bar under or beside it, for table cells (service level, AI share, quota).
 * With a target the bar is green at or above it, amber within `warnBand` points, red below; a tick
 * marks the target. The number is always printed, so the bar is never the only carrier.
 */
export function ProgressCell({ value, max = 100, target, warnBand = 10, unit = "percent", label, inline, className }: {
  value: number | null; max?: number; target?: number; warnBand?: number; unit?: string; label?: string; inline?: boolean; className?: string;
}) {
  const pct = value === null ? 0 : Math.min(100, Math.max(0, (value / max) * 100));
  const tPct = target === undefined ? undefined : Math.min(100, (target / max) * 100);
  const tone = value === null ? "bg-muted" : target === undefined ? "bg-primary"
    : value >= target ? "bg-success" : value >= target - warnBand ? "bg-warning" : "bg-danger";
  const text = formatValue(value, unit === "count" ? undefined : unit);
  return (
    <div className={cn(inline ? "flex items-center gap-2" : "flex flex-col gap-1", "min-w-[72px]", className)}
      role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value ?? undefined}
      aria-label={label ? `${label}: ${text}${target !== undefined ? `, target ${formatValue(target, unit)}` : ""}` : undefined}>
      <span className={cn("text-[12px] font-semibold tabular", inline && "order-2 w-10 text-right")}>{text}</span>
      <span className="relative h-1.5 w-full rounded-full bg-muted">
        <span className={cn("absolute inset-y-0 left-0 rounded-full", tone)} style={{ width: `${pct}%` }} />
        {tPct !== undefined && <span className="absolute -top-0.5 h-2.5 w-px bg-fg/50" style={{ left: `${tPct}%` }} aria-hidden />}
      </span>
    </div>
  );
}
