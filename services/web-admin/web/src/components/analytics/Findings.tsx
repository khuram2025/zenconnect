import { AlertTriangle, ArrowRight, CheckCircle2, Info } from "lucide-react";
import { cn } from "@/lib/cn";
import { num, parseYmd, type RResult, type Row } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/**
 * "Needs attention": daily checks of every queue against fixed thresholds, grouped by queue and check.
 * Input is one row per queue per day (metrics offered, service_level_pct, abandon_rate_pct, max_wait_seconds,
 * abandoned). Days with fewer than MIN_OFFERED contacts are skipped so one bad call doesn't raise an alarm.
 */
export const THRESHOLDS = { serviceLevel: 80, abandonRate: 10, longWait: 120 } as const;
const MIN_OFFERED = 5;

export interface Finding {
  key: string; queueId: string; queue: string; check: string; severity: "high" | "medium";
  days: number; streak: number; latest: string; detail: string;
}

interface Check { id: string; title: string; bad: (r: Row) => boolean; high: (r: Row) => boolean; detail: (r: Row, q: string) => string }

const CHECKS: Check[] = [
  {
    id: "sl", title: "Service level below target",
    bad: (r) => (num(r, "service_level_pct") ?? 100) < THRESHOLDS.serviceLevel,
    high: (r) => (num(r, "service_level_pct") ?? 100) < THRESHOLDS.serviceLevel - 20,
    detail: (r, q) => `${q} answered ${formatValue(num(r, "service_level_pct"), "percent")} of ${formatValue(num(r, "offered"), "count")} contacts within target (goal ${THRESHOLDS.serviceLevel}%)`,
  },
  {
    id: "abandon", title: "Too many callers hanging up",
    bad: (r) => (num(r, "abandon_rate_pct") ?? 0) > THRESHOLDS.abandonRate,
    high: (r) => (num(r, "abandon_rate_pct") ?? 0) > THRESHOLDS.abandonRate * 2,
    detail: (r, q) => `${formatValue(num(r, "abandoned"), "count")} of ${formatValue(num(r, "offered"), "count")} callers to ${q} hung up while waiting (${formatValue(num(r, "abandon_rate_pct"), "percent")}, limit ${THRESHOLDS.abandonRate}%)`,
  },
  {
    id: "wait", title: "Callers waiting too long",
    bad: (r) => (num(r, "max_wait_seconds") ?? 0) >= THRESHOLDS.longWait,
    high: (r) => (num(r, "max_wait_seconds") ?? 0) >= THRESHOLDS.longWait * 2.5,
    detail: (r, q) => `Longest wait in ${q} was ${formatValue(num(r, "max_wait_seconds"), "seconds")} (limit ${formatValue(THRESHOLDS.longWait, "seconds")})`,
  },
];

const dayMs = 86_400_000;
const nice = (d: string) => parseYmd(d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export function computeFindings(r: RResult | undefined): Finding[] {
  const byQueue = new Map<string, { name: string; rows: Array<Row> }>();
  for (const row of r?.rows ?? []) {
    const id = String(row.queue_id ?? "");
    if (!id || !row.day || (num(row, "offered") ?? 0) < MIN_OFFERED) continue;
    if (!byQueue.has(id)) byQueue.set(id, { name: String(row.queue ?? "Queue"), rows: [] });
    byQueue.get(id)!.rows.push(row);
  }
  const out: Finding[] = [];
  for (const [qid, { name, rows }] of byQueue) {
    rows.sort((a, b) => String(a.day).localeCompare(String(b.day)));
    for (const c of CHECKS) {
      const bad = rows.filter(c.bad);
      if (!bad.length) continue;
      const last = bad[bad.length - 1]!;
      // Consecutive reported days ending on the latest bad day (days without traffic don't break a run).
      let streak = 0;
      for (let i = rows.indexOf(last); i >= 0 && c.bad(rows[i]!); i--) streak++;
      const worst = bad.some(c.high);
      out.push({
        key: `${qid}:${c.id}`, queueId: qid, queue: name, check: c.title, severity: worst ? "high" : "medium",
        days: bad.length, streak, latest: String(last.day), detail: c.detail(last, name),
      });
    }
  }
  return out.sort((a, b) => (a.severity === b.severity ? b.days - a.days || b.latest.localeCompare(a.latest) : a.severity === "high" ? -1 : 1));
}

export function FindingsList({ items, max, onOpen, totalDays }: { items: Finding[]; max?: number; onOpen?: (queueId: string) => void; totalDays?: number }) {
  if (!items.length) {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-success/5 px-3 py-3 text-[13px] text-success">
        <CheckCircle2 className="h-4 w-4" />Every queue stayed within its targets on every busy day of this period.
      </div>
    );
  }
  const shown = max ? items.slice(0, max) : items;
  return (
    <div className="space-y-2">
      {shown.map((f) => (
        <div key={f.key} className={cn("flex flex-wrap items-start gap-3 rounded-lg border px-3.5 py-2.5", f.severity === "high" ? "border-danger/25 bg-danger/[0.03]" : "border-warning/25 bg-warning/[0.03]")}>
          <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", f.severity === "high" ? "text-danger" : "text-warning")} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={f.severity === "high" ? "danger" : "warning"}>{f.severity === "high" ? "High" : "Medium"}</Badge>
              <span className="text-[13px] font-semibold">{f.queue} · {f.check}</span>
            </div>
            <p className="mt-1 text-[12px] text-muted-fg">
              {f.streak > 1 ? `${f.streak} busy days in a row` : "latest busy day"}
              {f.days > f.streak ? ` · ${f.days} days in this period${totalDays ? ` of ${totalDays}` : ""}` : ""} · latest {nice(f.latest)} · {f.detail}
            </p>
          </div>
          {onOpen && <Button variant="ghost" size="sm" onClick={() => onOpen(f.queueId)}>Open queue<ArrowRight className="h-3.5 w-3.5" /></Button>}
        </div>
      ))}
      <p className="flex items-center gap-1.5 pt-1 text-[11.5px] text-muted-fg">
        <Info className="h-3.5 w-3.5" />
        Checked per day with {MIN_OFFERED}+ contacts: service level under {THRESHOLDS.serviceLevel}%, abandon rate over {THRESHOLDS.abandonRate}%, a wait over {formatValue(THRESHOLDS.longWait, "seconds")}.
        {max && items.length > max ? ` ${items.length - max} more on the Queues tab.` : ""}
      </p>
    </div>
  );
}

export const findingsQuery = { metrics: ["offered", "abandoned", "service_level_pct", "abandon_rate_pct", "max_wait_seconds"], dimensions: ["queue", "day"], limit: 1000 };
export const daysBetween = (r: RResult | undefined) => (r ? Math.round((Date.parse(r.period.to) - Date.parse(r.period.from)) / dayMs) : undefined);
