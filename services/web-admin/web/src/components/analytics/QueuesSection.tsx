import { useMemo, useState } from "react";
import { ArrowDown, ArrowRight, ArrowUp, ListOrdered, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { zoneName } from "@/lib/zone";
import { grainFor, labelsOf, num, seriesOf, useBatch, type PeriodSel, type Row, type Spec } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { BarList, Columns, Heatmap, Lines, Meter, SegmentedBar, Sparkline, color } from "@/components/charts/analytics";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { useQueueTargets } from "@/lib/queueTargets";
import { computeFindings, daysBetween, findingsQuery, FindingsList } from "./Findings";
import { Freshness } from "./OverviewSection";
import { Badge } from "@/components/ui/badge";
import { Delta } from "@/components/charts/analytics";
import { Guard, HOURS, KpiRow, Panel, WEEKDAYS, heatLookup, timeAxis, type Go, type KpiDef } from "./common";

const KPIS: KpiDef[] = [
  { key: "offered", label: "Offered", hint: (t) => `${formatValue(num(t, "answered"), "count")} answered` },
  { key: "service_level_pct", label: "Service level", unit: "percent" },
  { key: "answer_rate_pct", label: "Answer rate", unit: "percent" },
  { key: "abandoned", label: "Abandoned", hint: (t) => `${formatValue(num(t, "short_abandoned"), "count")} short abandons` },
  { key: "abandon_rate_pct", label: "Abandon rate", unit: "percent" },
  { key: "asa_seconds", label: "Average speed of answer", unit: "seconds" },
  { key: "avg_abandon_wait_seconds", label: "Average wait before hanging up", unit: "seconds" },
  { key: "max_wait_seconds", label: "Longest wait", unit: "seconds" },
  { key: "aht_seconds", label: "Average handle time", unit: "seconds" },
  { key: "overflowed", label: "Overflowed", hint: () => "sent on to another queue" },
];
const WAIT_BANDS = ["0-10s", "10-20s", "20-30s", "30-60s", "1-2m", "2-5m", "5m+"];
const CHANNEL: Record<string, string> = { voice: "Phone", chat: "Web chat", whatsapp: "WhatsApp", email: "Email", sms: "SMS", messenger: "Messenger", instagram: "Instagram", telegram: "Telegram" };

type SortKey = "queue" | "offered" | "answered" | "answer_rate_pct" | "abandoned" | "service_level_pct" | "abandon_rate_pct" | "asa_seconds" | "aht_seconds" | "max_wait_seconds";

export function QueuesSection({ tid, sel, queue, setQueue, go }: { tid: string; sel: PeriodSel; queue: string | null; setQueue: (q: string | null) => void; go: Go }) {
  const g = grainFor(sel);
  const filters = queue ? [{ dimension: "queue", values: [queue] }] : undefined;
  const queries = useMemo<Record<string, Spec>>(() => ({
    kpi: { metrics: ["offered", "answered", "abandoned", "short_abandoned", "overflowed", "service_level_pct", "answer_rate_pct",
      "abandon_rate_pct", "asa_seconds", "avg_abandon_wait_seconds", "max_wait_seconds", "aht_seconds"], compare: "previous_period", filters },
    trend: { metrics: ["offered", "answered", "abandoned", "overflowed", "service_level_pct", "answer_rate_pct", "abandon_rate_pct",
      "asa_seconds", "avg_abandon_wait_seconds", "max_wait_seconds", "aht_seconds"], dimensions: [g], filters },
    table: { metrics: ["offered", "answered", "abandoned", "answer_rate_pct", "service_level_pct", "abandon_rate_pct", "asa_seconds", "aht_seconds", "max_wait_seconds"],
      dimensions: ["queue"], compare: "previous_period" },
    findings: findingsQuery,
    spark: { metrics: ["offered"], dimensions: ["queue", g], limit: 1000 },
    waits: { metrics: ["answered", "abandoned"], dimensions: ["wait_band"], filters },
    heat: { metrics: ["offered"], dimensions: ["day_of_week", "hour_of_day"], filters },
    agents: { metrics: ["handled", "aht_seconds"], dimensions: ["agent"], sort: [{ field: "handled", desc: true }], limit: 12, filters },
    channels: { metrics: ["offered"], dimensions: ["channel"], filters },
  }), [g, queue]);
  const q = useBatch(tid, "queues", sel, queries);
  const b = q.data;
  const loading = q.isLoading;
  const r = (k: string) => b?.[k]?.result;
  const err = (k: string) => b?.[k]?.error ?? (q.error ? (q.error as Error).message : undefined);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "offered", desc: true });

  const trend = r("trend");
  const ax = timeAxis(trend, g);
  const axisRaw = labelsOf(trend, g);
  const sparks = useMemo(() => {
    const m = new Map<string, Map<string, number>>();
    for (const row of r("spark")?.rows ?? []) {
      const id = String(row.queue_id ?? "");
      if (!m.has(id)) m.set(id, new Map());
      m.get(id)!.set(String(row[g] ?? ""), num(row, "offered") ?? 0);
    }
    return m;
  }, [b, g]);

  const rows = [...(r("table")?.rows ?? [])].filter((row) => row.queue_id).sort((a, z) => {
    const av = sort.key === "queue" ? String(a.queue ?? "") : num(a, sort.key) ?? -1;
    const zv = sort.key === "queue" ? String(z.queue ?? "") : num(z, sort.key) ?? -1;
    const c = av < zv ? -1 : av > zv ? 1 : 0;
    return sort.desc ? -c : c;
  });
  const queueName = queue ? String(rows.find((row) => row.queue_id === queue)?.queue ?? "This queue") : null;
  const waitRows = r("waits")?.rows ?? [];
  const wait = (k: string) => WAIT_BANDS.map((w) => num(waitRows.find((row) => row.wait_band === w), k) ?? 0);
  const channelParts = (r("channels")?.rows ?? []).filter((row) => row.channel).map((row, i) => ({
    key: String(row.channel), label: CHANNEL[String(row.channel)] ?? String(row.channel), value: num(row, "offered") ?? 0, color: color(i),
  }));
  const none = !loading && !err("table") && rows.length === 0;
  const targets = useQueueTargets(tid).data;
  const findings = computeFindings(r("findings"), targets);
  const findingCount = new Map<string, number>();
  for (const f of findings) findingCount.set(f.queueId, (findingCount.get(f.queueId) ?? 0) + 1);
  const myFindings = queue ? findings.filter((f) => f.queueId === queue) : findings;

  const head = (key: SortKey, label: string, right = true) => (
    <Th className={cn(right && "text-right")}>
      <button type="button" className="inline-flex items-center gap-1 uppercase hover:text-fg" onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "queue" }))}>
        {label}{sort.key === key && (sort.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
      </button>
    </Th>
  );

  if (none) {
    return <Card><EmptyState icon={<ListOrdered />} title="No queue calls in this period" description="Queue figures appear once callers reach a queue. Try a longer period, or check All calls for every call." action={<Button variant="secondary" onClick={() => go("calls")}>Open all calls</Button>} /></Card>;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" onClick={() => setQueue(null)} className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", !queue ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>All queues</button>
        {[...(r("table")?.rows ?? [])].filter((row) => row.queue_id).sort((a, z) => String(a.queue).localeCompare(String(z.queue))).map((row) => (
          <button key={String(row.queue_id)} type="button" onClick={() => setQueue(String(row.queue_id))}
            className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", queue === row.queue_id ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
            {String(row.queue)}
          </button>
        ))}
        {queue && <Button variant="ghost" size="sm" onClick={() => setQueue(null)}><X className="h-3.5 w-3.5" />Clear</Button>}
      </div>

      <KpiRow defs={KPIS} b={b} kpiKey="kpi" trendKey="trend" loading={loading} cols="lg:grid-cols-5" />

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7" title={queueName ? `${queueName}: contacts` : "Contacts"} description={`Per ${g}: answered, abandoned and sent on`}>
          <Guard loading={loading} error={err("trend")} height={230}>
            <Columns labels={ax.labels} longLabels={ax.long} height={230} totalLabel="Offered" series={[
              { key: "answered", label: "Answered", values: seriesOf(trend, "answered"), color: color(0) },
              { key: "abandoned", label: "Abandoned", values: seriesOf(trend, "abandoned"), color: color(1) },
              { key: "overflowed", label: "Overflowed", values: seriesOf(trend, "overflowed"), color: color(3) },
            ]} />
          </Guard>
        </Panel>
        <Panel className="lg:col-span-5" title="Service level" description="Share answered within target, and share abandoned">
          <Guard loading={loading} error={err("trend")} height={230}>
            <Lines labels={ax.labels} longLabels={ax.long} unit="percent" max={100} height={210} series={[
              { key: "sl", label: "Service level", values: seriesOf(trend, "service_level_pct"), color: color(0) },
              { key: "ab", label: "Abandon rate", values: seriesOf(trend, "abandon_rate_pct"), color: color(1), area: false },
            ]} />
          </Guard>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-5" title="Waiting times" description="How long callers waited before an answer, or before hanging up">
          <Guard loading={loading} error={err("waits")} height={220}>
            <Columns stacked={false} labels={WAIT_BANDS} height={200} series={[
              { key: "answered", label: "Answered", values: wait("answered"), color: color(0) },
              { key: "abandoned", label: "Abandoned", values: wait("abandoned"), color: color(1) },
            ]} />
            {(() => {
              const ab = wait("abandoned");
              const total = ab.reduce((x, y) => x + y, 0);
              return total > 0 ? <p className="mt-3 text-[12.5px] text-muted-fg"><span className="font-semibold text-fg">{Math.round(((ab[0]! + ab[1]! + ab[2]!) / total) * 100)}%</span> of callers who hung up did so within 30 seconds.</p> : null;
            })()}
          </Guard>
        </Panel>
        <Panel className="lg:col-span-7" title="When callers arrive" description={`Contacts offered by day and hour (${zoneName()})`}>
          <Guard loading={loading} error={err("heat")} height={220}>
            <Heatmap rows={WEEKDAYS} cols={HOURS} value={heatLookup(r("heat"), "offered")} rowLabel={(d) => d.slice(0, 3)} colLabel={(h) => h.slice(0, 2)} />
          </Guard>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-8" title="Wait and handle time" description={`Per ${g}`}>
          <Guard loading={loading} error={err("trend")}>
            <Lines labels={ax.labels} longLabels={ax.long} unit="seconds" series={[
              { key: "asa", label: "Speed of answer", values: seriesOf(trend, "asa_seconds"), color: color(0) },
              { key: "abw", label: "Wait before hanging up", values: seriesOf(trend, "avg_abandon_wait_seconds"), color: color(1), area: false },
              { key: "aht", label: "Handle time", values: seriesOf(trend, "aht_seconds"), color: color(2), area: false },
            ]} />
          </Guard>
        </Panel>
        <div className="flex flex-col gap-4 lg:col-span-4">
          <Panel title={queueName ? `Agents on ${queueName}` : "Agents"} description="Contacts handled, average handle time"
            action={<Button variant="ghost" size="sm" onClick={() => go("agents")}>All agents <ArrowRight className="h-3.5 w-3.5" /></Button>}>
            <Guard loading={loading} error={err("agents")}>
              <BarList colorVar={color(2)} items={(r("agents")?.rows ?? []).filter((row) => row.agent_id).map((row) => ({
                key: String(row.agent_id), label: String(row.agent), value: num(row, "handled"),
                sub: `${formatValue(num(row, "aht_seconds"), "seconds")} average handle time`,
                onClick: () => go("agents", { agent: String(row.agent_id) }),
              }))} />
            </Guard>
          </Panel>
          {channelParts.length > 1 && (
            <Panel title="Channels" description="Contacts by how customers reached you">
              <SegmentedBar parts={channelParts} />
            </Panel>
          )}
        </div>
      </div>

      <Panel title="Needs attention" description={`${myFindings.length} finding${myFindings.length === 1 ? "" : "s"} · daily checks against targets, grouped by queue and check`}>
        <Guard loading={loading} error={err("findings")}>
          <FindingsList items={myFindings} totalDays={daysBetween(r("findings"))} onOpen={queue ? undefined : (id) => setQueue(id)} />
        </Guard>
      </Panel>

      <Card className="overflow-hidden">
        <div className="px-5 pb-3 pt-4">
          <h3 className="text-[14px] font-semibold tracking-tight">Queue comparison</h3>
          <p className="mt-0.5 text-[12.5px] text-muted-fg">Click a queue to see it on its own. The marker on each service level bar is the queue's goal, or 80% as a reference when it has none.</p>
        </div>
        <Guard loading={loading} error={err("table")}>
          <Table>
            <thead>
              <tr>
                {head("queue", "Queue", false)}
                <Th className="w-32">Trend</Th>
                {head("offered", "Offered")}
                {head("answered", "Answered")}
                {head("answer_rate_pct", "Answer rate")}
                {head("abandoned", "Abandoned")}
                {head("service_level_pct", "Service level")}
                {head("abandon_rate_pct", "Abandon %")}
                {head("asa_seconds", "ASA")}
                {head("aht_seconds", "AHT")}
                {head("max_wait_seconds", "Longest wait")}
              </tr>
            </thead>
            <tbody>
              {rows.map((row: Row) => {
                const id = String(row.queue_id);
                const sp = sparks.get(id);
                return (
                  <tr key={id} onClick={() => setQueue(queue === id ? null : id)} className={cn("cursor-pointer", queue === id ? "bg-primary/5" : "hover:bg-subtle/60")}>
                    <Td className="font-medium">
                      <span className="flex items-center gap-2">{String(row.queue)}
                        {(findingCount.get(id) ?? 0) > 0 && <Badge tone="danger" title="Findings in this period">{findingCount.get(id)}</Badge>}
                      </span>
                    </Td>
                    <Td className="py-1.5"><Sparkline values={axisRaw.map((l) => sp?.get(l) ?? 0)} className="h-7 w-28" /></Td>
                    <Td className="text-right tabular">{formatValue(num(row, "offered"), "count")}</Td>
                    <Td className="text-right tabular">{formatValue(num(row, "answered"), "count")}</Td>
                    <Td className="text-right">
                      <div className="flex flex-col items-end gap-0.5">
                        <span className="tabular">{formatValue(num(row, "answer_rate_pct"), "percent")}</span>
                        <Delta change={num(row, "answer_rate_pct_change")} prev={num(row, "answer_rate_pct_previous")} unit="percent" upIsGood />
                      </div>
                    </Td>
                    <Td className="text-right tabular">{formatValue(num(row, "abandoned"), "count")}</Td>
                    <Td className="text-right">
                      <div className="ml-auto flex w-36 items-center gap-2">
                        <Meter value={num(row, "service_level_pct")} target={targets?.get(String(row.queue_id))?.goal ?? 80} />
                        <span className="w-10 shrink-0 text-right tabular">{formatValue(num(row, "service_level_pct"), "percent")}</span>
                      </div>
                    </Td>
                    <Td className="text-right tabular">{formatValue(num(row, "abandon_rate_pct"), "percent")}</Td>
                    <Td className="text-right tabular">{formatValue(num(row, "asa_seconds"), "seconds")}</Td>
                    <Td className="text-right tabular">{formatValue(num(row, "aht_seconds"), "seconds")}</Td>
                    <Td className="text-right tabular">{formatValue(num(row, "max_wait_seconds"), "seconds")}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Guard>
      </Card>
      <Freshness at={q.dataUpdatedAt} />
    </div>
  );
}
