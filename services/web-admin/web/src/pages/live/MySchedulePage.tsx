import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight, CalendarClock, CalendarOff, Plus } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { StatusPill } from "@/components/ds";
import { REQUEST_STATUS, shiftText, tradeText } from "@/components/workforce/RequestsTab";
import { WeekPicker } from "@/components/workforce/ScheduleTab";
import { TimeOffDialog } from "@/components/workforce/TimeOffDialog";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { useTenantId } from "@/lib/session";
import {
  ACTIVITY_LABEL, TIME_OFF_LABEL, clock, dayLabel, dayWindow, daysFrom, hoursText, minutesOf, overlaps, span, timeOffText, weekOf, workforce,
  type MyWeek, type Shift, type Trade,
} from "@/lib/workforce";
import { ymd, zoneName } from "@/lib/zone";

/** An agent's own week: published shifts, time off, and trading shifts with colleagues (ADR 0036). */
export function MySchedulePage() {
  const tid = useTenantId();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [start, setStart] = useState(1);
  const asked = params.get("week");
  const week = weekOf(asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) && !Number.isNaN(Date.parse(asked)) ? asked : ymd(), start);
  const { data, isLoading, error } = useQuery({ queryKey: ["workforce", tid, "me", week], queryFn: () => workforce.me(tid, week, 7), refetchInterval: 60_000 });
  const own = data?.week_start;
  useEffect(() => { if (own !== undefined) setStart(own); }, [own]);
  const [asking, setAsking] = useState(false);
  const [offer, setOffer] = useState<Shift | null>(null);
  const act = useMutation({
    mutationFn: (a: { run: () => Promise<unknown>; done: string }) => a.run(),
    onSuccess: (_, a) => { toast.success(a.done); void qc.invalidateQueries({ queryKey: ["workforce", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const page = (body: React.ReactNode, actions?: React.ReactNode) => (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
      <PageHeader title="My schedule" description={`Your shifts as your supervisor published them. Times are ${zoneName()}.`} actions={actions} />
      {body}
    </div>
  );
  if (isLoading) return page(<Skeleton className="h-80" />);
  if (!data) return page(<Card><EmptyState icon={<CalendarClock />} title="Your schedule did not load" description={errorText(error)} /></Card>);
  if (!data.agent) return page(<Card><EmptyState icon={<CalendarClock />} title="You do not answer any queue" description="Shifts are planned for agents of a queue. Ask your administrator to add you to one." /></Card>);

  const mine = data.agent.id;
  const name = (id: string | null) => (id === mine ? "you" : (id && data.names[id]) || "a colleague");
  const text = (t: Trade) => { const s = tradeText(t, name).replace(/^you gives/, "You give").replace(/ and takes /, t.from_agent === mine ? " and take " : " and takes "); return s.charAt(0).toUpperCase() + s.slice(1); };
  const open = data.trades.filter((t) => t.status === "offered" || t.status === "accepted");
  const toMe = open.filter((t) => t.status === "offered" && t.from_agent !== mine);
  const others = data.trades.filter((t) => !toMe.includes(t));
  const inTrade = new Set(open.flatMap((t) => (t.from_agent === mine || t.to_agent === mine ? [t.shift_id, t.return_shift_id] : [])));
  const planned = data.shifts.reduce((n, s) => n + minutesOf(s), 0);

  return page(
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WeekPicker week={week} start={start} onChange={(w) => setParams({ week: w }, { replace: true })} />
        <p className="text-[13px] text-muted-fg">{hoursText(planned)} this week{data.adherence?.adherence_pct != null && <> · <span className="font-medium text-fg">{Math.round(data.adherence.adherence_pct)}%</span> on schedule so far</>}</p>
      </div>

      {toMe.length > 0 && (
        <Card>
          <CardHeader title="Offered to you" description={data.trades_need_approval ? "After you accept, your supervisor approves the trade." : "When you accept, the shift is yours."} />
          <ul className="mt-3 divide-y divide-border border-t border-border">
            {toMe.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
                <div className="min-w-0 flex-1 basis-56 text-[13.5px]">{text(t)}{t.note && <span className="block text-[12.5px] text-muted-fg" dir="auto">{t.note}</span>}</div>
                <div className="flex gap-2">
                  {t.to_agent === mine && <Button size="sm" variant="secondary" onClick={() => act.mutate({ run: () => workforce.closeTrade(tid, t.id), done: "Declined" })}>Decline</Button>}
                  <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ run: () => workforce.acceptTrade(tid, t.id), done: data.trades_need_approval ? "Accepted. Your supervisor approves it next." : "Done, your schedule has changed" })}>Accept</Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <ul className="divide-y divide-border">
          {daysFrom(week, 7).map((d) => <Day key={d} day={d} data={data} inTrade={inTrade} onOffer={setOffer} />)}
        </ul>
      </Card>

      <div className="grid items-start gap-5 md:grid-cols-2">
        <Card>
          <CardHeader title="Time off" action={<Button size="sm" variant="secondary" onClick={() => setAsking(true)}><Plus className="h-4 w-4" />Ask for time off</Button>} />
          {data.time_off.length === 0 ? <EmptyState icon={<CalendarOff />} title="No time off" className="py-8" /> : (
            <ul className="mt-3 divide-y divide-border border-t border-border">
              {data.time_off.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 py-2.5 text-[13px]">
                  <div className="min-w-0 flex-1 basis-44"><span className="font-medium">{TIME_OFF_LABEL[t.kind]}</span><span className="block text-muted-fg">{timeOffText(t)}</span>{t.decision_note && <span className="block text-[12.5px]" dir="auto">{t.decision_note}</span>}</div>
                  <StatusPill tone={REQUEST_STATUS[t.status].tone}>{REQUEST_STATUS[t.status].label}</StatusPill>
                  {(t.status === "pending" || (t.status === "approved" && Date.parse(t.starts_at) > Date.now())) && (
                    <Button size="sm" variant="ghost" aria-label={`Withdraw time off, ${timeOffText(t)}`} onClick={() => act.mutate({ run: () => workforce.cancelTimeOff(tid, t.id), done: "Withdrawn" })}>Withdraw</Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <CardHeader title="Shift trades" description="Use “Offer” on a coming shift to give it away or swap it." />
          {others.length === 0 ? <EmptyState icon={<ArrowLeftRight />} title="No trades" className="py-8" /> : (
            <ul className="mt-3 divide-y divide-border border-t border-border">
              {others.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 py-2.5 text-[13px]">
                  <div className="min-w-0 flex-1 basis-44">{text(t)}{t.closed_note && <span className="block text-[12.5px] text-muted-fg" dir="auto">{t.closed_note}</span>}</div>
                  <StatusPill tone={REQUEST_STATUS[t.status].tone}>{REQUEST_STATUS[t.status].label}</StatusPill>
                  {(t.status === "offered" || t.status === "accepted") && <Button size="sm" variant="ghost" onClick={() => act.mutate({ run: () => workforce.closeTrade(tid, t.id), done: "Withdrawn" })}>Withdraw</Button>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      {asking && <TimeOffDialog tid={tid} onClose={() => setAsking(false)} />}
      {offer && <OfferDialog tid={tid} shift={offer} approval={data.trades_need_approval} onClose={() => setOffer(null)} />}
    </div>,
  );
}

function Day({ day, data, inTrade, onOffer }: { day: string; data: MyWeek; inTrade: Set<string | null>; onOffer: (s: Shift) => void }) {
  const [from, to] = dayWindow(day);
  const shifts = data.shifts.filter((s) => ymd(s.starts_at) === day);
  const off = data.time_off.filter((t) => t.status === "approved" && overlaps(t, from, to));
  const today = day === ymd();
  return (
    <li className={cn("flex flex-col gap-x-6 gap-y-2 px-5 py-3 sm:flex-row", today && "bg-primary/5")} data-day={day}>
      <div className="w-28 shrink-0 text-[13px] font-semibold">{dayLabel(day)}{today && <span className="block text-[12px] font-medium text-primary">Today</span>}</div>
      <div className="min-w-0 flex-1 space-y-3">
        {off.map((t) => <p key={t.id} className="text-[13px]"><span className="font-medium">{TIME_OFF_LABEL[t.kind]}</span>{!t.all_day && ` ${clock(t.starts_at)}–${clock(t.ends_at)}`}</p>)}
        {shifts.map((s) => {
          const kept = data.adherence?.shifts.find((x) => x.shift_id === s.id);
          return (
            <div key={s.id} className="flex flex-wrap items-start gap-x-4 gap-y-1.5">
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-[15px] font-semibold tabular">{span(s)} <span className="text-[12.5px] font-normal text-muted-fg">{hoursText(minutesOf(s))}{ymd(Date.parse(s.ends_at) - 1) !== day && ", ends the next day"}</span></p>
                {s.activities.length > 0 && <p className="mt-0.5 text-[12.5px] text-muted-fg">{s.activities.map((a) => { const t = Date.parse(s.starts_at) + a.offset * 60_000; return `${ACTIVITY_LABEL[a.kind]} ${clock(t)}–${clock(t + a.minutes * 60_000)}`; }).join(" · ")}</p>}
                {s.note && <p className="mt-0.5 text-[12.5px]" dir="auto">{s.note}</p>}
              </div>
              {kept?.adherence_pct != null && <span className="text-[12.5px] text-muted-fg">{Math.round(kept.adherence_pct)}% on schedule</span>}
              {inTrade.has(s.id) ? <StatusPill tone="warning">In a trade</StatusPill>
                : Date.parse(s.starts_at) > Date.now() && <Button size="sm" variant="secondary" aria-label={`Offer the shift on ${dayLabel(day)}, ${span(s)}`} onClick={() => onOffer(s)}><ArrowLeftRight className="h-3.5 w-3.5" />Offer</Button>}
            </div>
          );
        })}
        {!shifts.length && !off.length && <p className="text-[13px] text-muted-fg">No shift</p>}
      </div>
    </li>
  );
}

const ANY = "any", GIVE = "give";

function OfferDialog({ tid, shift, approval, onClose }: { tid: string; shift: Shift; approval: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["workforce", tid, "options", shift.id], queryFn: () => workforce.tradeOptions(tid, shift.id), staleTime: 0 });
  const [to, setTo] = useState(ANY);
  const [back, setBack] = useState(GIVE);
  const [note, setNote] = useState("");
  const people = (data?.colleagues ?? []).filter((c) => c.free || c.shifts.length);
  const one = people.find((c) => c.id === to);
  const send = useMutation({
    mutationFn: () => workforce.offerTrade(tid, { shift_id: shift.id, to_agent_id: to === ANY ? null : to, return_shift_id: back === GIVE ? null : back, note: note.trim() || null }),
    onSuccess: () => { toast.success(one ? `Offered to ${one.name}` : "Offered to your colleagues"); void qc.invalidateQueries({ queryKey: ["workforce", tid] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Offer this shift" description={`${shiftText(shift.starts_at, shift.ends_at)}. It stays yours until ${approval ? "a colleague accepts and your supervisor approves" : "a colleague accepts"}.`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={send.isPending} disabled={isLoading || !data?.colleagues.length || (!!one && !one.free && back === GIVE)} onClick={() => send.mutate()}>Send offer</Button></>}>
      {isLoading ? <Skeleton className="h-32" /> : error ? <p className="text-[13px] text-danger">{errorText(error)}</p> : !data!.colleagues.length ? <p className="text-[13px] text-muted-fg">Nobody else answers your queues, so there is no one to trade with.</p> : (
        <div className="space-y-4">
          <Field label="Offer it to" htmlFor="offer-to" hint={people.length < data!.colleagues.length ? "Colleagues who already work or are off then are not listed." : undefined}>
            <Select id="offer-to" value={to} onValueChange={(v) => { setTo(v); const c = people.find((x) => x.id === v); setBack(c && !c.free ? c.shifts[0]!.id : GIVE); }}
              options={[{ value: ANY, label: "Anyone on my queues" }, ...people.map((c) => ({ value: c.id, label: c.name }))]} />
          </Field>
          {one && one.shifts.length > 0 && (
            <Field label="In exchange for" htmlFor="offer-back">
              <Select id="offer-back" value={back} onValueChange={setBack} options={[...(one.free ? [{ value: GIVE, label: "Nothing, I give it away" }] : []), ...one.shifts.map((s) => ({ value: s.id, label: shiftText(s.starts_at, s.ends_at) }))]} />
            </Field>
          )}
          <Field label="Note (optional)" htmlFor="offer-note"><Input id="offer-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        </div>
      )}
    </Dialog>
  );
}
