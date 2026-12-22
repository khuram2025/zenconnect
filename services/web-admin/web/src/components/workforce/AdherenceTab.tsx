import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Clock3 } from "lucide-react";
import { SegmentedControl, StatusPill, type PillTone } from "@/components/ds";
import { StateChip } from "@/components/live";
import { Card } from "@/components/ui/card";
import { EmptyState, Skeleton, Stat, Td, Th } from "@/components/ui/misc";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { AgentState } from "@/lib/live";
import { ACTUAL_LABEL, EXPECTED_LABEL, clock, dayLabel, hoursText, span, workforce, type HistoryRow, type LiveRow, type LiveStatus } from "@/lib/workforce";
import { ymd } from "@/lib/zone";
import { WeekPicker } from "./ScheduleTab";

const STATUS: Record<LiveStatus, { label: string; tone: PillTone; order: number }> = {
  off_schedule: { label: "Off schedule", tone: "danger", order: 0 },
  grace: { label: "Just off", tone: "warning", order: 1 },
  on_schedule: { label: "On schedule", tone: "success", order: 2 },
  time_off: { label: "Time off", tone: "neutral", order: 3 },
  not_scheduled: { label: "Not scheduled", tone: "neutral", order: 4 },
};
/** The queue service's state names in the words of the live screens. */
const STATE: Record<string, AgentState> = { available: "available", reserved: "ringing", on_call: "busy", wrap_up: "wrap_up", away: "away" };
const ago = (iso: string, now: number) => { const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000)); return m < 60 ? `${m} min` : hoursText(m); };

export function AdherenceTab({ tid, week, start, onWeek }: { tid: string; week: string; start: number; onWeek: (w: string) => void }) {
  const [view, setView] = useState<"now" | "week">("now");
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl label="Adherence view" value={view} onChange={setView} options={[{ value: "now", label: "Right now" }, { value: "week", label: "By week" }]} />
        {view === "week" && <WeekPicker week={week} start={start} onChange={onWeek} />}
      </div>
      {view === "now" ? <Live tid={tid} /> : <Week tid={tid} week={week} />}
    </div>
  );
}

function Live({ tid }: { tid: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["workforce", tid, "live"], queryFn: () => workforce.live(tid), refetchInterval: 10_000 });
  const rows = useMemo(() => [...(data?.items ?? [])].sort((a, b) => STATUS[a.status].order - STATUS[b.status].order || a.name.localeCompare(b.name)), [data]);
  if (isLoading) return <Skeleton className="h-64" />;
  if (error && !data) return <Card><EmptyState icon={<Clock3 />} title="Adherence did not load" description={errorText(error)} /></Card>;
  const now = Date.parse(data!.at);
  const n = (s: LiveStatus) => rows.filter((r) => r.status === s).length;
  const due = n("on_schedule") + n("grace") + n("off_schedule");
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="On schedule" value={due ? `${n("on_schedule")} of ${due}` : "0"} sub={due ? "Agents on shift now" : "Nobody is on shift now"} />
        <Stat label="Off schedule" value={n("off_schedule")} sub={`Longer than the ${data!.grace_minutes} min allowed`} />
        <Stat label="Just off" value={n("grace")} sub={`Within the ${data!.grace_minutes} min allowed`} />
        <Stat label="Time off" value={n("time_off")} sub="Approved, during a shift" />
      </div>
      <Card>
        {rows.length === 0 ? <EmptyState icon={<Clock3 />} title="No agents" description="Agents appear here once they are added to a queue." /> : (
          <div role="region" aria-label="Agents against their schedule now" tabIndex={0} className="scroll-thin relative overflow-x-auto rounded-xl">
            <table className="w-full border-collapse text-left text-[13px]">
              <caption className="sr-only">Agents against their schedule now</caption>
              <thead><tr><Th>Agent</Th><Th>Schedule</Th><Th>Should be</Th><Th>Is</Th><Th>Shift</Th><Th>Next</Th><Th className="text-right">Today</Th></tr></thead>
              <tbody>{rows.map((r) => <LiveLine key={r.agent_id} r={r} now={now} />)}</tbody>
            </table>
          </div>
        )}
      </Card>
      <p className="text-[12.5px] text-muted-fg">Measured against published shifts. A call never counts against an agent, even when it runs into a break.</p>
    </>
  );
}

function LiveLine({ r, now }: { r: LiveRow; now: number }) {
  const s = STATUS[r.status];
  return (
    <tr data-agent={r.name} data-status={r.status}>
      <Td className="whitespace-nowrap font-medium">{r.name}{r.extension && <span className="ml-1.5 font-normal text-muted-fg">{r.extension}</span>}</Td>
      <Td className="whitespace-nowrap"><StatusPill tone={s.tone} dot>{s.label}</StatusPill>{r.off_since && <span className="ml-2 text-[12px] text-muted-fg">for {ago(r.off_since, now)}</span>}</Td>
      <Td className="whitespace-nowrap">{r.expected === "off" ? "–" : EXPECTED_LABEL[r.expected]}</Td>
      <Td className="whitespace-nowrap"><StateChip state={STATE[r.state] ?? "offline"} reason={r.reason} className="dark:text-fg" /></Td>
      <Td className="whitespace-nowrap tabular">{r.shift ? span(r.shift) : "–"}</Td>
      <Td className="whitespace-nowrap text-muted-fg">{r.next ? `${EXPECTED_LABEL[r.next.expected]} at ${clock(r.next.at)}` : "–"}</Td>
      <Td className="text-right tabular">{r.today?.adherence_pct != null ? `${Math.round(r.today.adherence_pct)}%` : "–"}</Td>
    </tr>
  );
}

function Week({ tid, week }: { tid: string; week: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["workforce", tid, "history", week], queryFn: () => workforce.history(tid, week, 7) });
  const [open, setOpen] = useState<string | null>(null);
  if (isLoading) return <Skeleton className="h-64" />;
  if (error) return <Card><EmptyState icon={<Clock3 />} title="Adherence did not load" description={errorText(error)} /></Card>;
  const rows = [...data!.items].sort((a, b) => (a.adherence_pct ?? 101) - (b.adherence_pct ?? 101));
  if (!rows.length) return <Card><EmptyState icon={<Clock3 />} title="Nothing to measure in this week" description="Adherence needs published shifts that have started." /></Card>;
  const planned = rows.reduce((n, r) => n + r.planned_minutes, 0);
  return (
    <>
      <p className="text-[13px]"><span className="text-[22px] font-semibold tracking-tight">{Math.round((100 * rows.reduce((n, r) => n + r.kept_minutes, 0)) / Math.max(1, planned))}%</span> <span className="text-muted-fg">of the planned time was kept, over {rows.length} {rows.length === 1 ? "agent" : "agents"} and {hoursText(planned)}.</span></p>
      <Card>
        <div role="region" aria-label="Adherence by agent" tabIndex={0} className="scroll-thin relative overflow-x-auto rounded-xl">
          <table className="w-full border-collapse text-left text-[13px]">
            <caption className="sr-only">Adherence by agent in this week</caption>
            <thead><tr><Th>Agent</Th><Th className="text-right">Adherence</Th><Th className="text-right" title="Time on queue or on calls against the time planned for it. Above 100% the agent worked through breaks.">Time worked</Th><Th className="text-right">Planned</Th><Th className="text-right">Shifts</Th><Th>Off schedule</Th></tr></thead>
            <tbody>{rows.map((r) => <WeekLine key={r.agent_id} r={r} open={open === r.agent_id} onToggle={() => setOpen(open === r.agent_id ? null : r.agent_id)} />)}</tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

function WeekLine({ r, open, onToggle }: { r: HistoryRow; open: boolean; onToggle: () => void }) {
  const devs = r.shifts.flatMap((s) => s.deviations);
  const off = r.planned_minutes - r.kept_minutes;
  return (
    <>
      <tr data-agent={r.name}>
        <Td className="whitespace-nowrap font-medium">{r.name}</Td>
        <Td className="text-right font-semibold tabular">{r.adherence_pct === null ? "–" : `${Math.round(r.adherence_pct)}%`}</Td>
        <Td className="text-right tabular">{r.conformance_pct === null ? "–" : `${Math.round(r.conformance_pct)}%`}</Td>
        <Td className="whitespace-nowrap text-right tabular">{hoursText(r.planned_minutes)}</Td>
        <Td className="text-right tabular">{r.shifts.length}</Td>
        <Td className="whitespace-nowrap">
          {devs.length === 0 ? <span className="text-muted-fg">None</span> : (
            <button type="button" aria-expanded={open} className="inline-flex items-center gap-1 font-medium hover:underline" onClick={onToggle}>
              {devs.length} {devs.length === 1 ? "time" : "times"}, {hoursText(off)}<ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
            </button>
          )}
        </Td>
      </tr>
      {open && (
        <tr>
          <Td colSpan={6} className="bg-subtle">
            <ul className="space-y-1 text-[12.5px]">
              {devs.map((d) => <li key={d.from}><span className="tabular">{dayLabel(ymd(d.from))}, {clock(d.from)}–{clock(d.to)}</span>: {ACTUAL_LABEL[d.actual].toLowerCase()} instead of {EXPECTED_LABEL[d.expected].toLowerCase()} ({hoursText(d.minutes)})</li>)}
            </ul>
          </Td>
        </tr>
      )}
    </>
  );
}
