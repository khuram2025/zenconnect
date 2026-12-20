import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatValue, seriesColor } from "@/components/charts/SeriesChart";

/**
 * Chart pieces for the Analytics page. They follow the same rules as SeriesChart: series colours
 * from --series-1..6 in fixed order (a series keeps its colour whatever else is shown), one y-axis,
 * 2px lines, bars at most 24px wide with 4px rounded tops and 2px surface gaps between stacked
 * segments, hairline solid gridlines, a legend for two or more series, and a hover readout on every
 * mark. Values and labels are always in text colours; colour only marks identity.
 */

export const color = seriesColor;

/** Label every k-th bucket so that labels sit about `gap` pixels apart at the chart's actual width. */
function useLabelStep(n: number, gap = 58) {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fit = Math.max(2, Math.floor(width / gap));
  return { ref, every: Math.max(1, Math.ceil(n / fit)) };
}

const SECOND_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000, 36000, 86400];

/** A top for a 4-gridline axis whose steps read well: 150, 600, 2.5K; for durations 0:30, 1:00, 5:00. */
function niceMax(v: number, unit?: string) {
  if (v <= 0) return unit === "percent" ? 100 : 4;
  const raw = v / 4;
  if (unit === "seconds") return 4 * (SECOND_STEPS.find((st) => st >= raw) ?? Math.ceil(raw / 86400) * 86400);
  const p = 10 ** Math.floor(Math.log10(raw));
  const whole = unit === undefined || unit === "count"; // counts step in whole numbers
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    const st = m * p;
    if (st >= raw && (!whole || Number.isInteger(st))) return 4 * st;
  }
  return 4 * raw;
}

/** Compact axis numbers: 950, 1.2K, 12K, 1.4M (seconds and percentages keep their own format). */
export function compact(v: number, unit?: string): string {
  if (unit === "seconds" || unit === "percent") return formatValue(v, unit);
  if (Math.abs(v) >= 1_000_000) return `${+(v / 1_000_000).toFixed(1)}M`;
  if (Math.abs(v) >= 10_000) return `${Math.round(v / 1000)}K`;
  if (Math.abs(v) >= 1000) return `${+(v / 1000).toFixed(1)}K`;
  return formatValue(v, unit);
}

export interface Legendish { key: string; label: string; color: string; dash?: boolean }

export function Legend({ items, className }: { items: Legendish[]; className?: string }) {
  if (items.length < 2) return null;
  return (
    <div className={cn("flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-fg", className)}>
      {items.map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5">
          <span className={cn("inline-block", s.dash ? "h-0.5 w-3.5 rounded-full" : "h-2.5 w-2.5 rounded-[3px]")} style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

function Tooltip({ title, rows, right }: { title: ReactNode; rows: Array<{ key: string; color?: string; label: ReactNode; value: ReactNode; strong?: boolean }>; right: boolean }) {
  return (
    <div className={cn("pointer-events-none absolute top-0 z-20 min-w-[150px] whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] shadow-pop", right ? "right-1/2 mr-2" : "left-1/2 ml-2")}>
      <div className="mb-0.5 text-muted-fg">{title}</div>
      {rows.map((r) => (
        <div key={r.key} className={cn("flex items-center gap-2", r.strong && "mt-0.5 border-t border-border pt-0.5")}>
          {r.color ? <span className="h-2 w-2 rounded-full" style={{ background: r.color }} /> : <span className="w-2" />}
          <span className="text-muted-fg">{r.label}</span>
          <span className="ml-auto pl-3 font-semibold tabular">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

function Grid({ max, unit, ticks = 4 }: { max: number; unit?: string; ticks?: number }) {
  const ts = Array.from({ length: ticks + 1 }, (_, i) => (max / ticks) * i);
  return (
    <>
      {ts.map((t, i) => (
        <div key={i} className={cn("absolute inset-x-0 border-t", i === 0 ? "border-border" : "border-border/60")} style={{ bottom: `${(t / max) * 100}%` }}>
          <span className="absolute -left-11 w-10 -translate-y-1/2 pr-1.5 text-right text-[10.5px] tabular text-muted-fg">{compact(t, unit)}</span>
        </div>
      ))}
    </>
  );
}

/** Labels under columns, centred on their column and never cut short (every `every`-th one). */
function XLabels({ labels, every }: { labels: string[]; every: number }) {
  const n = Math.max(1, labels.length);
  return (
    <div className="relative ml-11 mt-1.5 h-4 text-[10.5px] text-muted-fg">
      {labels.map((l, j) => j % every === 0 && (
        <span key={j} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${((j + 0.5) / n) * 100}%` }}>{l}</span>
      ))}
    </div>
  );
}

export interface StackSeries { key: string; label: string; values: Array<number | null>; color: string }

/**
 * Stacked columns (or grouped, with stacked=false): parts of one total per time bucket. The hover card
 * lists every part and the total.
 */
/** A grey bar drawn behind each column, such as a forecast (P1-05). */
export interface GhostSeries { key: string; label: string; values: Array<number | null> }
export const GHOST_COLOR = "hsl(var(--muted-fg) / 0.28)";

export function Columns({ labels, longLabels, series, height = 220, unit, stacked = true, totalLabel = "Total", ghost, marker }: {
  labels: string[]; longLabels?: string[]; series: StackSeries[]; height?: number; unit?: string; stacked?: boolean; totalLabel?: string; ghost?: GhostSeries;
  /** A dashed vertical line after column `after` (e.g. "Now" on today's hours). */
  marker?: { after: number; label: string };
}) {
  const [hover, setHover] = useState<number | null>(null);
  const n = Math.max(1, labels.length);
  const totals = labels.map((_, j) => series.reduce((a, s) => a + (s.values[j] ?? 0), 0));
  const top = stacked ? Math.max(0, ...totals) : Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0)));
  const max = niceMax(Math.max(top, ...(ghost?.values.map((v) => v ?? 0) ?? [])), unit);
  const { ref, every } = useLabelStep(n);
  const legend = ghost ? [...series, { key: ghost.key, label: ghost.label, color: GHOST_COLOR }] : series;
  return (
    <figure ref={ref} className="w-full">
      <Legend items={legend} className="mb-3" />
      <div className="relative ml-11" style={{ height }}>
        <Grid max={max} unit={unit} />
        <div className="absolute inset-0 flex items-end">
          {labels.map((_, j) => (
            <div key={j} className={cn("relative flex h-full min-w-0 flex-1 items-end justify-center px-[2px]", !stacked && "gap-[2px]")}>
              {ghost && (ghost.values[j] ?? 0) > 0 && (
                <div data-ghost className="absolute bottom-0 left-1/2 w-[calc(100%-2px)] max-w-[34px] -translate-x-1/2 rounded-t-[4px] transition-opacity"
                  style={{ height: `${((ghost.values[j] ?? 0) / max) * 100}%`, background: GHOST_COLOR, opacity: hover === null || hover === j ? 1 : 0.45 }} />
              )}
              {stacked ? (
                <div className="relative flex w-full max-w-[24px] flex-col-reverse gap-[2px] transition-opacity" style={{ height: `${(totals[j]! / max) * 100}%`, opacity: hover === null || hover === j ? 1 : 0.45 }}>
                  {series.map((s, i) => {
                    const v = s.values[j] ?? 0;
                    if (v <= 0) return null;
                    const top = series.slice(i + 1).every((x) => !(x.values[j] ?? 0));
                    return <div key={s.key} className={cn("w-full", top && "rounded-t-[4px]")} style={{ flexGrow: v, flexBasis: 0, minHeight: 2, background: s.color }} />;
                  })}
                </div>
              ) : series.map((s) => {
                const v = s.values[j] ?? 0;
                return <div key={s.key} className="w-full max-w-[18px] rounded-t-[4px] transition-opacity" style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0, background: s.color, opacity: hover === null || hover === j ? 1 : 0.45 }} />;
              })}
            </div>
          ))}
        </div>
        {marker && marker.after >= 0 && marker.after < n && (
          <div data-marker className="pointer-events-none absolute -top-2 bottom-0 border-l border-dashed border-fg/70" style={{ left: `${((marker.after + 1) / n) * 100}%` }}>
            <span className="absolute left-1 top-0 whitespace-nowrap text-[10.5px] font-medium text-fg">{marker.label}</span>
          </div>
        )}
        <div className="absolute inset-0 flex" onMouseLeave={() => setHover(null)}>
          {labels.map((l, j) => (
            <div key={j} className="relative h-full flex-1" onMouseEnter={() => setHover(j)}>
              {hover === j && (
                <Tooltip
                  title={longLabels?.[j] ?? l}
                  right={j > n / 2}
                  rows={[
                    ...[...series].reverse().map((s) => ({ key: s.key, color: s.color, label: s.label, value: formatValue(s.values[j], unit) })),
                    ...(stacked && series.length > 1 ? [{ key: "_t", label: totalLabel, value: formatValue(totals[j], unit), strong: true }] : []),
                    ...(ghost && ghost.values[j] != null ? [{ key: ghost.key, color: GHOST_COLOR, label: ghost.label, value: formatValue(ghost.values[j], unit) }] : []),
                  ]}
                />
              )}
            </div>
          ))}
        </div>
      </div>
      <XLabels labels={labels} every={every} />
    </figure>
  );
}

export interface LineSeries { key: string; label: string; values: Array<number | null>; color: string; area?: boolean }

/** Lines over time with an area wash under the first, an optional target line, and a crosshair readout. */
export function Lines({ labels, longLabels, series, height = 200, unit, target, max: fixedMax }: {
  labels: string[]; longLabels?: string[]; series: LineSeries[]; height?: number; unit?: string;
  target?: { value: number; label: string }; max?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId().replace(/:/g, "");
  const n = Math.max(1, labels.length);
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = fixedMax ?? niceMax(Math.max(0, target?.value ?? 0, ...all), unit);
  const x = (j: number) => (n === 1 ? 50 : (j / (n - 1)) * 100);
  const y = (v: number) => 100 - (v / max) * 100;
  const { ref, every } = useLabelStep(n);
  return (
    <figure ref={ref} className="w-full">
      <Legend items={[...series.map((s) => ({ ...s, dash: true })), ...(target && series.length > 1 ? [{ key: "_target", label: target.label, color: "hsl(var(--muted-fg))", dash: true }] : [])]} className="mb-3" />
      <div className="relative ml-11" style={{ height }}>
        <Grid max={max} unit={unit} />
        {target && (
          <div className="absolute inset-x-0 border-t-2 border-dotted border-muted-fg/60" style={{ bottom: `${(target.value / max) * 100}%` }}>
            <span className="absolute right-0 -translate-y-full pb-0.5 text-[10.5px] text-muted-fg">{target.label}</span>
          </div>
        )}
        <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          <defs>
            {series.map((s, i) => (
              <linearGradient key={s.key} id={`${gid}-${i}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.16} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
              </linearGradient>
            ))}
          </defs>
          {series.map((s, i) => {
            const segs: Array<Array<[number, number]>> = [[]];
            s.values.forEach((v, j) => (v === null ? segs.push([]) : segs[segs.length - 1]!.push([x(j), y(v)])));
            return segs.filter((g) => g.length).map((g, k) => (
              <g key={`${s.key}-${k}`}>
                {(s.area ?? i === 0) && g.length > 1 && (
                  <polygon points={`${g[0]![0]},100 ${g.map((p) => p.join(",")).join(" ")} ${g[g.length - 1]![0]},100`} fill={`url(#${gid}-${i})`} />
                )}
                <polyline points={g.map((p) => p.join(",")).join(" ")} fill="none" stroke={s.color} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
              </g>
            ));
          })}
        </svg>
        {/* single points (a one-bucket period, or isolated values) need a dot to be seen */}
        {series.map((s) => s.values.map((v, j) => v !== null && (s.values[j - 1] ?? null) === null && (s.values[j + 1] ?? null) === null && (
          <span key={`${s.key}-${j}`} className="pointer-events-none absolute h-2 w-2 -translate-x-1/2 translate-y-1/2 rounded-full" style={{ left: `${x(j)}%`, bottom: `${(v / max) * 100}%`, background: s.color }} />
        )))}
        <div className="absolute inset-0" onMouseLeave={() => setHover(null)}>
          {labels.map((l, j) => (
            <div key={j} className="absolute inset-y-0" style={{ left: `${n === 1 ? 0 : x(j) - 50 / (n - 1)}%`, width: `${n === 1 ? 100 : 100 / (n - 1)}%` }} onMouseEnter={() => setHover(j)}>
              {hover === j && (
                <>
                  <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-fg/20" />
                  {series.map((s) => s.values[j] !== null && (
                    <span key={s.key} className="pointer-events-none absolute left-1/2 h-2.5 w-2.5 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-card" style={{ bottom: `${((s.values[j] ?? 0) / max) * 100}%`, background: s.color }} />
                  ))}
                  <Tooltip title={longLabels?.[j] ?? l} right={j > n / 2} rows={series.map((s) => ({ key: s.key, color: s.color, label: s.label, value: formatValue(s.values[j], unit) }))} />
                </>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="relative ml-11 mt-1.5 h-4 text-[10.5px] text-muted-fg">
        {labels.map((l, j) => j % every === 0 && (
          <span key={j} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${x(j)}%` }}>{l}</span>
        ))}
      </div>
    </figure>
  );
}

/** A 12-point-ish trend under a stat tile: de-emphasised line, the latest point in the accent. */
export function Sparkline({ values, className }: { values: Array<number | null>; className?: string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return <div className={cn("h-8", className)} />;
  const max = Math.max(...pts.map((p) => p[1]));
  const min = Math.min(0, ...pts.map((p) => p[1]));
  const n = values.length - 1 || 1;
  const xy = pts.map(([i, v]) => [(i / n) * 100, 28 - ((v - min) / (max - min || 1)) * 24] as const);
  const last = xy[xy.length - 1]!;
  return (
    <svg className={cn("h-8 w-full overflow-visible", className)} viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden>
      <polyline points={xy.map((p) => p.join(",")).join(" ")} fill="none" stroke="hsl(var(--muted-fg) / 0.55)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={last[0]} cy={last[1]} r={3} fill="var(--series-1)" stroke="hsl(var(--card))" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** A change against the previous period, coloured by whether the direction is good for this metric. */
/** "12%" for ordinary changes; "3.4×" once a count has more than tripled (a 5850% reads as noise). */
function relative(change: number, prev: number): string {
  const ratio = (prev + change) / prev;
  if (change > 0 && ratio >= 3) return `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×`;
  return `${Math.round((Math.abs(change) / prev) * 100)}%`;
}

export function Delta({ change, prev, unit, upIsGood, className }: { change: number | null; prev: number | null; unit?: string; upIsGood?: boolean; className?: string }) {
  if (change === null || prev === null) return <span className={cn("text-[11.5px] text-muted-fg", className)}>No earlier data</span>;
  if (change === 0) return <span className={cn("inline-flex items-center gap-1 text-[11.5px] text-muted-fg", className)}><Minus className="h-3 w-3" />Same as before</span>;
  const good = upIsGood === undefined ? null : (change > 0) === upIsGood;
  const text = unit === "percent" ? `${Math.abs(change).toFixed(Math.abs(change) >= 10 ? 0 : 1)} pts`
    : unit === "seconds" ? formatValue(Math.abs(change), unit)
    : prev > 0 ? relative(change, prev) : compact(Math.abs(change), unit);
  return (
    <span className={cn("inline-flex items-center gap-0.5 text-[11.5px] font-medium", good === null ? "text-muted-fg" : good ? "text-success" : "text-danger", className)} title={`Previous period: ${formatValue(prev, unit)}`}>
      {change > 0 ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-3.5 w-3.5" />}
      {text}
    </span>
  );
}

export function KpiTile({ label, value, unit, prev, change, upIsGood, spark, hint, icon, onClick, active, loading }: {
  label: string; value: number | null; unit?: string; prev?: number | null; change?: number | null; upIsGood?: boolean;
  spark?: Array<number | null>; hint?: ReactNode; icon?: ReactNode; onClick?: () => void; active?: boolean; loading?: boolean;
}) {
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn("group flex min-w-0 flex-col rounded-xl border bg-card p-4 text-left shadow-card transition-colors",
        active ? "border-primary ring-1 ring-primary/30" : "border-border", onClick && "hover:border-primary/40")}
    >
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted-fg">
        {icon && <span className="text-muted-fg [&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>}
        <span className="truncate" title={label}>{label}</span>
      </div>
      {loading ? <div className="mt-2 h-7 w-20 animate-pulse rounded bg-muted" /> : (
        <div className="mt-1.5 text-[26px] font-semibold leading-none tracking-tight">{formatValue(value, unit)}</div>
      )}
      <div className="mt-2 flex min-h-[18px] flex-wrap items-center gap-x-1.5 gap-y-0.5">
        {change !== undefined && <Delta change={change ?? null} prev={prev ?? null} unit={unit} upIsGood={upIsGood} />}
        {hint && <span className="min-w-0 text-[11.5px] leading-snug text-muted-fg">{hint}</span>}
      </div>
      {spark && <Sparkline values={spark} className="mt-1" />}
    </Comp>
  );
}

/** Sequential scale for a heatmap cell: one hue (series-1), light to dark; empty cells are the muted surface. */
function heat(v: number | null, max: number, zeroIsData = false) {
  if (v === null || max <= 0 || (v <= 0 && !zeroIsData)) return "hsl(var(--muted))";
  const t = Math.max(0.12, v / max);
  return `color-mix(in oklab, var(--series-1) ${Math.round(t * 100)}%, hsl(var(--card)))`;
}

/** Day-of-week by hour-of-day grid (busiest times), with a value readout per cell. */
export function Heatmap({ rows, cols, value, unit, rowLabel = (r) => r, colLabel = (c) => c }: {
  rows: string[]; cols: string[]; value: (r: string, c: string) => number | null; unit?: string;
  rowLabel?: (r: string) => string; colLabel?: (c: string) => string;
}) {
  const [hover, setHover] = useState<[string, string] | null>(null);
  const pctScale = unit === "percent";
  const max = pctScale ? 100 : Math.max(0, ...rows.flatMap((r) => cols.map((c) => value(r, c) ?? 0)));
  const total = rows.reduce((a, r) => a + cols.reduce((b, c) => b + (value(r, c) ?? 0), 0), 0);
  return (
    <figure className="w-full">
      <div className="grid gap-[2px]" style={{ gridTemplateColumns: `44px repeat(${cols.length}, minmax(0, 1fr))` }}>
        {rows.map((r) => (
          <div key={r} className="contents">
            <div className="flex items-center pr-1 text-[11px] text-muted-fg">{rowLabel(r)}</div>
            {cols.map((c) => {
              const v = value(r, c);
              const on = hover?.[0] === r && hover?.[1] === c;
              return (
                <div key={c} role="img" className={cn("relative h-6 rounded-[3px]", on && "ring-2 ring-fg/60")} style={{ background: heat(v, max, pctScale) }}
                  onMouseEnter={() => setHover([r, c])} onMouseLeave={() => setHover(null)} aria-label={`${rowLabel(r)} ${colLabel(c)}: ${v === null ? "no calls" : formatValue(v, unit)}`}>
                  {on && (
                    <div className={cn("pointer-events-none absolute bottom-full z-20 mb-1 whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] shadow-pop", cols.indexOf(c) > cols.length / 2 ? "right-0" : "left-0")}>
                      <div className="text-muted-fg">{rowLabel(r)}, {colLabel(c)}</div>
                      <div className="font-semibold tabular">{v === null ? "No calls" : formatValue(v, unit)}{v !== null && total > 0 && !pctScale && unit !== "seconds" ? <span className="ml-1.5 font-normal text-muted-fg">{Math.round((v / total) * 100)}% of the period</span> : null}</div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        <div />
        {cols.map((c, i) => <div key={c} className="pt-1 text-center text-[10px] text-muted-fg">{i % 3 === 0 ? colLabel(c) : ""}</div>)}
      </div>
      <div className="mt-3 flex items-center justify-end gap-2 text-[11px] text-muted-fg">
        <span>{pctScale ? "0%" : "Fewer"}</span>
        {[0.12, 0.3, 0.5, 0.75, 1].map((t) => <span key={t} className="h-2.5 w-5 rounded-[2px]" style={{ background: heat(t, 1) }} />)}
        <span>{pctScale ? "100%" : "More"}</span>
      </div>
    </figure>
  );
}

export interface BarItem { key: string; label: ReactNode; value: number | null; sub?: ReactNode; title?: string; onClick?: () => void; active?: boolean }

/** Ranked horizontal bars with the value at the tip; optional click to drill down. */
export function BarList({ items, unit, colorVar = color(0), empty = "Nothing in this period", max: fixedMax }: { items: BarItem[]; unit?: string; colorVar?: string; empty?: string; max?: number }) {
  if (!items.length) return <p className="py-8 text-center text-[13px] text-muted-fg">{empty}</p>;
  const max = fixedMax ?? Math.max(1, ...items.map((i) => i.value ?? 0));
  return (
    <ul className="space-y-1">
      {items.map((it) => {
        const Comp = it.onClick ? "button" : "div";
        return (
          <li key={it.key}>
            <Comp type={it.onClick ? "button" : undefined} onClick={it.onClick} title={it.title}
              className={cn("grid w-full grid-cols-[minmax(0,38%)_minmax(0,1fr)] items-center gap-3 rounded-md px-1.5 py-1 text-left", it.onClick && "hover:bg-muted", it.active && "bg-primary/10")}>
              <span className="min-w-0">
                <span className="block truncate text-[12.5px] font-medium">{it.label}</span>
                {it.sub && <span className="block truncate text-[11px] text-muted-fg">{it.sub}</span>}
              </span>
              <span className="flex min-w-0 items-center gap-2">
                <span className="h-3 rounded-r-[4px]" style={{ width: `${Math.max(0, ((it.value ?? 0) / max) * 100) * 0.82}%`, minWidth: (it.value ?? 0) > 0 ? 3 : 0, background: colorVar }} />
                <span className="shrink-0 text-[12px] font-semibold tabular">{formatValue(it.value, unit)}</span>
              </span>
            </Comp>
          </li>
        );
      })}
    </ul>
  );
}

export interface Part { key: string; label: string; value: number; color: string }

/** One whole split into parts: a tall segmented bar with shares inside, and a legend with counts. */
export function SegmentedBar({ parts, unit }: { parts: Part[]; unit?: string }) {
  const [hover, setHover] = useState<string | null>(null);
  const total = parts.reduce((a, p) => a + p.value, 0);
  if (total <= 0) return <p className="py-4 text-center text-[13px] text-muted-fg">Nothing in this period</p>;
  return (
    <figure className="w-full">
      <div className="flex h-7 w-full gap-[2px]" role="img" aria-label={parts.map((p) => `${p.label} ${formatValue(p.value, unit)} (${Math.round((p.value / total) * 100)}%)`).join(", ")}>
        {parts.filter((p) => p.value > 0).map((p) => {
          const share = p.value / total;
          return (
            <div key={p.key} className="relative flex min-w-[3px] items-center overflow-visible rounded-[4px] px-2 text-[11.5px] font-semibold text-white transition-opacity"
              style={{ flexGrow: p.value, flexBasis: 0, background: p.color, opacity: hover === null || hover === p.key ? 1 : 0.5 }}
              onMouseEnter={() => setHover(p.key)} onMouseLeave={() => setHover(null)}>
              {share >= 0.09 && <span className="rounded-[3px] bg-card/90 px-1 leading-4 text-fg tabular">{Math.round(share * 100)}%</span>}
              {hover === p.key && (
                <div className="pointer-events-none absolute bottom-full left-0 z-20 mb-1 whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] font-normal text-fg shadow-pop">
                  {p.label}: <span className="font-semibold tabular">{formatValue(p.value, unit)}</span> <span className="text-muted-fg">({(share * 100).toFixed(1)}%)</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-x-5 gap-y-1.5">
        {parts.map((p) => (
          <div key={p.key} className="flex min-w-0 items-center gap-1.5 text-[12px]">
            <span className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: p.color }} />
            <span className="truncate text-muted-fg">{p.label}</span>
            <span className="ml-auto font-semibold tabular">{formatValue(p.value, unit)}</span>
          </div>
        ))}
      </div>
    </figure>
  );
}

/** Thin meter for a percentage against a target (service level in tables). */
export function Meter({ value, target, className }: { value: number | null; target?: number; className?: string }) {
  const v = value ?? 0;
  const tone = value === null ? "bg-muted" : target === undefined ? "bg-primary" : v >= target ? "bg-success" : v >= target - 15 ? "bg-warning" : "bg-danger";
  return (
    <div className={cn("relative h-1.5 w-full rounded-full bg-muted", className)}>
      <div className={cn("h-full rounded-full", tone)} style={{ width: `${Math.min(100, Math.max(0, v))}%` }} />
      {target !== undefined && <div className="absolute -top-0.5 h-2.5 w-px bg-fg/50" style={{ left: `${target}%` }} />}
    </div>
  );
}

/** Thin segmented bar (a row's time split) with a hover readout. */
export function ThinStack({ parts, unit }: { parts: Part[]; unit?: string }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  if (total <= 0) return <div className="h-2 w-full rounded-full bg-muted" />;
  return (
    <div className="flex h-2 w-full gap-[2px]" title={parts.filter((p) => p.value > 0).map((p) => `${p.label}: ${formatValue(p.value, unit)} (${Math.round((p.value / total) * 100)}%)`).join("\n")}>
      {parts.filter((p) => p.value > 0).map((p) => <div key={p.key} className="min-w-[2px] rounded-full" style={{ flexGrow: p.value, flexBasis: 0, background: p.color }} />)}
    </div>
  );
}
