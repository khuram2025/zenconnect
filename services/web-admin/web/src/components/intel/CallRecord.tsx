import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight, Clock, Hourglass, Languages, Link2, ListTree, MessagesSquare, PhoneOff, Star, Tag, Timer } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, errorText } from "@/lib/api";
import { displayZone } from "@/lib/zone";
import { useMe } from "@/lib/session";
import { phone, shortDuration } from "@/lib/format";
import { cn } from "@/lib/cn";
import { parties, DIRECTION, languageName, type Answer, type CallRecordData, type Evaluation, type Evidence } from "@/lib/callIntel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { DirectionMark, HandledBy, MoodPill, OutcomePill, ScorePill } from "./bits";
import { usePlayback } from "./usePlayback";
import { ReviewTools } from "./ReviewTools";
import { CallPlayer } from "./CallPlayer";
import { ScreenPlayback } from "@/components/ScreenPlayback";
import { CallTranscript, lineKey } from "./CallTranscript";
import { CustomerPanel, JourneyPanel, Panel, QualityPanel, SummaryPanel } from "./CallPanels";

export interface CallRecordProps {
  tid: string;
  /** The call's id (the call uuid of its call record). */
  callId: string;
  /**
   * Inside another screen (a side pane 640 to 760 px wide): no back link, no page margins, one column.
   * The record is the same otherwise.
   */
  embedded?: boolean;
  /** Where "Back" goes, and the neighbours in the list the record was opened from. */
  back?: string;
  previous?: string | null;
  next?: string | null;
  /** Called with a neighbour's call id (embedded screens move their own selection). */
  onOpen?: (callId: string) => void;
}

/**
 * One call's record: who called and what happened, the player with a timeline of who spoke when, the
 * transcript of the AI agent's part and the person's part, the AI summary with follow-ups, the quality score
 * with the evidence for every answer, the customer and their other calls, and the call's journey.
 * Everything comes from GET /tenants/{tid}/call-intelligence/calls/{call id}.
 */
export function CallRecord({ tid, callId, embedded = false, back, previous, next, onOpen }: CallRecordProps) {
  const q = useQuery({
    queryKey: ["ci-call", tid, callId],
    queryFn: () => api<CallRecordData>(`/tenants/${tid}/call-intelligence/calls/${callId}`),
    retry:false,staleTime:0,refetchInterval:q=>{const c=q.state.data?.call;return c?.processing==="pending"|| (c?.recorded && c.processing==="none" && Date.now()-Date.parse(c.started_at)<300000)?5000:false},
  });
  const wrap = (children: ReactNode) => <div className={embedded ? "min-w-0" : "mx-auto max-w-[1440px] px-4 py-5 sm:px-6"} data-testid="ci-record">{children}</div>;
  const backLink = !embedded && back ? (
    <Link to={back} className="mb-3 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-muted-fg hover:text-fg"><ArrowLeft className="h-3.5 w-3.5" aria-hidden />All calls</Link>
  ) : null;

  if (q.isLoading) {
    return wrap(<>{backLink}<div className="space-y-4"><Skeleton className="h-28" /><div className={cn("grid gap-4", !embedded && "xl:grid-cols-[minmax(0,1fr)_400px]")}><Skeleton className="h-[520px]" /><Skeleton className="h-[520px]" /></div></div></>);
  }
  if (q.error || !q.data) {
    const missing = q.error instanceof ApiError && q.error.status === 404;
    const locked = q.error instanceof ApiError && q.error.code === "playback_required";
    return wrap(<>{backLink}<Card><EmptyState icon={missing ? <PhoneOff /> : <AlertTriangle />}
      title={locked ? "Playback permission required" : missing ? "This call is not here" : "The call could not be loaded"}
      description={missing ? "It may be outside the queues you supervise, or it was removed under the company's retention rules." : errorText(q.error)}
      action={missing || locked ? undefined : <Button variant="secondary" onClick={() => void q.refetch()}>Try again</Button>} /></Card></>);
  }
  return wrap(<>{backLink}<Loaded d={q.data} tid={tid} embedded={embedded} previous={previous} next={next} onOpen={onOpen} /></>);
}

function Loaded({ d, tid, embedded, previous, next, onOpen }: { d: CallRecordData; tid: string; embedded: boolean } & Pick<CallRecordProps, "previous" | "next" | "onOpen">) {
  const { call } = d;
  const { data: me } = useMe();
  const mayListen = me?.user.recording_playback_allowed !== false;
  const src = d.recording.available && mayListen ? `/api/v1/tenants/${tid}/cdrs/${d.recording.cdr_id}/recording` : null;
  const lastLine = Math.max(0, ...d.parts.flatMap((p) => p.segments.map((s) => s.at_ms + (s.end_ms - s.start_ms))));
  const pb = usePlayback({ src, totalMs: Math.max(call.duration_seconds * 1000, lastLine), audioOffsetMs: d.recording.offset_ms });
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => { if (!focus) return; const t = setTimeout(() => setFocus(null), 4000); return () => clearTimeout(t); }, [focus]);

  // Which transcript lines the quality answers quote, per part.
  const evidence = useMemo(() => {
    const m = new Map<string, Answer[]>();
    for (const e of d.quality) for (const a of e.answers) for (const ev of a.evidence ?? []) {
      const k = lineKey(e.part, ev.seq);
      if (!(m.get(k) ?? []).some((x) => x.criterion_id === a.criterion_id)) m.set(k, [...(m.get(k) ?? []), a]);
    }
    return m;
  }, [d.quality]);
  const toEvidence = (e: Evaluation, ev: Evidence) => {
    const part = d.parts.find((p) => p.kind === e.part);
    setFocus(lineKey(e.part, ev.seq));
    pb.seek((part?.offset_ms ?? 0) + (ev.at_ms??0));
  };

  const name = call.direction==="internal"?parties(call):call.customer.name??phone(call.customer.number);
  const started = new Date(call.started_at);
  const copy = async () => {
    try { await navigator.clipboard.writeText(window.location.href); toast.success("Link to this call copied"); }
    catch { toast.error("The link could not be copied"); }
  };
  const lines = d.parts.reduce((n, p) => n + p.segments.length, 0);

  return (
    <div className="space-y-4">
      <Card className="min-w-0 p-4 sm:p-5" data-testid="ci-head">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
          <DirectionMark call={call} size={44} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h1 className="min-w-0 truncate text-[20px] font-semibold leading-tight tracking-tight" data-testid="ci-title">{name}</h1>
              <OutcomePill call={call} />
              {call.mood && <MoodPill mood={call.mood} estimated={call.tone_estimated} />}
              {call.score && <ScorePill score={call.score} />}
            </div>
            <p className="mt-1 text-[12.5px] text-muted-fg">
              {[call.direction!=="internal" && call.customer.name && call.customer.number ? phone(call.customer.number) : null, `${DIRECTION[call.direction]} call`,
                started.toLocaleString("en-GB", { timeZone: displayZone(), weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })].filter(Boolean).join(" · ")}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {(previous !== undefined || next !== undefined) && (
              <>
                <NavButton label="Newer call" id={previous} onOpen={onOpen}><ChevronLeft className="h-4 w-4" /></NavButton>
                <NavButton label="Older call" id={next} onOpen={onOpen}><ChevronRight className="h-4 w-4" /></NavButton>
              </>
            )}
            {!embedded && <Button variant="secondary" size="sm" onClick={() => void copy()}><Link2 className="h-3.5 w-3.5" />Copy link</Button>}
          </div>
        </div>

        <dl className={cn("mt-4 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border pt-4 sm:grid-cols-3", !embedded && "lg:grid-cols-6")}>
          {call.direction==="internal"?<HeadFact icon={<MessagesSquare/>} label="Call type">Extension</HeadFact>:<HeadFact icon={<MessagesSquare />} label="Handled by"><HandledBy call={call} size={22} /></HeadFact>}
          <HeadFact icon={<Tag />} label="Reason">{call.topic ?? "–"}</HeadFact>
          {call.direction==="internal"?<HeadFact icon={<ListTree/>} label="Caller">{call.from.number}</HeadFact>:<HeadFact icon={<ListTree />} label="Queue">{call.queue?.name ?? "–"}</HeadFact>}
          <HeadFact icon={<Timer />} label="Length">
            <span className="tabular">{shortDuration(call.duration_seconds)}</span>
            {call.talk_seconds > 0 && call.talk_seconds !== call.duration_seconds && <span className="font-normal text-muted-fg"> · {shortDuration(call.talk_seconds)} talking</span>}
          </HeadFact>
          {call.direction==="internal"?<HeadFact icon={<Hourglass/>} label="Recipient">{call.to.number}</HeadFact>:<HeadFact icon={<Hourglass />} label="Waited in queue">{call.wait_seconds === null ? "–" : <span className="tabular">{shortDuration(call.wait_seconds)}</span>}</HeadFact>}
          <HeadFact icon={call.csat ? <Star /> : <Languages />} label={call.csat ? "Survey answer" : "Language"}>
            {call.csat ? <span className="tabular">{call.csat} out of 5</span> : languageName(call.language) ?? "–"}
          </HeadFact>
        </dl>
      </Card>

      <ReviewTools d={d} tid={tid}/>
      <div className={cn("grid items-start gap-4", !embedded && "xl:grid-cols-[minmax(0,1fr)_400px]")}>
        <div className="min-w-0 space-y-4">
          <Panel testId="ci-conversation" icon={<Clock />} title="Recording and transcript"
            aside={lines > 0 && <span className="text-[11.5px] text-muted-fg">{lines} lines</span>}>
            <CallPlayer d={d} pb={pb} expectAudio={!!src && pb.mode === "replay" && !pb.audioError} />
            {d.recording.available && (
              <div className="mt-4">
                <ScreenPlayback tid={tid} callId={call.call_id} audioMs={pb.posMs - d.recording.offset_ms} totalMs={pb.totalMs - d.recording.offset_ms}
                  playing={pb.playing} rate={pb.rate} onSeek={(ms) => pb.seek(ms + d.recording.offset_ms)} />
              </div>
            )}
            <div className="mt-4 border-t border-border pt-4">
              <CallTranscript d={d} pb={pb} evidence={evidence} focus={focus} embedded={embedded} />
            </div>
          </Panel>
          {embedded && <SummaryPanel d={d} />}
        </div>
        <div className="min-w-0 space-y-4">
          {!embedded && <SummaryPanel d={d} />}
          <QualityPanel key={call.call_id} d={d} onEvidence={toEvidence} />
          {call.direction!=="internal" && <CustomerPanel d={d} tid={tid} embedded={embedded} />}
          <JourneyPanel d={d} onSeek={(ms) => pb.seek(ms)} />
        </div>
      </div>
    </div>
  );
}

function HeadFact({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 text-[11px] font-medium text-muted-fg"><span className="[&>svg]:h-3 [&>svg]:w-3" aria-hidden>{icon}</span>{label}</dt>
      <dd className="mt-1 min-w-0 truncate text-[13px] font-medium">{children}</dd>
    </div>
  );
}

function NavButton({ label, id, onOpen, children }: { label: string; id?: string | null; onOpen?: (id: string) => void; children: ReactNode }) {
  return (
    <Button variant="secondary" size="iconSm" aria-label={label} title={label} disabled={!id} onClick={() => id && onOpen?.(id)}>{children}</Button>
  );
}
