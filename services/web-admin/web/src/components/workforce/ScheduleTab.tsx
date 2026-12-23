import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, ChevronLeft, ChevronRight, Copy, LayoutTemplate, Plus, Search, Send } from "lucide-react";
import { toast } from "sonner";
import { StackedBars, StatusPill, seriesColor } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Avatar, EmptyState, Skeleton } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  ACTIVITY_LABEL, TIME_OFF_LABEL, addDays, busyPart, clock, coverage, dayLabel, dayWindow, daysFrom, hoursText, minutesOf, overlaps, span, weekLabel, weekOf, workforce, worstGap,
  type CoverageSlot, type Forecast, type PlannedShift, type Schedule, type Shift, type TimeOff,
} from "@/lib/workforce";
import { ymd, zoneName } from "@/lib/zone";
import { ShiftDialog, TemplatesDialog, type ShiftTarget } from "./ShiftForm";

const ALL = "all";
const STATE_TEXT = { new: "Not published yet", changed: "Changed since it was published", published: "Published" } as const;

/** Back, this week, forward. */
export function WeekPicker({ week, start, onChange }: { week: string; start: number; onChange: (w: string) => void }) {
  const now = weekOf(ymd(), start);
  return (
    <div className="flex items-center gap-1.5">
      <Button size="iconSm" variant="secondary" aria-label="Previous week" onClick={() => onChange(addDays(week, -7))}><ChevronLeft className="h-4 w-4" /></Button>
      <Button size="iconSm" variant="secondary" aria-label="Next week" onClick={() => onChange(addDays(week, 7))}><ChevronRight className="h-4 w-4" /></Button>
      <span className="px-1 text-[14px] font-semibold" data-testid="week">{weekLabel(week)}</span>
      {week !== now && <Button size="sm" variant="ghost" onClick={() => onChange(now)}>This week</Button>}
    </div>
  );
}

/** One week: who works when, how that compares with the forecast, and publishing it to the agents. */
export function ScheduleTab({ tid, week, start, onWeek, data, forecast, loading, error }: {
  tid: string; week: string; start: number; onWeek: (w: string) => void; data: Schedule | undefined; forecast: Forecast | undefined; loading: boolean; error: unknown;
}) {
  const qc = useQueryClient();
  const [queue, setQueue] = useState(ALL);
  const [find, setFind] = useState("");
  const [target, setTarget] = useState<ShiftTarget | null>(null);
  const [dialog, setDialog] = useState<"templates" | "publish" | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const templates = useQuery({ queryKey: ["workforce", tid, "templates"], queryFn: () => workforce.templates(tid) });
  const days = daysFrom(week, 7);
  const today = ymd();
  const day = picked && days.includes(picked) ? picked : days.includes(today) ? today : days[0]!;

  const cover = useMemo(() => {
    if (!data) return new Map<string, CoverageSlot[]>();
    return new Map(daysFrom(week, 7).map((d) => [d, coverage(forecast?.queues ?? [], d, data, queue === ALL ? null : queue)]));
  }, [data, forecast, queue, week]);
  const index = useMemo(() => {
    const m = new Map<string, { shifts: PlannedShift[]; removed: Shift[]; off: TimeOff[] }>();
    for (const a of data?.agents ?? []) m.set(a.id, { shifts: [], removed: [], off: [] });
    for (const s of data?.shifts ?? []) m.get(s.agent_id)?.shifts.push(s);
    for (const s of data?.removed ?? []) m.get(s.agent_id)?.removed.push(s);
    for (const t of data?.time_off ?? []) m.get(t.agent_id)?.off.push(t);
    return m;
  }, [data]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["workforce", tid] });
  const copy = useMutation({
    mutationFn: () => workforce.copy(tid, addDays(week, -7), week, 7),
    onSuccess: (r) => {
      if (!r.created && !r.skipped.length) toast.info("Last week has no shifts to copy");
      else toast.success(`${r.created} ${r.created === 1 ? "shift" : "shifts"} copied from last week${r.skipped.length ? `, ${r.skipped.length} left out (already working, or time off)` : ""}`);
      void refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const publish = useMutation({
    mutationFn: () => workforce.publish(tid, week, 7),
    onSuccess: (r) => {
      toast.success(r.trades_cancelled ? `Published. ${r.trades_cancelled} open ${r.trades_cancelled === 1 ? "trade no longer fits and was" : "trades no longer fit and were"} cancelled.` : "Published. Agents see this week now.");
      setDialog(null); void refresh();
    },
    onError: (e) => { setDialog(null); toast.error(errorText(e)); },
  });

  if (error) return <Card><EmptyState icon={<CalendarClock />} title="The schedule did not load" description={errorText(error)} action={<Button variant="secondary" onClick={() => void refresh()}>Try again</Button>} /></Card>;
  const words = find.trim().toLowerCase();
  const agents = (data?.agents ?? []).filter((a) => (queue === ALL || a.queue_ids.includes(queue)) && (!words || a.name.toLowerCase().includes(words) || a.extension?.includes(words)));
  const slots = cover.get(day) ?? [];
  const noForecast = forecast?.queues.filter((q) => !q.available && (queue === ALL || q.id === queue)) ?? [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WeekPicker week={week} start={start} onChange={onWeek} />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => setDialog("templates")}><LayoutTemplate className="h-4 w-4" />Templates</Button>
          <Button size="sm" variant="secondary" loading={copy.isPending} onClick={() => copy.mutate()}><Copy className="h-4 w-4" />Copy last week</Button>
          <Button size="sm" variant="secondary" disabled={!data} onClick={() => setTarget({ kind: "new", agent: null, day: null })}><Plus className="h-4 w-4" />Add shifts</Button>
          <Button size="sm" disabled={!data?.unpublished} onClick={() => setDialog("publish")}><Send className="h-4 w-4" />{data?.unpublished ? `Publish ${data.unpublished} ${data.unpublished === 1 ? "change" : "changes"}` : "Published"}</Button>
        </div>
      </div>

      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
          <div className="w-full sm:w-52"><Select label="Queue" value={queue} onValueChange={setQueue} options={[{ value: ALL, label: "All queues" }, ...(data?.queues ?? []).map((q) => ({ value: q.id, label: q.name }))]} /></div>
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input className="pl-8" type="search" aria-label="Find an agent" placeholder="Find an agent" value={find} onChange={(e) => setFind(e.target.value)} />
          </div>
          <p className="text-[12px] text-muted-fg sm:ml-auto">Times are {zoneName()}. Dashed shifts are not published yet.</p>
        </div>
        {loading ? <div className="space-y-2 p-5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          : !data?.agents.length ? <EmptyState icon={<CalendarClock />} title="No agents to schedule" description="Agents appear here once they are added to a queue." />
          : (
            <div role="region" aria-label="Week schedule" tabIndex={0} className="scroll-thin relative overflow-x-auto">
              <table className="w-full min-w-[1000px] table-fixed border-collapse text-[12.5px]">
                <caption className="sr-only">Shifts per agent, {weekLabel(week)}</caption>
                <thead>
                  <tr className="align-top">
                    <th scope="col" className="sticky left-0 z-10 w-36 border-b border-border bg-subtle px-3 py-2 text-left text-[11.5px] font-medium text-muted-fg sm:w-48 sm:px-4">Agent</th>
                    {days.map((d) => {
                      const gap = worstGap(cover.get(d) ?? []);
                      const people = (cover.get(d) ?? []).some((s) => s.needed !== null);
                      return (
                        <th key={d} scope="col" className={cn("border-b border-l border-border px-2 py-2 text-left font-medium", d === today && "bg-primary/5")}>
                          <button type="button" className={cn("rounded text-[12.5px] font-semibold hover:underline", d === day && "text-primary")} aria-pressed={d === day} title="Show this day below" onClick={() => setPicked(d)}>{dayLabel(d)}</button>
                          <span className={cn("block text-[11px] font-medium", gap ? "text-danger dark:text-red-300" : "text-muted-fg")}>{gap ? `${gap.missing} short at ${clock(gap.start)}` : people ? "Covered" : "No forecast"}</span>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {agents.map((a) => {
                    const mine = index.get(a.id)!;
                    return (
                      <tr key={a.id} className="align-top" data-agent={a.name}>
                        <th scope="row" className="sticky left-0 z-10 border-b border-border bg-card px-3 py-2 text-left font-normal sm:px-4">
                          <span className="flex items-center gap-2">
                            <Avatar name={a.name} size={26} className="max-sm:hidden" />
                            <span className="min-w-0"><span className="block truncate text-[13px] font-medium" title={a.name}>{a.name}</span><span className="block text-[11.5px] text-muted-fg">{hoursText(mine.shifts.reduce((n, s) => n + minutesOf(s), 0))}{!a.enabled && " · disabled"}</span></span>
                          </span>
                        </th>
                        {days.map((d) => {
                          const [from, to] = dayWindow(d);
                          const shifts = mine.shifts.filter((s) => ymd(s.starts_at) === d);
                          const removed = mine.removed.filter((s) => ymd(s.starts_at) === d);
                          const off = mine.off.filter((t) => overlaps(t, from, to));
                          return (
                            <td key={d} className={cn("group border-b border-l border-border p-1", d === today && "bg-primary/5")}>
                              <div className="flex min-h-[44px] flex-col gap-1">
                                {off.map((t) => (
                                  <span key={t.id} className={cn("rounded-md px-1.5 py-1 text-[11.5px] font-medium leading-tight", t.status === "approved" ? "bg-muted text-fg" : "border border-dashed border-border text-muted-fg")}>
                                    {TIME_OFF_LABEL[t.kind]}{!t.all_day && ` ${clock(t.starts_at)}–${clock(t.ends_at)}`}{t.status === "pending" && " (asked)"}
                                  </span>
                                ))}
                                {shifts.map((s) => {
                                  const clash = off.some((t) => t.status === "approved" && overlaps(t, Date.parse(s.starts_at), Date.parse(s.ends_at)));
                                  return (
                                    <button key={s.id} type="button" data-state={s.state} onClick={() => setTarget({ kind: "edit", shift: s })}
                                      title={[STATE_TEXT[s.state], ...s.activities.map((x) => `${ACTIVITY_LABEL[x.kind]} ${clock(Date.parse(s.starts_at) + x.offset * 60_000)} (${x.minutes} min)`), s.note].filter(Boolean).join("\n")}
                                      className={cn("rounded-md border px-1.5 py-1 text-left font-medium leading-tight tabular transition-colors",
                                        s.state === "published" ? "border-transparent bg-primary/10 hover:bg-primary/20" : "border-dashed border-primary bg-card hover:bg-primary/10")}>
                                      <span className="sr-only">{a.name}, {dayLabel(d)}, {s.state === "new" && "not published, "}</span>
                                      <span className="block truncate">{span(s)}</span>
                                      {s.state === "changed" && <span className="block text-[11px] font-normal text-muted-fg">Changed</span>}
                                      {clash && <span className="block text-[11px] font-normal text-muted-fg">During time off</span>}
                                    </button>
                                  );
                                })}
                                {removed.map((s) => <span key={s.id} className="px-1.5 text-[11.5px] text-muted-fg" title="Agents still see this shift until you publish"><s>{span(s)}</s> removed</span>)}
                                {a.enabled && (
                                  <button type="button" aria-label={`Add a shift for ${a.name} on ${dayLabel(d)}`} onClick={() => setTarget({ kind: "new", agent: a.id, day: d })}
                                    className={cn("flex items-center justify-center rounded-md py-0.5 text-muted-fg hover:bg-muted hover:text-fg focus-visible:opacity-100 group-hover:opacity-100", shifts.length || off.length ? "opacity-0" : "opacity-60")}>
                                    <Plus className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                  {agents.length === 0 && <tr><td colSpan={8} className="py-8 text-center text-muted-fg">No agent matches</td></tr>}
                </tbody>
              </table>
            </div>
          )}
      </Card>

      <CoverageCard day={day} days={days} onDay={setPicked} slots={slots} loading={loading} all={queue === ALL} missing={noForecast.map((q) => q.name)} />

      {target && data && <ShiftDialog tid={tid} target={target} week={week} agents={data.agents} templates={templates.data?.items ?? []} onClose={() => setTarget(null)} />}
      {dialog === "templates" && <TemplatesDialog tid={tid} onClose={() => setDialog(null)} />}
      <Dialog open={dialog === "publish"} onOpenChange={(v) => !v && setDialog(null)} title={`Publish ${weekLabel(week)}?`}
        description={`Agents see their shifts for this week as they are planned now: ${data?.unpublished ?? 0} ${data?.unpublished === 1 ? "change" : "changes"}. Adherence is measured against what is published. You can change and publish it again at any time.`}
        footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button loading={publish.isPending} onClick={() => publish.mutate()}>Publish</Button></>} />
    </div>
  );
}

function CoverageCard({ day, days, onDay, slots, loading, all, missing }: { day: string; days: string[]; onDay: (d: string) => void; slots: CoverageSlot[]; loading: boolean; all: boolean; missing: string[] }) {
  const part = busyPart(slots);
  const gap = worstGap(slots);
  const known = slots.some((s) => s.needed !== null);
  const empty = !slots.some((s) => (s.needed ?? 0) > 0 || s.scheduled > 0);
  return (
    <Card>
      <CardHeader title="Agents planned against agents needed"
        description={all ? "Every queue together. Each agent counts once, and not during breaks, meetings or time off." : "Everyone in this queue. An agent in several queues counts in each of them, and not during breaks, meetings or time off."}
        action={known && !loading ? <StatusPill tone={gap ? "danger" : "success"} dot>{gap ? `${gap.missing} short at ${clock(gap.start)}` : "Covered"}</StatusPill> : undefined} />
      <div className="px-5 pb-5 pt-3">
        <div className="mb-4 w-full sm:w-44"><Select label="Day" value={day} onValueChange={onDay} options={days.map((d) => ({ value: d, label: dayLabel(d) }))} /></div>
        {loading ? <Skeleton className="h-52" /> : empty ? <p className="py-8 text-center text-[13px] text-muted-fg">Nobody is planned on this day, and no calls are expected.</p> : (
          <StackedBars height={200} labels={part.map((s) => clock(s.start))} longLabels={part.map((s) => `${clock(s.start)}–${clock(Date.parse(s.start) + 1_800_000)}`)}
            series={[{ key: "scheduled", label: "Planned", color: seriesColor(0), values: part.map((s) => s.scheduled) }]}
            ghost={known ? { key: "needed", label: "Needed", values: part.map((s) => s.needed) } : undefined} />
        )}
        {missing.length > 0 && <p className="mt-3 text-[12.5px] text-muted-fg">Not enough call history yet to forecast {missing.join(", ")}, so {missing.length === 1 ? "its" : "their"} calls are not in the need.</p>}
      </div>
    </Card>
  );
}
