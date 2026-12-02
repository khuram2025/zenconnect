import { useState } from "react";

/**
 * Single-series column chart (magnitude over time). One hue, thin columns with 4px
 * rounded tops anchored to the baseline, 2px gaps, recessive grid, per-column hover
 * tooltip with a hit target taller than the mark. A single series needs no legend:
 * the card title names it.
 */
export function BarChart({ data, height = 168, label, formatX }: {
  data: Array<{ x: number | string; y: number }>;
  height?: number;
  label: string;
  formatX: (x: number | string) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.y));
  const nice = niceMax(max);
  const ticks = [0, nice / 2, nice];
  const w = 100 / data.length;

  return (
    <figure className="relative" aria-label={label}>
      <div className="relative ml-7" style={{ height }}>
        {ticks.map((t) => (
          <div key={t} className="absolute inset-x-0 border-t border-dashed border-border" style={{ bottom: `${(t / nice) * 100}%` }}>
            <span className="absolute -left-7 -translate-y-1/2 text-[10.5px] tabular text-muted-fg">{t}</span>
          </div>
        ))}
        <div className="absolute inset-0 flex items-end">
          {data.map((d, i) => (
            <div
              key={i}
              className="relative flex h-full items-end justify-center px-[1px]"
              style={{ width: `${w}%` }}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
            >
              <div
                className="w-full max-w-[18px] rounded-t-[4px] bg-primary transition-opacity"
                style={{ height: `${(d.y / nice) * 100}%`, minHeight: d.y > 0 ? 2 : 0, opacity: hover === null || hover === i ? 1 : 0.45 }}
              />
              {hover === i && (
                <div className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] shadow-pop">
                  <div className="text-muted-fg">{formatX(d.x)}</div>
                  <div className="font-semibold tabular">{d.y} {d.y === 1 ? "call" : "calls"}</div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="ml-7 mt-1.5 flex justify-between text-[10.5px] text-muted-fg">
        <span>{formatX(data[0]?.x ?? "")}</span>
        <span>{formatX(data[Math.floor(data.length / 2)]?.x ?? "")}</span>
        <span>{formatX(data[data.length - 1]?.x ?? "")}</span>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <tbody>{data.map((d, i) => <tr key={i}><th>{formatX(d.x)}</th><td>{d.y}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}

function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return Math.max(2, m * p);
  return v;
}
