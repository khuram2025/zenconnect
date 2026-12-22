import { displayZone } from "@/lib/zone";
import { AlertTriangle, ArrowRight, CheckCircle2, Info } from "lucide-react";
import { cn } from "@/lib/cn";
import { num, parseYmd, type RResult, type Row } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import type { QueueTarget, QueueTargetMap } from "@/lib/queueTargets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/**
 * "Needs attention": daily checks of every queue against its own targets (P1-10: service level goal and
 * abandon limit, set per queue), or the reference thresholds below when a queue has none, grouped by queue and check.
 * Input is one row per queue per day (metrics offered, service_level_pct, abandon_rate_pct, max_wait_seconds,
 * abandoned). Days with fewer than MIN_OFFERED contacts are skipped so one bad call doesn't raise an alarm.
 */
export const THRESHOLDS = { serviceLevel: 80, abandonRate: 10, longWait: 120 } as const;
const MIN_OFFERED = 5;

export interface Finding {
  key: string; queueId: string; queue: string; check: string; severity: "high" | "medium";
  days: number; streak: number; latest: string; detail: string;
}


interface Limits { sl: number; slOwn: boolean; ab: number; abOwn: boolean }
const limitsFor = (t: QueueTarget | undefined): Limits => ({
  sl: t?.goal ?? THRESHOLDS.serviceLevel, slOwn: t?.goal != null,
  ab: t?.limit ?? THRESHOLDS.abandonRate, abOwn: t?.limit != null,
});

interface Check { id: string; title: string; bad: (r: Row, l: Limits) => boolean; high: (r: Row, l: Limits) => boolean; detail: (r: Row, q: string, l: Limits) => string }

const CHECKS: Check[] = [
  {
    id: "sl", title: "Service level below target",
    bad: (r, l) => (num(r, "service_level_pct") ?? 100) < l.sl,
    high: (r, l) => (num(r, "service_level_pct") ?? 100) < l.sl - 20,
    detail: (r, q, l) => `${q} answered ${formatValue(num(r, "service_level_pct"), "percent")} of ${formatValue(num(r, "offered"), "count")} contacts within target (${l.slOwn ? `the queue's goal is ${l.sl}%` : `${l.sl}% reference; no goal set for this queue`})`,
  },
  {
    id: "abandon", title: "Too many callers hanging up",
    bad: (r, l) => (num(r, "abandon_rate_pct") ?? 0) > l.ab,
    high: (r, l) => (num(r, "abandon_rate_pct") ?? 0) > Math.max(l.ab * 2, l.ab + 5),
    detail: (r, q, l) => `${formatValue(num(r, "abandoned"), "count")} of ${formatValue(num(r, "offered"), "count")} callers to ${q} hung up while waiting (${formatValue(num(r, "abandon_rate_pct"), "percent")}, ${l.abOwn ? `the queue's limit is ${l.ab}%` : `${l.ab}% reference; no limit set`})`,
  },
  {
    id: "wait", title: "Callers waiting too long",
    bad: (r) => (num(r, "max_wait_seconds") ?? 0) >= THRESHOLDS.longWait,
    high: (r) => (num(r, "max_wait_seconds") ?? 0) >= THRESHOLDS.longWait * 2.5,
    detail: (r, q) => `Longest wait in ${q} was ${formatValue(num(r, "max_wait_seconds"), "seconds")} (limit ${formatValue(THRESHOLDS.longWait, "seconds")})`,
  },
];

const dayMs = 86_400_000;
const nice = (d: string) => parseYmd(d).toLocaleDateString("en-GB", { timeZone: displayZone(), day: "numeric", month: "short" });

export function computeFindings(r: RResult | undefined, targets?: QueueTargetMap): Finding[] {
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
    const l = limitsFor(targets?.get(qid));
    for (const c of CHECKS) {
      const isBad = (row: Row) => c.bad(row, l);
      const bad = rows.filter(isBad);
      if (!bad.length) continue;
      const last = bad[bad.length - 1]!;
      // Consecutive reported days ending on the latest bad day (days without traffic don't break a run).
      let streak = 0;
      for (let i = rows.indexOf(last); i >= 0 && isBad(rows[i]!); i--) streak++;
      const worst = bad.some((row) => c.high(row, l));
      out.push({
        key: `${qid}:${c.id}`, queueId: qid, queue: name, check: c.title, severity: worst ? "high" : "medium",
        days: bad.length, streak, latest: String(last.day), detail: c.detail(last, name, l),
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
        Checked per day with {MIN_OFFERED}+ contacts against each queue's own service level goal and abandon limit (else {THRESHOLDS.serviceLevel}% and {THRESHOLDS.abandonRate}% as references), and a wait over {formatValue(THRESHOLDS.longWait, "seconds")}.
        {max && items.length > max ? ` ${items.length - max} more on the Queues tab.` : ""}
      </p>
    </div>
  );
}

export const findingsQuery = { metrics: ["offered", "abandoned", "service_level_pct", "abandon_rate_pct", "max_wait_seconds"], dimensions: ["queue", "day"], limit: 1000 };
export const daysBetween = (r: RResult | undefined) => (r ? Math.round((Date.parse(r.period.to) - Date.parse(r.period.from)) / dayMs) : undefined);
