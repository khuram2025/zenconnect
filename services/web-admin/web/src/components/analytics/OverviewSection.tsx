import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { dateTime, phone, time } from "@/lib/format";
import { zoneName } from "@/lib/zone";
import { periodRange } from "@/lib/analytics";
import { Badge } from "@/components/ui/badge";
import { Table, Td, Th } from "@/components/ui/misc";
import { useQueueTargets } from "@/lib/queueTargets";
import { computeFindings, daysBetween, findingsQuery, FindingsList } from "./Findings";
import type { CallItem } from "./AllCallsSection";
import { ArrowRight, Clock, Hourglass, PhoneIncoming, PhoneMissed, PhoneOutgoing, Phone, Repeat, Timer } from "lucide-react";
import { grainFor, num, seriesOf, useBatch, type PeriodSel, type Spec } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { BarList, Columns, Heatmap, Lines, SegmentedBar, color } from "@/components/charts/analytics";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Guard, HOURS, KpiRow, Panel, Segmented, WEEKDAYS, heatLookup, timeAxis, type Go, type KpiDef } from "./common";

const CALL_KPIS: KpiDef[] = [
  { key: "calls", label: "Total calls", icon: <Phone /> },
  { key: "calls_inbound", label: "Inbound", icon: <PhoneIncoming /> },
  { key: "calls_outbound", label: "Outbound", icon: <PhoneOutgoing /> },
  { key: "calls_internal", label: "Internal", icon: <Repeat /> },
  { key: "inbound_answer_rate_pct", label: "Inbound answer rate", unit: "percent",
    hint: (t) => `${formatValue(num(t, "calls_answered"), "count")} answered in all${num(t, "calls_menu_only") ? ` · ${formatValue(num(t, "calls_menu_only"), "count")} reached the menu only, not counted` : ""}` },
  { key: "calls_missed", label: "Missed inbound", icon: <PhoneMissed /> },
  { key: "avg_call_talk_seconds", label: "Average talk time", unit: "seconds", icon: <Clock />,
    hint: (t) => `${formatValue(num(t, "total_call_talk_seconds"), "seconds")} in total` },
  { key: "avg_ring_seconds", label: "Average time to answer", unit: "seconds", icon: <Timer /> },
];

const CC_KPIS: KpiDef[] = [
  { key: "offered", label: "Queue contacts" },
  { key: "service_level_pct", label: "Service level", unit: "percent" },
  { key: "abandon_rate_pct", label: "Abandon rate", unit: "percent" },
  { key: "asa_seconds", label: "Average speed of answer", unit: "seconds" },
  { key: "aht_seconds", label: "Average handle time", unit: "seconds" },
];

export const STATUS_PARTS = [
  { key: "answered", label: "Answered", color: color(0) },
  { key: "menu_only", label: "Reached the menu only", color: color(2) },
  { key: "abandoned", label: "Hung up in queue", color: color(5) },
  { key: "no_answer", label: "Not answered", color: color(1) },
  { key: "busy", label: "Busy", color: color(4) },
  { key: "failed", label: "Failed", color: "hsl(var(--muted-fg))" },
];
export const DIRECTION_PARTS = [
  { key: "calls_inbound", label: "Inbound", color: color(0) },
  { key: "calls_outbound", label: "Outbound", color: color(2) },
  { key: "calls_internal", label: "Internal", color: color(3) },
];
const CLASS_LABEL: Record<string, string> = {
  internal: "Internal", local: "Local", national: "National", mobile: "Mobile", tollfree: "Toll-free", international: "International",
  premium: "Premium rate", emergency: "Emergency", high_risk: "High risk",
};
const BANDS = ["0-30s", "30-60s", "1-3m", "3-5m", "5-10m", "10-30m", "30m+"];
const BAND_LABEL: Record<string, string> = { "0-30s": "< 30s", "30-60s": "30–60s", "1-3m": "1–3 min", "3-5m": "3–5 min", "5-10m": "5–10 min", "10-30m": "10–30 min", "30m+": "30 min +" };

export function OverviewSection({ tid, sel, go }: { tid: string; sel: PeriodSel; go: Go }) {
  const g = grainFor(sel);
  const [volumeBy, setVolumeBy] = useState<"result" | "direction">("result");
  const [heatBy, setHeatBy] = useState<"volume" | "answer">("volume");
  const queries = useMemo<Record<string, Spec>>(() => ({
    kpi: { metrics: ["calls", "calls_inbound", "calls_outbound", "calls_internal", "calls_answered", "calls_menu_only", "calls_missed", "inbound_answer_rate_pct",
      "avg_call_talk_seconds", "avg_ring_seconds", "total_call_talk_seconds", "max_call_talk_seconds"], compare: "previous_period" },
    trend: { metrics: ["calls", "calls_inbound", "calls_outbound", "calls_internal", "calls_answered", "calls_menu_only", "calls_missed",
      "inbound_answer_rate_pct", "avg_call_talk_seconds", "avg_ring_seconds"], dimensions: [g] },
    status: { metrics: ["calls"], dimensions: ["call_status"] },
    heat: { metrics: ["calls", "calls_inbound", "inbound_answer_rate_pct"], dimensions: ["day_of_week", "hour_of_day"] },
    findings: findingsQuery,
    bands: { metrics: ["calls"], dimensions: ["duration_band"] },
    ext: { metrics: ["calls", "calls_answered", "total_call_talk_seconds"], dimensions: ["extension"], sort: [{ field: "calls", desc: true }], limit: 11 },
    trunks: { metrics: ["calls", "total_call_talk_seconds"], dimensions: ["trunk"], sort: [{ field: "calls", desc: true }], limit: 8 },
    classes: { metrics: ["calls"], dimensions: ["call_class"], sort: [{ field: "calls", desc: true }] },
    cc: { metrics: ["offered", "service_level_pct", "abandon_rate_pct", "asa_seconds", "aht_seconds"], compare: "previous_period" },
    cc_trend: { metrics: ["offered", "service_level_pct", "abandon_rate_pct", "asa_seconds", "aht_seconds"], dimensions: [g] },
    queues: { metrics: ["offered", "answered", "abandoned", "service_level_pct"], dimensions: ["queue"], sort: [{ field: "offered", desc: true }], limit: 8 },
  }), [g]);
  const q = useBatch(tid, "overview", sel, queries);
  const b = q.data;
  const loading = q.isLoading;
  const r = (k: string) => b?.[k]?.result;
  const err = (k: string) => b?.[k]?.error ?? (q.error ? String((q.error as Error).message) : undefined);

  const trend = r("trend");
  const ax = timeAxis(trend, g);
  const other = (trend?.rows ?? []).map((row) => Math.max(0, (num(row, "calls") ?? 0) - (num(row, "calls_answered") ?? 0) - (num(row, "calls_menu_only") ?? 0) - (num(row, "calls_missed") ?? 0)));
  const volumeSeries = volumeBy === "result"
    ? [
      { key: "answered", label: "Answered", values: seriesOf(trend, "calls_answered"), color: color(0) },
      { key: "menu_only", label: "Reached the menu only", values: seriesOf(trend, "calls_menu_only"), color: color(2) },
      { key: "missed", label: "Missed inbound", values: seriesOf(trend, "calls_missed"), color: color(1) },
      { key: "other", label: "Outbound or internal not answered", values: other, color: color(3) },
    ]
    : DIRECTION_PARTS.map((p) => ({ key: p.key, label: p.label, values: seriesOf(trend, p.key), color: p.color }));

  const statusRows = r("status")?.rows ?? [];
  const statusParts = STATUS_PARTS.map((p) => ({ ...p, value: num(statusRows.find((row) => row.call_status === p.key), "calls") ?? 0 }));
  const kt = r("kpi")?.totals;
  const dirParts = DIRECTION_PARTS.map((p) => ({ ...p, value: num(kt, p.key) ?? 0 }));
  const heat = heatLookup(r("heat"), heatBy === "volume" ? "calls" : "inbound_answer_rate_pct");
  const targets = useQueueTargets(tid).data;
  const findings = computeFindings(r("findings"), targets);
  const { from, to } = periodRange(sel);
  const recent = useQuery({
    queryKey: ["analytics-recent", tid, sel.tp, sel.from, sel.to],
    queryFn: () => api<{ items: CallItem[] }>(`/tenants/${tid}/analytics/calls?limit=8&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`),
    refetchInterval: 60_000,
  });
  const bandRows = r("bands")?.rows ?? [];
  const bands = BANDS.map((bnd) => num(bandRows.find((row) => row.duration_band === bnd), "calls") ?? 0);

  const cct = r("cc")?.totals;
  const hasQueues = (num(cct, "offered") ?? 0) > 0 || (num(cct, "offered_previous") ?? 0) > 0;
  const ccTrend = r("cc_trend");
  const ccAx = timeAxis(ccTrend, g);

  return (
    <div className="space-y-4">
      <KpiRow defs={CALL_KPIS} b={b} kpiKey="kpi" trendKey="trend" loading={loading} />

      {(findings.length > 0 || err("findings")) && (
        <Panel title="Needs attention" description="Queues that missed a target on busy days in this period, worst first"
          action={<Button variant="ghost" size="sm" onClick={() => go("queues")}>All findings<ArrowRight className="h-3.5 w-3.5" /></Button>}>
          <Guard loading={loading} error={err("findings")}>
            <FindingsList items={findings} max={4} totalDays={daysBetween(r("findings"))} onOpen={(id) => go("queues", { queue: id })} />
          </Guard>
        </Panel>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-8" title="Call volume" description={`Calls per ${g}${g === "hour" ? " of the day" : ""}`}
          action={<Segmented value={volumeBy} onChange={setVolumeBy} options={[{ id: "result", label: "By result" }, { id: "direction", label: "By direction" }]} />}>
          <Guard loading={loading} error={err("trend")} height={240}>
            <Columns labels={ax.labels} longLabels={ax.long} series={volumeSeries} height={240} totalLabel="All calls" />
          </Guard>
        </Panel>
        <div className="flex flex-col gap-4 lg:col-span-4">
          <Panel title="How calls ended" description="Answered by a person or an AI agent, reached the menu only, not picked up, busy or failed">
            <Guard loading={loading} error={err("status")} height={90}><SegmentedBar parts={statusParts} /></Guard>
          </Panel>
          <Panel title="Direction" description="Calls from outside, to outside and between colleagues">
            <Guard loading={loading} error={err("kpi")} height={90}><SegmentedBar parts={dirParts} /></Guard>
          </Panel>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7" title={heatBy === "volume" ? "Busiest times" : "Inbound answer rate by hour"}
          description={heatBy === "volume" ? `Calls by day of the week and hour (${zoneName()})` : "Share of inbound calls answered, without calls that only reached the menu; darker is better, empty means no such calls"}
          action={<Segmented value={heatBy} onChange={setHeatBy} options={[{ id: "volume", label: "Volume" }, { id: "answer", label: "Answer rate" }]} />}>
          <Guard loading={loading} error={err("heat")} height={220}>
            <Heatmap rows={WEEKDAYS} cols={HOURS} value={heat} unit={heatBy === "answer" ? "percent" : undefined} rowLabel={(d) => d.slice(0, 3)} colLabel={(h) => h.slice(0, 2)} />
          </Guard>
        </Panel>
        <Panel className="lg:col-span-5" title="Talk time" description="Answered calls by how long they lasted">
          <Guard loading={loading} error={err("bands")} height={220}>
            <Columns labels={BANDS.map((x) => BAND_LABEL[x]!)} series={[{ key: "calls", label: "Answered calls", values: bands, color: color(0) }]} height={200} />
          </Guard>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Busiest extensions" description="Who placed or answered the most calls"
          action={<Button variant="ghost" size="sm" onClick={() => go("agents")}>All extensions<ArrowRight className="h-3.5 w-3.5" /></Button>}>
          <Guard loading={loading} error={err("ext")}>
            <BarList items={(r("ext")?.rows ?? []).filter((row) => row.extension_id).map((row) => ({
              key: String(row.extension_id), label: String(row.extension), value: num(row, "calls"),
              sub: `${formatValue(num(row, "calls_answered"), "count")} answered · ${formatValue(num(row, "total_call_talk_seconds"), "seconds")} talking`,
              title: "Open these calls", onClick: () => go("calls", { extension: String(row.extension_id) }),
            }))} />
          </Guard>
        </Panel>
        <Panel title="Phone lines" description="Calls per trunk (outside lines)">
          <Guard loading={loading} error={err("trunks")}>
            <BarList colorVar={color(2)} empty="No calls over a trunk in this period" items={(r("trunks")?.rows ?? []).filter((row) => row.trunk_id).map((row) => ({
              key: String(row.trunk_id), label: String(row.trunk), value: num(row, "calls"),
              sub: `${formatValue(num(row, "total_call_talk_seconds"), "seconds")} talking`,
            }))} />
          </Guard>
        </Panel>
        <Panel title="What was dialled" description="Outgoing and internal calls by number type">
          <Guard loading={loading} error={err("classes")}>
            <BarList colorVar={color(3)} empty="No dialled-number types recorded in this period" items={(r("classes")?.rows ?? []).filter((row) => row.call_class).map((row) => ({
              key: String(row.call_class), label: CLASS_LABEL[String(row.call_class)] ?? String(row.call_class), value: num(row, "calls"),
            }))} />
          </Guard>
        </Panel>
      </div>

      <div className="flex items-center justify-between pt-2">
        <h2 className="text-[15px] font-semibold tracking-tight">Contact center</h2>
        <Button variant="ghost" size="sm" onClick={() => go("queues")}>Queue details<ArrowRight className="h-3.5 w-3.5" /></Button>
      </div>
      {!loading && !hasQueues && !err("cc") ? (
        <Card className="flex items-center gap-3 px-5 py-4 text-[13px] text-muted-fg">
          <Hourglass className="h-4 w-4" />No calls went through a queue in this period or the one before. Queue figures appear here once queues take calls.
        </Card>
      ) : (
        <>
          <KpiRow defs={CC_KPIS} b={b} kpiKey="cc" trendKey="cc_trend" loading={loading} cols="lg:grid-cols-5" />
          <div className="grid gap-4 lg:grid-cols-12">
            <Panel className="lg:col-span-7" title="Service level and abandon rate" description={`Per ${g}; service level counts answers within each queue's target`}>
              <Guard loading={loading} error={err("cc_trend")}>
                <Lines labels={ccAx.labels} longLabels={ccAx.long} unit="percent" max={100} series={[
                  { key: "sl", label: "Service level", values: seriesOf(ccTrend, "service_level_pct"), color: color(0) },
                  { key: "ab", label: "Abandon rate", values: seriesOf(ccTrend, "abandon_rate_pct"), color: color(1), area: false },
                ]} />
              </Guard>
            </Panel>
            <Panel className="lg:col-span-5" title="Queues" description="Contacts offered; open a queue for its details">
              <Guard loading={loading} error={err("queues")}>
                <BarList items={(r("queues")?.rows ?? []).filter((row) => row.queue_id).map((row) => ({
                  key: String(row.queue_id), label: String(row.queue), value: num(row, "offered"),
                  sub: `${formatValue(num(row, "service_level_pct"), "percent")} service level · ${formatValue(num(row, "abandoned"), "count")} abandoned`,
                  onClick: () => go("queues", { queue: String(row.queue_id) }),
                }))} />
              </Guard>
            </Panel>
          </div>
        </>
      )}

      <Card className="overflow-hidden">
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div>
            <h3 className="text-[14px] font-semibold tracking-tight">Recent calls</h3>
            <p className="mt-0.5 text-[12.5px] text-muted-fg">The latest calls in this period</p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => go("calls")}>All calls<ArrowRight className="h-3.5 w-3.5" /></Button>
        </div>
        {recent.isLoading ? <div className="px-5 pb-5"><div className="h-40 animate-pulse rounded-lg bg-muted" /></div>
          : !(recent.data?.items.length) ? <p className="px-5 pb-6 text-[13px] text-muted-fg">No calls in this period.</p> : (
          <Table>
            <thead><tr><Th>Time</Th><Th>From</Th><Th>To</Th><Th>Queue</Th><Th>Result</Th><Th className="text-right">Talk</Th></tr></thead>
            <tbody>
              {recent.data.items.map((c) => (
                <tr key={c.id} className="hover:bg-subtle/60">
                  <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(c.started_at)}</Td>
                  <Td className="max-w-[14rem] truncate">{c.from.name ?? (c.from.extension ? `Ext. ${c.from.extension}` : phone(c.from.number))}</Td>
                  <Td className="max-w-[14rem] truncate">{c.answered_by?.name ?? c.to.name ?? (c.to.extension ? `Ext. ${c.to.extension}` : phone(c.to.number))}</Td>
                  <Td>{c.queue ? <Badge tone="primary">{c.queue.name}</Badge> : <span className="text-muted-fg">–</span>}</Td>
                  <Td><Badge tone={c.status === "answered" ? "success" : c.status === "missed" ? "danger" : c.status === "failed" || c.status === "menu_only" ? "neutral" : "warning"}>{STATUS_WORD[c.status]}</Badge></Td>
                  <Td className="text-right tabular">{c.status === "answered" ? formatValue(c.talk_seconds, "seconds") : "–"}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <Freshness at={q.dataUpdatedAt} />
    </div>
  );
}

const STATUS_WORD: Record<string, string> = { answered: "Answered", menu_only: "Menu only", abandoned: "Hung up in queue", missed: "Missed", no_answer: "No answer", busy: "Busy", failed: "Failed" };

export function Freshness({ at }: { at: number }) {
  if (!at) return null;
  return (
    <p className="text-center text-[11.5px] text-muted-fg">
      Figures as of {time(at)}; periods that include today refresh every minute. Times are {zoneName()}.
    </p>
  );
}
