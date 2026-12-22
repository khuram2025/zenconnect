import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight, CalendarOff, Plus } from "lucide-react";
import { toast } from "sonner";
import { StatusPill, type PillTone } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { errorText } from "@/lib/api";
import { TIME_OFF_LABEL, dayLabel, span, timeOffText, workforce, type TimeOff, type Trade, type WorkforceAgent } from "@/lib/workforce";
import { ymd } from "@/lib/zone";
import { TimeOffDialog } from "./TimeOffDialog";

export const REQUEST_STATUS: Record<TimeOff["status"] | Trade["status"], { label: string; tone: PillTone }> = {
  pending: { label: "Waiting", tone: "warning" }, offered: { label: "Waiting for a colleague", tone: "warning" }, accepted: { label: "Waiting for approval", tone: "warning" },
  approved: { label: "Approved", tone: "success" }, declined: { label: "Declined", tone: "danger" }, cancelled: { label: "Withdrawn", tone: "neutral" },
};
export const shiftText = (from: string, to: string) => `${dayLabel(ymd(from))}, ${span({ starts_at: from, ends_at: to })}`;

export function tradeText(t: Trade, name: (id: string | null) => string): string {
  const give = `${name(t.from_agent)} gives ${t.to_agent ? name(t.to_agent) : "any colleague"} the shift on ${shiftText(t.shift_starts_at, t.shift_ends_at)}`;
  return t.return_starts_at && t.return_ends_at ? `${give} and takes ${shiftText(t.return_starts_at, t.return_ends_at)}` : give;
}

type Ask = { what: string; approve: boolean; run: (note: string | null) => Promise<unknown> };

/** Time off and shift trades waiting for an answer, and what was decided in the last 30 days. */
export function RequestsTab({ tid, agents }: { tid: string; agents: WorkforceAgent[] }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["workforce", tid, "requests"], queryFn: () => workforce.requests(tid), refetchInterval: 30_000 });
  const [ask, setAsk] = useState<Ask | null>(null);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState("");
  const decide = useMutation({
    mutationFn: (a: Ask) => a.run(a.approve ? null : note.trim() || null),
    onSuccess: (_, a) => { toast.success(a.approve ? "Approved" : "Declined"); setAsk(null); setNote(""); void qc.invalidateQueries({ queryKey: ["workforce", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (isLoading) return <Skeleton className="h-64" />;
  if (error) return <Card><EmptyState icon={<CalendarOff />} title="Requests did not load" description={errorText(error)} /></Card>;
  const { time_off, trades, names } = data!;
  const name = (id: string | null) => (id && names[id]) || "Someone";
  const waitingOff = time_off.filter((t) => t.status === "pending"), waitingTrades = trades.filter((t) => t.status === "offered" || t.status === "accepted");
  const answers = (run: (approve: boolean, note: string | null) => Promise<unknown>, what: string) => (
    <div className="flex gap-2">
      <Button size="sm" variant="secondary" aria-label={`Decline: ${what}`} onClick={() => { setNote(""); setAsk({ what, approve: false, run: (n) => run(false, n) }); }}>Decline</Button>
      <Button size="sm" aria-label={`Approve: ${what}`} loading={decide.isPending && decide.variables?.what === what && decide.variables.approve} onClick={() => decide.mutate({ what, approve: true, run: (n) => run(true, n) })}>Approve</Button>
    </div>
  );
  const offLine = (t: TimeOff) => `${name(t.agent_id)}, ${TIME_OFF_LABEL[t.kind].toLowerCase()}, ${timeOffText(t)}`;
  const past = [
    ...time_off.filter((t) => t.status !== "pending").map((t) => ({ id: t.id, at: t.decided_at ?? t.created_at, text: offLine(t), status: t.status, note: t.decision_note, back: t.status === "approved" && Date.parse(t.ends_at) > Date.now() ? t : null })),
    ...trades.filter((t) => t.closed_at).map((t) => ({ id: t.id, at: t.closed_at!, text: tradeText(t, name), status: t.status, note: t.closed_note, back: null })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <div className="space-y-5">
      <div className="flex justify-end"><Button size="sm" variant="secondary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />Add time off</Button></div>
      <Card>
        <CardHeader title="Time off" description="Approved days show in the schedule. A shift already planned at that time is not counted as cover." />
        {waitingOff.length === 0 ? <p className="px-5 pb-5 pt-3 text-[13px] text-muted-fg">No request is waiting.</p> : (
          <ul className="mt-3 divide-y divide-border border-t border-border">
            {waitingOff.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="text-[13.5px] font-medium">{name(t.agent_id)}</p>
                  <p className="text-[12.5px] text-muted-fg">{TIME_OFF_LABEL[t.kind]} · {timeOffText(t)}{t.shifts ? ` · ${t.shifts} planned ${t.shifts === 1 ? "shift" : "shifts"} then` : ""}</p>
                  {t.note && <p className="mt-0.5 text-[12.5px]" dir="auto">{t.note}</p>}
                </div>
                {answers((ok, n) => workforce.decideTimeOff(tid, t.id, ok, n), offLine(t))}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Shift trades" description="A colleague accepts first, then you approve. Approving moves the shifts at once." />
        {waitingTrades.length === 0 ? <p className="px-5 pb-5 pt-3 text-[13px] text-muted-fg">No trade is open.</p> : (
          <ul className="mt-3 divide-y divide-border border-t border-border">
            {waitingTrades.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
                <div className="min-w-0 flex-1 basis-56"><p className="text-[13.5px]">{tradeText(t, name)}</p>{t.note && <p className="mt-0.5 text-[12.5px] text-muted-fg" dir="auto">{t.note}</p>}</div>
                {t.can_decide ? answers((ok, n) => workforce.decideTrade(tid, t.id, ok, n), tradeText(t, name)) : <StatusPill tone="neutral">{t.status === "offered" ? "Waiting for a colleague" : "Another supervisor decides"}</StatusPill>}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Answered" description="The last 30 days, and time off still to come." />
        {past.length === 0 ? <EmptyState icon={<ArrowLeftRight />} title="Nothing yet" className="py-8" /> : (
          <ul className="mt-3 divide-y divide-border border-t border-border">
            {past.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-5 py-2.5 text-[13px]">
                <div className="min-w-0 flex-1 basis-56">{p.text}{p.note && <span className="block text-[12.5px] text-muted-fg" dir="auto">{p.note}</span>}</div>
                {p.back && <Button size="sm" variant="ghost" aria-label={`Take back: ${p.text}`} onClick={() => { const t = p.back!; setNote(""); setAsk({ what: p.text, approve: false, run: (n) => workforce.decideTimeOff(tid, t.id, false, n) }); }}>Take back</Button>}
                <StatusPill tone={REQUEST_STATUS[p.status].tone}>{REQUEST_STATUS[p.status].label}</StatusPill>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Dialog open={!!ask} onOpenChange={(v) => !v && setAsk(null)} title="Decline this request?" description={ask?.what}
        footer={<><Button variant="secondary" onClick={() => setAsk(null)}>Cancel</Button><Button variant="danger" loading={decide.isPending} onClick={() => ask && decide.mutate(ask)}>Decline</Button></>}>
        <Field label="Reason, shown to the agent (optional)" htmlFor="decline-note"><Input id="decline-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
      {adding && <TimeOffDialog tid={tid} agents={agents} onClose={() => setAdding(false)} />}
    </div>
  );
}
