import { cn } from "@/lib/cn";

/** Percentage ring (deck: "AI resolved 62%"). The number sits inside; the ring is decoration. */
export function Ring({ value, label, size = 64, stroke = 7, color = "var(--series-1)", className }: {
  value: number | null; label: string; size?: number; stroke?: number; color?: string; className?: string;
}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(100, value ?? 0));
  return (
    <figure className={cn("inline-flex flex-col items-center gap-1", className)} role="img" aria-label={`${label}: ${value === null ? "no data" : `${Math.round(v)}%`}`}>
      <span className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
        <svg width={size} height={size} className="-rotate-90" aria-hidden>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="hsl(var(--muted))" strokeWidth={stroke} />
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(v / 100) * c} ${c}`} />
        </svg>
        <span className="absolute text-[13px] font-semibold tabular" aria-hidden>{value === null ? "–" : `${Math.round(v)}%`}</span>
      </span>
      <figcaption className="text-[11px] text-muted-fg" aria-hidden>{label}</figcaption>
    </figure>
  );
}
