import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChartNoAxesCombined } from "lucide-react";
import { toast } from "sonner";
import { fe } from "@/components/admin";
import { DataTable, KpiTile, StackedBars, seriesColor } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api";
import { busyPart, clock, dayLabel, workforce, type Forecast, type ForecastDay } from "@/lib/workforce";
import { ymd } from "@/lib/zone";
import { WeekPicker } from "./ScheduleTab";

const n1 = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 0 });
const actualOf = (d: ForecastDay) => (d.slots.some((s) => s.actual !== null) ? d.slots.reduce((n, s) => n + (s.actual ?? 0), 0) : null);
const peak = (d: ForecastDay) => d.slots.reduce((m, s) => (s.agents_scheduled > (m?.agents_scheduled ?? 0) ? s : m), null as ForecastDay["slots"][number] | null);

/** What the call history says about a week in one queue: calls, how long they take, and the agents they need. */
export function ForecastTab({ tid, week, start, onWeek, data, loading, error }: {
  tid: string; week: string; start: number; onWeek: (w: string) => void; data: Forecast | undefined; loading: boolean; error: unknown;
}) {
  const [queue, setQueue] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [change, setChange] = useState<ForecastDay | null>(null);
  const q = data?.queues.find((x) => x.id === queue) ?? data?.queues.find((x) => x.available) ?? data?.queues[0];
  const today = ymd();
  const day = q?.days.find((d) => d.date === picked) ?? q?.days.find((d) => d.date === today) ?? q?.days[0];
  const part = day ? busyPart(day.slots) : [];
  const top = day && peak(day);
  const weekCalls = q?.days.reduce((n, d) => n + d.calls, 0) ?? 0;
  const slotName = (t: string) => `${clock(t)}–${clock(Date.parse(t) + 1_800_000)}`;
  const aht = day ? day.slots.reduce((n, s) => n + s.calls * s.aht_seconds, 0) / Math.max(0.001, day.slots.reduce((n, s) => n + s.calls, 0)) : 0;
  const hasActual = part.some((s) => s.actual !== null);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WeekPicker week={week} start={start} onChange={onWeek} />
        {!!data?.queues.length && <div className="w-full sm:w-60"><Select label="Queue" value={q!.id} onValueChange={(v) => { setQueue(v); setPicked(null); }} options={data.queues.map((x) => ({ value: x.id, label: x.name }))} /></div>}
      </div>
      {loading ? <Skeleton className="h-80" />
        : error ? <Card><EmptyState icon={<ChartNoAxesCombined />} title="The forecast did not load" description={errorText(error)} /></Card>
        : !q ? <Card><EmptyState icon={<ChartNoAxesCombined />} title="No queues yet" description="The forecast is made per queue from its past calls." /></Card>
        : !q.available || !day ? <Card><EmptyState icon={<ChartNoAxesCombined />} title={`No forecast for ${q.name} yet`} description={`${q.reason ?? ""} You can plan shifts without one.`.trim()} /></Card>
        : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <KpiTile label="Calls expected this week" value={Math.round(weekCalls)} hint={`From the last ${q.weeks_used} weeks`} />
              <KpiTile label={`Most agents needed, ${dayLabel(day.date)}`} value={top?.agents_scheduled ?? 0} hint={top ? `At ${clock(top.start)}, for ${data!.settings.sla_target_pct}% answered within ${q.sla_seconds} s` : "No calls expected"} />
              <KpiTile label="Average handling time" value={Math.round(aht) || null} unit="seconds" hint={q.aht_measured ? "Talk and wrap-up, from this queue's calls" : "Usual value: this queue has too few answered calls"} />
              <KpiTile label="Typical error per day" value={q.accuracy?.daily_error_pct ?? null} unit="percent"
                hint={q.accuracy ? `Tested on the last ${q.accuracy.days_tested} days, each forecast a week ahead` : "Not enough history to test it"} />
            </div>
            <Card>
              <CardHeader title={`Calls into ${q.name}, ${dayLabel(day.date)}`} description="Per half hour. Callers who hang up right away are not counted."
                action={<div className="w-36 shrink-0"><Select label="Day" value={day.date} onValueChange={setPicked} options={q.days.map((d) => ({ value: d.date, label: dayLabel(d.date) }))} /></div>} />
              <div className="px-5 pb-5 pt-4">
                <StackedBars height={200} labels={part.map((s) => clock(s.start))} longLabels={part.map((s) => slotName(s.start))}
                  series={hasActual ? [{ key: "actual", label: "Calls so far", color: seriesColor(0), values: part.map((s) => s.actual) }] : [{ key: "calls", label: "Forecast", color: seriesColor(0), values: part.map((s) => s.calls) }]}
                  ghost={hasActual ? { key: "forecast", label: "Forecast", values: part.map((s) => s.calls) } : undefined} />
              </div>
            </Card>
            <Card>
              <CardHeader title="Agents needed" description={`${data!.settings.sla_target_pct}% answered within ${q.sla_seconds} s, agents busy at most ${data!.settings.max_occupancy_pct}% of the time, ${data!.settings.shrinkage_pct}% extra for absence.`} />
              <div className="px-5 pb-5 pt-4">
                <StackedBars height={160} labels={part.map((s) => clock(s.start))} longLabels={part.map((s) => slotName(s.start))}
                  series={[{ key: "agents", label: "Agents to plan", color: seriesColor(0), values: part.map((s) => s.agents_scheduled) }]} />
              </div>
            </Card>
            <Card className="p-5">
              <h3 className="mb-3 text-[14px] font-semibold tracking-tight">The week by day</h3>
              <DataTable caption={`Forecast for ${q.name} by day`} rows={q.days} rowKey={(d) => d.date} columns={[
                { key: "day", header: "Day", cell: (d) => <button type="button" className="font-medium hover:underline" onClick={() => setPicked(d.date)}>{dayLabel(d.date)}</button> },
                { key: "calls", header: "Forecast calls", align: "right", cell: (d) => n1(d.calls) },
                { key: "actual", header: "Actual calls", align: "right", cell: (d) => { const a = actualOf(d); return a === null ? "–" : `${n1(a)}${d.date === today ? " so far" : ""}`; } },
                { key: "peak", header: "Most agents", align: "right", priority: 2, cell: (d) => { const p = peak(d); return p ? `${p.agents_scheduled} at ${clock(p.start)}` : "0"; } },
                { key: "change", header: "Your change", align: "right", cell: (d) => (
                  <Button size="sm" variant="ghost" title={d.adjustment_note || undefined} aria-label={`Change the forecast for ${dayLabel(d.date)}`} onClick={() => setChange(d)}>
                    {d.adjustment_pct ? `${d.adjustment_pct > 0 ? "+" : "−"}${Math.abs(d.adjustment_pct)}%` : "Change"}
                  </Button>) },
              ]} />
            </Card>
          </>
        )}
      {change && q && <AdjustDialog tid={tid} queue={q} day={change} onClose={() => setChange(null)} />}
    </div>
  );
}

function AdjustDialog({ tid, queue, day, onClose }: { tid: string; queue: { id: string; name: string }; day: ForecastDay; onClose: () => void }) {
  const qc = useQueryClient();
  const [percent, setPercent] = useState(String(day.adjustment_pct || ""));
  const [note, setNote] = useState(day.adjustment_note ?? "");
  const save = useMutation({
    mutationFn: (p: number) => workforce.adjust(tid, { queue_id: queue.id, day: day.date, percent: p, note: note.trim() || null }),
    onSuccess: () => { toast.success("Forecast changed"); void qc.invalidateQueries({ queryKey: ["workforce", tid, "forecast"] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const base = day.adjustment_pct > -100 ? day.calls / (1 + day.adjustment_pct / 100) : null;
  const p = Number(percent || 0);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Change the forecast for ${dayLabel(day.date)}`} description={`For days ${queue.name} will not be like usual: a holiday, a campaign, a bill run.`}
      footer={<>
        {day.adjustment_pct !== 0 && <Button variant="secondary" className="mr-auto" onClick={() => save.mutate(0)}>Remove change</Button>}
        <Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={!Number.isInteger(p) || percent === ""} onClick={() => save.mutate(p)}>Save</Button></>}>
      <div className="space-y-4">
        <Field label="More or fewer calls, in percent" htmlFor="adjust-pct" error={fe(save.error, "percent")}
          hint={base !== null && Number.isFinite(p) ? `${n1(base)} calls from history become ${n1(Math.max(0, base * (1 + p / 100)))}. Use a minus for fewer calls, −100 for a closed day.` : "Use a minus for fewer calls, −100 for a closed day."}>
          <Input id="adjust-pct" type="number" min={-100} max={500} step={5} autoFocus value={percent} onChange={(e) => setPercent(e.target.value)} />
        </Field>
        <Field label="Why (optional)" htmlFor="adjust-note"><Input id="adjust-note" maxLength={200} placeholder="National holiday" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}
