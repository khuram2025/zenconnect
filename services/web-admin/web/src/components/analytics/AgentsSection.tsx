import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Headset, Phone, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { grainFor, num, seriesOf, useBatch, type PeriodSel, type Row, type Spec } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { BarList, Columns, Lines, Meter, ThinStack, color } from "@/components/charts/analytics";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Avatar, EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { Freshness } from "./OverviewSection";
import { Guard, HOURS, KpiRow, Panel, timeAxis, type Go, type KpiDef } from "./common";

const KPIS: KpiDef[] = [
  { key: "handled", label: "Contacts handled" },
  { key: "aht_seconds", label: "Average handle time", unit: "seconds", hint: (t) => num(t, "avg_talk_seconds") === null ? undefined : `${formatValue(num(t, "avg_talk_seconds"), "seconds")} talk + ${formatValue(num(t, "avg_acw_seconds") ?? 0, "seconds")} wrap-up` },
  { key: "occupancy_pct", label: "Occupancy", unit: "percent" },
  { key: "utilization_pct", label: "Utilization", unit: "percent" },
  { key: "offer_answer_rate_pct", label: "Offers answered", unit: "percent" },
  { key: "offers_missed", label: "Missed offers", hint: () => "rang out without an answer" },
  { key: "logged_in_seconds", label: "Logged-in time", unit: "seconds" },
  { key: "away_seconds", label: "Away time", unit: "seconds" },
];
export const STATE_PARTS = [
  { key: "available_seconds", label: "Available", color: color(2) },
  { key: "reserved_seconds", label: "Ringing", color: color(3) },
  { key: "on_call_seconds", label: "On a call", color: color(0) },
  { key: "wrap_up_seconds", label: "Wrap-up", color: color(4) },
  { key: "away_seconds", label: "Away", color: "hsl(var(--muted-fg))" },
];
const AWAY: Record<string, string> = { break: "Break", lunch: "Lunch", prayer: "Prayer", meeting: "Meeting", training: "Training", other: "Other", no_answer: "Missed a call", unregistered: "Phone offline", recovering: "Recovering", outbound: "Outbound calls" };

type AgentSort = "agent" | "handled" | "aht_seconds" | "avg_talk_seconds" | "offers_missed" | "offer_answer_rate_pct" | "occupancy_pct" | "logged_in_seconds" | "score";
type ExtSort = "extension" | "calls" | "calls_inbound" | "calls_outbound" | "calls_answered" | "total_call_talk_seconds" | "avg_call_talk_seconds";

export function AgentsSection({ tid, sel, agent, setAgent, go }: { tid: string; sel: PeriodSel; agent: string | null; setAgent: (a: string | null) => void; go: Go }) {
  const g = grainFor(sel);
  const filters = agent ? [{ dimension: "agent", values: [agent] }] : undefined;
  const queries = useMemo<Record<string, Spec>>(() => ({
    kpi: { metrics: ["handled", "aht_seconds", "avg_talk_seconds", "avg_acw_seconds", "occupancy_pct", "utilization_pct",
      "offer_answer_rate_pct", "offers_missed", "logged_in_seconds", "away_seconds"], compare: "previous_period", filters },
    trend: { metrics: ["handled", "aht_seconds", "occupancy_pct", "utilization_pct", "offer_answer_rate_pct", "offers_missed",
      "logged_in_seconds", "away_seconds"], dimensions: [g], filters },
    table: { metrics: ["handled", "aht_seconds", "avg_talk_seconds", "offers_missed", "offer_answer_rate_pct", "occupancy_pct",
      "logged_in_seconds", "available_seconds", "reserved_seconds", "on_call_seconds", "wrap_up_seconds", "away_seconds"], dimensions: ["agent"] },
    qa: { metrics: ["evaluations", "avg_quality_score_pct"], dimensions: ["agent"] },
    away: { metrics: ["away_seconds"], dimensions: ["away_reason"], sort: [{ field: "away_seconds", desc: true }], filters },
    hourly: { metrics: ["handled"], dimensions: ["hour_of_day"], filters },
    ext: { metrics: ["calls", "calls_inbound", "calls_outbound", "calls_internal", "calls_answered", "total_call_talk_seconds", "avg_call_talk_seconds"],
      dimensions: ["extension"], limit: 500 },
  }), [g, agent]);
  const q = useBatch(tid, "agents", sel, queries);
  const b = q.data;
  const loading = q.isLoading;
  const r = (k: string) => b?.[k]?.result;
  const err = (k: string) => b?.[k]?.error ?? (q.error ? (q.error as Error).message : undefined);
  const [sort, setSort] = useState<{ key: AgentSort; desc: boolean }>({ key: "handled", desc: true });
  const [esort, setEsort] = useState<{ key: ExtSort; desc: boolean }>({ key: "calls", desc: true });

  const trend = r("trend");
  const ax = timeAxis(trend, g);
  const scores = new Map((r("qa")?.rows ?? []).map((row) => [String(row.agent_id), num(row, "avg_quality_score_pct")]));
  const agents = (r("table")?.rows ?? []).filter((row) => row.agent_id).map((row) => ({ ...row, score: scores.get(String(row.agent_id)) ?? null }) as Row);
  const sortBy = <K extends string>(rows: Row[], s: { key: K; desc: boolean }, text: K) => [...rows].sort((a, z) => {
    const av = s.key === text ? String(a[text] ?? "") : num(a, s.key) ?? -1;
    const zv = s.key === text ? String(z[text] ?? "") : num(z, s.key) ?? -1;
    const c = av < zv ? -1 : av > zv ? 1 : 0;
    return s.desc ? -c : c;
  });
  const agentRows = sortBy(agents, sort, "agent");
  const extRows = sortBy((r("ext")?.rows ?? []).filter((row) => row.extension_id), esort, "extension");
  const agentName = agent ? String(agents.find((a) => a.agent_id === agent)?.agent ?? "This agent") : null;
  const hourly = r("hourly")?.rows ?? [];
  const hourVals = HOURS.map((h) => num(hourly.find((row) => row.hour_of_day === h), "handled") ?? 0);
  const firstHour = hourVals.findIndex((v) => v > 0);
  const lastHour = 23 - [...hourVals].reverse().findIndex((v) => v > 0);
  const [h0, h1] = firstHour < 0 ? [8, 18] : [Math.max(0, Math.min(firstHour, 8)), Math.min(23, Math.max(lastHour, 18))];

  const th = <K extends string>(cur: { key: K; desc: boolean }, set: (f: (s: { key: K; desc: boolean }) => { key: K; desc: boolean }) => void, key: K, label: string, text: K, right = true) => (
    <Th className={cn(right && "text-right")}>
      <button type="button" className="inline-flex items-center gap-1 uppercase hover:text-fg" onClick={() => set((s) => ({ key, desc: s.key === key ? !s.desc : key !== text }))}>
        {label}{cur.key === key && (cur.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
      </button>
    </Th>
  );

  return (
    <div className="space-y-4">
      {agent && (
        <div className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-4 py-2.5 text-[13px]">
          <Avatar name={agentName ?? "?"} size={26} />
          <span>Showing <span className="font-semibold">{agentName}</span> only</span>
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setAgent(null)}><X className="h-3.5 w-3.5" />All agents</Button>
        </div>
      )}

      <KpiRow defs={KPIS} b={b} kpiKey="kpi" trendKey="trend" loading={loading} />

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7" title="Contacts handled" description={`Per ${g}`}>
          <Guard loading={loading} error={err("trend")} height={220}>
            <Columns labels={ax.labels} longLabels={ax.long} height={220} series={[{ key: "handled", label: "Handled", values: seriesOf(trend, "handled"), color: color(0) }]} />
          </Guard>
        </Panel>
        <Panel className="lg:col-span-5" title="Occupancy and utilization" description="Busy share of available time, and of logged-in time">
          <Guard loading={loading} error={err("trend")} height={220}>
            <Lines labels={ax.labels} longLabels={ax.long} unit="percent" max={100} height={200} series={[
              { key: "occ", label: "Occupancy", values: seriesOf(trend, "occupancy_pct"), color: color(0) },
              { key: "util", label: "Utilization", values: seriesOf(trend, "utilization_pct"), color: color(2), area: false },
            ]} />
          </Guard>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7" title="Busiest hours" description="Contacts handled by hour of the day">
          <Guard loading={loading} error={err("hourly")} height={200}>
            <Columns labels={HOURS.slice(h0, h1 + 1).map((h) => h.slice(0, 2))} longLabels={HOURS.slice(h0, h1 + 1)} height={180}
              series={[{ key: "handled", label: "Handled", values: hourVals.slice(h0, h1 + 1), color: color(0) }]} />
          </Guard>
        </Panel>
        <Panel className="lg:col-span-5" title="Away reasons" description="Time logged in but not taking contacts">
          <Guard loading={loading} error={err("away")}>
            <BarList unit="seconds" colorVar="hsl(var(--muted-fg))" empty="No away time in this period" items={(r("away")?.rows ?? []).filter((row) => row.away_reason).map((row) => ({
              key: String(row.away_reason), label: AWAY[String(row.away_reason)] ?? String(row.away_reason), value: num(row, "away_seconds"),
            }))} />
          </Guard>
        </Panel>
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div>
            <h3 className="flex items-center gap-2 text-[14px] font-semibold tracking-tight"><Headset className="h-4 w-4 text-muted-fg" />Agent performance</h3>
            <p className="mt-0.5 text-[12.5px] text-muted-fg">Queue agents. Click a row to see one agent; the bar shows how their logged-in time was spent.</p>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-muted-fg">
            {STATE_PARTS.map((p) => <span key={p.key} className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-[2px]" style={{ background: p.color }} />{p.label}</span>)}
          </div>
        </div>
        <Guard loading={loading} error={err("table")}>
          {agentRows.length === 0 ? (
            <EmptyState icon={<Headset />} title="No agent activity in this period" description="Agents appear once they log in to a queue." />
          ) : (
            <Table>
              <thead>
                <tr>
                  {th(sort, setSort, "agent", "Agent", "agent", false)}
                  {th(sort, setSort, "handled", "Handled", "agent")}
                  {th(sort, setSort, "aht_seconds", "AHT", "agent")}
                  {th(sort, setSort, "avg_talk_seconds", "Talk", "agent")}
                  {th(sort, setSort, "offers_missed", "Missed", "agent")}
                  {th(sort, setSort, "offer_answer_rate_pct", "Answered %", "agent")}
                  {th(sort, setSort, "occupancy_pct", "Occupancy", "agent")}
                  {th(sort, setSort, "logged_in_seconds", "Logged in", "agent")}
                  <Th className="w-44">Time split</Th>
                  {th(sort, setSort, "score", "Quality", "agent")}
                </tr>
              </thead>
              <tbody>
                {agentRows.map((row) => {
                  const id = String(row.agent_id);
                  return (
                    <tr key={id} onClick={() => setAgent(agent === id ? null : id)} className={cn("cursor-pointer", agent === id ? "bg-primary/5" : "hover:bg-subtle/60")}>
                      <Td><span className="flex items-center gap-2.5 font-medium"><Avatar name={String(row.agent)} size={26} />{String(row.agent)}</span></Td>
                      <Td className="text-right tabular">{formatValue(num(row, "handled"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "aht_seconds"), "seconds")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "avg_talk_seconds"), "seconds")}</Td>
                      <Td className={cn("text-right tabular", (num(row, "offers_missed") ?? 0) > 0 && "text-danger")}>{formatValue(num(row, "offers_missed"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "offer_answer_rate_pct"), "percent")}</Td>
                      <Td className="text-right">
                        <div className="ml-auto flex w-28 items-center gap-2"><Meter value={num(row, "occupancy_pct")} /><span className="w-9 shrink-0 text-right tabular">{formatValue(num(row, "occupancy_pct"), "percent")}</span></div>
                      </Td>
                      <Td className="text-right tabular">{formatValue(num(row, "logged_in_seconds"), "seconds")}</Td>
                      <Td><ThinStack unit="seconds" parts={STATE_PARTS.map((p) => ({ ...p, value: num(row, p.key) ?? 0 }))} /></Td>
                      <Td className="text-right tabular">{row.score === null ? <span className="text-muted-fg">–</span> : formatValue(num(row, "score"), "percent")}</Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Guard>
      </Card>

      <Card className="overflow-hidden">
        <div className="px-5 pb-3 pt-4">
          <h3 className="flex items-center gap-2 text-[14px] font-semibold tracking-tight"><Phone className="h-4 w-4 text-muted-fg" />Extensions</h3>
          <p className="mt-0.5 text-[12.5px] text-muted-fg">Every extension's calls, queue or not: inbound it answered, outbound and internal it placed. Click one to see the calls.</p>
        </div>
        <Guard loading={loading} error={err("ext")}>
          {extRows.length === 0 ? (
            <EmptyState icon={<Phone />} title="No extension calls in this period" />
          ) : (
            <Table>
              <thead>
                <tr>
                  {th(esort, setEsort, "extension", "Extension", "extension", false)}
                  {th(esort, setEsort, "calls", "Calls", "extension")}
                  {th(esort, setEsort, "calls_inbound", "Inbound", "extension")}
                  {th(esort, setEsort, "calls_outbound", "Outbound", "extension")}
                  {th(esort, setEsort, "calls_answered", "Answered", "extension")}
                  {th(esort, setEsort, "total_call_talk_seconds", "Talk time", "extension")}
                  {th(esort, setEsort, "avg_call_talk_seconds", "Average call", "extension")}
                  <Th className="w-40">Share of calls</Th>
                </tr>
              </thead>
              <tbody>
                {extRows.map((row) => {
                  const max = Math.max(1, ...extRows.map((x) => num(x, "calls") ?? 0));
                  return (
                    <tr key={String(row.extension_id)} onClick={() => go("calls", { extension: String(row.extension_id) })} className="cursor-pointer hover:bg-subtle/60" title="Open these calls">
                      <Td className="font-medium">{String(row.extension)}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "calls"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "calls_inbound"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "calls_outbound"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "calls_answered"), "count")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "total_call_talk_seconds"), "seconds")}</Td>
                      <Td className="text-right tabular">{formatValue(num(row, "avg_call_talk_seconds"), "seconds")}</Td>
                      <Td>
                        <div className="h-2 w-full rounded-full bg-muted">
                          <div className="h-2 rounded-full" style={{ width: `${((num(row, "calls") ?? 0) / max) * 100}%`, background: color(0) }} />
                        </div>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Guard>
      </Card>
      <Freshness at={q.dataUpdatedAt} />
    </div>
  );
}
