import { formatValue } from "@/components/charts/SeriesChart";
import { cn } from "@/lib/cn";

/**
 * Funnel (deck: campaign "Dialled -> Answered -> Engaged -> Converted"). Bars shrink with the count;
 * each step prints its count, its share of the first step and the step-to-step conversion, so the
 * chart reads without colour or hover. One hue (series-1), deepening per step.
 */
export interface FunnelStep { key: string; label: string; value: number }

export function Funnel({ steps, unit, className }: { steps: FunnelStep[]; unit?: string; className?: string }) {
  const first = steps[0]?.value ?? 0;
  if (!steps.length || first <= 0) return <p className="py-6 text-center text-[13px] text-muted-fg">Nothing in this period</p>;
  return (
    <ol className={cn("space-y-2", className)} aria-label="Funnel">
      {steps.map((s, i) => {
        const share = s.value / first;
        const prev = i > 0 ? steps[i - 1]!.value : null;
        const step = prev ? s.value / prev : null;
        return (
          <li key={s.key} className="grid grid-cols-[minmax(84px,30%)_minmax(0,1fr)] items-center gap-3">
            <span className="min-w-0">
              <span className="block truncate text-[12.5px] font-medium">{s.label}</span>
              {step !== null && <span className="block text-[11px] text-muted-fg">{Math.round(step * 100)}% of the step before</span>}
            </span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="h-6 rounded-[5px]" style={{ width: `${Math.max(1.5, share * 82)}%`, background: `color-mix(in oklab, var(--series-1) ${100 - i * 14}%, hsl(var(--card)))` }} aria-hidden />
              <span className="shrink-0 text-[12px] tabular"><b className="font-semibold">{formatValue(s.value, unit)}</b> <span className="text-muted-fg">({Math.round(share * 100)}%)</span></span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
