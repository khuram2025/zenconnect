import { useState } from "react";
import { cn } from "@/lib/cn";

/**
 * Line or grouped-bar chart for report results (labels + up to six series on one y-axis; series
 * in a different unit from the first are dropped, never put on a second axis).
 * Colours come from --series-1..6 in fixed order, so a series keeps its colour whatever
 * else is shown. 2px lines, 4px rounded bar tops on the baseline with 2px gaps, a recessive
 * grid, a legend for two or more series, and a hover readout (crosshair for lines, per
 * group for bars). The report's table under the chart is the accessible view.
 */
export interface Series { key: string; label: string; unit?: string; values: Array<number | null> }

export const seriesColor = (i: number) => `var(--series-${(i % 6) + 1})`;

export function formatValue(v: number | null | undefined, unit?: string): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  switch (unit) {
    case "seconds": {
      if (v < 0) return `-${formatValue(-v, unit)}`;
      const s = Math.round(v);
      if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    }
    case "minutes": return `${Math.round(v).toLocaleString()} min`;
    case "percent": return `${v.toFixed(v >= 10 || v === 0 ? 0 : 1)}%`;
    case "score": return v.toFixed(1);
    default: return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(1);
  }
}

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return v;
}

export function SeriesChart({ labels, series, type, height = 220, unit, top }: { labels: string[]; series: Series[]; type: "line" | "bar"; height?: number; unit?: string; /** The least the axis reaches, for example 100 for a share of something. */ top?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  // One y-axis, so one unit: series in another unit than the first are left to the table.
  const shown = series.filter((s) => (s.unit ?? "") === (series[0]?.unit ?? "")).slice(0, 6);
  const all = shown.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = niceMax(Math.max(top ?? 0, ...all));
  const ticks = [0, max / 2, max];
  const n = Math.max(1, labels.length);
  const u = unit ?? shown[0]?.unit;
  // Lines label the ends and middle; bars label every group (or every k-th) under its centre.
  const step = Math.ceil(n / 8);
  const pick = type === "bar"
    ? labels.map((_, j) => j).filter((j) => j % step === 0)
    : [0, Math.floor((n - 1) / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  const centred = (j: number) => type === "bar" || (j !== 0 && j !== n - 1);

  return (
    <figure className="w-full">
      {shown.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-fg">
          {shown.map((s, i) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span className={cn("inline-block", type === "line" ? "h-0.5 w-3.5 rounded-full" : "h-2.5 w-2.5 rounded-[3px]")} style={{ background: seriesColor(i) }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div className="relative ml-10" style={{ height }}>
        {ticks.map((t) => (
          <div key={t} className="absolute inset-x-0 border-t border-dashed border-border" style={{ bottom: `${(t / max) * 100}%` }}>
            <span className="absolute -left-10 w-9 -translate-y-1/2 pr-1 text-right text-[10.5px] tabular text-muted-fg">{formatValue(t, u)}</span>
          </div>
        ))}

        {type === "line" ? (
          <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" aria-hidden>
            {shown.map((s, i) => {
              const pts = s.values.map((v, j) => (v === null ? null : `${j + 0.5},${100 - (v / max) * 100}`));
              const segs: string[][] = [[]];
              pts.forEach((p) => (p ? segs[segs.length - 1]!.push(p) : segs.push([])));
              return segs.filter((g) => g.length).map((g, k) => (
                <polyline key={`${s.key}-${k}`} points={g.join(" ")} fill="none" stroke={seriesColor(i)} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
              ));
            })}
          </svg>
        ) : (
          <div className="absolute inset-0 flex items-end">
            {labels.map((_, j) => (
              <div key={j} className="flex h-full flex-1 items-end justify-center gap-[2px] px-[2px]">
                {shown.map((s, i) => {
                  const v = s.values[j] ?? 0;
                  return <div key={s.key} className="w-full max-w-[22px] rounded-t-[4px] transition-opacity" style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0, background: seriesColor(i), opacity: hover === null || hover === j ? 1 : 0.45 }} />;
                })}
              </div>
            ))}
          </div>
        )}

        {/* Hover layer: one full-height target per x position. */}
        <div className="absolute inset-0 flex" onMouseLeave={() => setHover(null)}>
          {labels.map((l, j) => (
            <div key={j} className="relative h-full flex-1" onMouseEnter={() => setHover(j)}>
              {hover === j && (
                <>
                  {type === "line" && (
                    <>
                      <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-fg/20" />
                      {shown.map((s, i) => s.values[j] !== null && (
                        <span key={s.key} className="pointer-events-none absolute left-1/2 h-2.5 w-2.5 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-card" style={{ bottom: `${((s.values[j] ?? 0) / max) * 100}%`, background: seriesColor(i) }} />
                      ))}
                    </>
                  )}
                  <div className={cn("pointer-events-none absolute top-0 z-10 min-w-[140px] whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] shadow-pop", j > n / 2 ? "right-1/2 mr-2" : "left-1/2 ml-2")}>
                    <div className="mb-0.5 text-muted-fg">{l}</div>
                    {shown.map((s, i) => (
                      <div key={s.key} className="flex items-center gap-2">
                        <span className="h-2 w-2 rounded-full" style={{ background: seriesColor(i) }} />
                        <span className="text-muted-fg">{s.label}</span>
                        <span className="ml-auto pl-3 font-semibold tabular">{formatValue(s.values[j], s.unit)}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="relative ml-10 mt-1.5 h-4 text-[10.5px] text-muted-fg">
        {pick.map((j) => (
          <span key={j} className={cn("absolute whitespace-nowrap", centred(j) ? "-translate-x-1/2" : j === 0 ? "left-0" : "right-0")} style={centred(j) ? { left: `${((j + 0.5) / n) * 100}%` } : undefined}>
            {labels[j]}
          </span>
        ))}
      </div>
    </figure>
  );
}
