import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/cn";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { bucketLabel, labelsOf, num, UP_IS_GOOD, type Batch, type Grain, type RResult } from "@/lib/analytics";
import { KpiTile } from "@/components/charts/analytics";
import type { Section } from "@/pages/live/AnalyticsPage";

export type Go = (s: Section, extra?: Record<string, string | null>) => void;

export function Panel({ title, description, action, children, className, bodyClass }: {
  title: ReactNode; description?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; bodyClass?: string;
}) {
  return (
    <Card className={cn("flex min-w-0 flex-col", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold tracking-tight">{title}</h3>
          {description && <p className="mt-0.5 text-[12.5px] text-muted-fg">{description}</p>}
        </div>
        {action}
      </div>
      <div className={cn("min-w-0 flex-1 px-5 pb-5 pt-4", bodyClass)}>{children}</div>
    </Card>
  );
}

/** What a panel shows while its query runs or when it failed. */
export function Guard({ loading, error, height = 200, children }: { loading: boolean; error?: string; height?: number; children: ReactNode }) {
  if (loading) return <div style={{ height }}><Skeleton className="h-full w-full" /></div>;
  if (error) {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-danger/5 px-3 py-3 text-[12.5px] text-danger" style={{ minHeight: Math.min(height, 80) }}>
        <AlertTriangle className="h-4 w-4 shrink-0" />{error}
      </div>
    );
  }
  return <>{children}</>;
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ id: T; label: ReactNode }> }) {
  return (
    <div className="inline-flex rounded-lg bg-muted p-0.5" role="radiogroup">
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} onClick={() => onChange(o.id)}
          className={cn("rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors", value === o.id ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface KpiDef { key: string; label: string; unit?: string; icon?: ReactNode; hint?: (totals: RResult["totals"]) => ReactNode }

/** A row of stat tiles from a compare=previous_period result, with sparklines from a trend result. */
export function KpiRow({ defs, b, kpiKey, trendKey, loading, cols = "lg:grid-cols-4" }: {
  defs: KpiDef[]; b: Batch | undefined; kpiKey: string; trendKey?: string; loading: boolean; cols?: string;
}) {
  const k = b?.[kpiKey]?.result;
  const t = trendKey ? b?.[trendKey]?.result : undefined;
  if (b?.[kpiKey]?.error) return <Guard loading={false} error={b[kpiKey]!.error}><span /></Guard>;
  return (
    <div className={cn("grid grid-cols-2 gap-3 md:grid-cols-3", cols)}>
      {defs.map((d) => (
        <KpiTile key={d.key} label={d.label} unit={d.unit} icon={d.icon} loading={loading && !k}
          value={num(k?.totals, d.key)} prev={num(k?.totals, `${d.key}_previous`)} change={k ? num(k.totals, `${d.key}_change`) : undefined}
          upIsGood={UP_IS_GOOD[d.key]} hint={d.hint && k ? d.hint(k.totals) : undefined}
          spark={t ? (t.rows ?? []).map((r) => num(r, d.key)) : undefined} />
      ))}
    </div>
  );
}

/** Axis labels and hover labels for a time-dimension result. */
export function timeAxis(r: RResult | undefined, g: Grain) {
  const raw = labelsOf(r, g);
  return { labels: raw.map((v) => bucketLabel(v, g)), long: raw.map((v) => bucketLabel(v, g, true)) };
}

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

/** day_of_week x hour_of_day rows into a lookup for the heatmap. */
export function heatLookup(r: RResult | undefined, metric: string) {
  const m = new Map<string, number>();
  for (const row of r?.rows ?? []) {
    const d = String(row.day_of_week ?? "");
    const h = String(row.hour_of_day ?? "");
    const v = num(row, metric);
    if (v !== null) m.set(`${d}|${h}`, v);
  }
  return (d: string, h: string): number | null => m.get(`${d}|${h}`) ?? null;
}

export const pct = (a: number | null, b: number | null) => (a !== null && b ? Math.round((a / b) * 1000) / 10 : null);
