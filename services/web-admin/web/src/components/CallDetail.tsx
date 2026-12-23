import { displayZone } from "@/lib/zone";
import { RecordingReview } from "./RecordingReview";
import { publicPilot } from "@/lib/pilot";
import { useMe } from "@/lib/session";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, ChevronDown, ChevronUp, Copy, FileAudio, Gavel, ListChecks, Lock, MessageSquareText, Search, ShieldCheck, Sparkles, Unlock } from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { duration } from "@/lib/format";
import { svc, useServiceAvailable } from "@/lib/svc";
import { tenantPath } from "@/lib/session";
import { findLines, timelineMarkers, transcriptText } from "@/lib/transcriptTools";
import {
  lineAt, list, ratioPct, scorePct, scoreTone, SPEAKER_LABEL,
  type CallInsights, type ConversationView, type RecordingRow, type TranscriptLine,
} from "@/lib/quality";
import { ScreenPlayback } from "@/components/ScreenPlayback";
import { RecordingPlayer, type PlayerHandle } from "@/components/RecordingPlayer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";

/**
 * Everything about one call: the recording, its transcript (click a line to hear it), the AI
 * summary, insights and QA scores, and the recording's retention and legal hold.
 * Parts whose service is not installed are left out.
 */
export function CallDetail({ tid, callId, audioSrc, fallbackSeconds, privileged, admin, autoPlay, find }: {
  tid: string;
  callId: string;
  /** Where the console streams the recording from; none when the call was not recorded. */
  audioSrc?: string;
  fallbackSeconds?: number;
  privileged: boolean;
  admin: boolean;
  autoPlay?: boolean;
  /** Words to look for in the transcript when it opens (e.g. the Recordings search). */
  find?: string;
}) {
  const canPlay = useMe().data?.user.recording_playback_allowed === true;
  const localId = publicPilot && privileged && canPlay ? audioSrc?.match(/\/cdrs\/(\d+)\/recording$/)?.[1] : undefined;
  const insightsUp = useServiceAvailable("conv-intel") && !publicPilot;
  const recordingsUp = useServiceAvailable("recordings");
  const player = useRef<PlayerHandle | null>(null);
  const [nowMs, setNowMs] = useState(-1);
  const [sound, setSound] = useState({ playing: false, rate: 1, seconds: fallbackSeconds ?? 0 });

  const conv = useQuery({
    queryKey: ["conv", tid, callId],
    enabled: insightsUp,
    retry: false,
    queryFn: () => svc<ConversationView>("conv-intel", `tenants/${tid}/conversations/${callId}`),
    // A finished call's transcript can still be replaced by the recording's for a few minutes.
    refetchInterval: (q) => (q.state.data?.conversation.post_call_status === "pending" ? 15_000 : false),
  });
  const rec = useQuery({
    queryKey: ["rec", tid, callId],
    enabled: canPlay && recordingsUp && privileged,
    queryFn: () => svc<{ items: RecordingRow[] | null }>("recordings", `tenants/${tid}/recordings?call_id=${encodeURIComponent(callId)}&limit=5`),
  });
  const recording = !canPlay ? undefined : list(rec.data?.items).find((r) => r.status !== "deleted") ?? list(rec.data?.items)[0];
  const lines = list(conv.data?.segments);
  const current = nowMs >= 0 ? lineAt(lines, nowMs) : -1;
  // The player's timeline: who spoke when, and pins for tracker hits and the quality evidence.
  const lanes = useMemo(() => lines.filter((l) => l.speaker !== "system").map((l) => ({ speaker: l.speaker, start_ms: l.start_ms, end_ms: l.end_ms })), [lines]);
  const markers = useMemo(() => timelineMarkers(conv.data?.insights ?? null), [conv.data?.insights]);

  return (
    <div className="space-y-3 py-1">
      {audioSrc && recording?.status !== "deleted" && (
        <RecordingPlayer src={audioSrc} fallbackSeconds={fallbackSeconds} autoPlay={autoPlay} handle={player} onTime={(s) => setNowMs(s * 1000)} onState={setSound} lanes={lanes} markers={markers} />
      )}
      {audioSrc && recording?.status !== "deleted" && (
        <ScreenPlayback tid={tid} callId={callId} audioMs={Math.max(0, nowMs)} totalMs={sound.seconds * 1000} playing={sound.playing} rate={sound.rate} onSeek={(ms) => player.current?.seek(ms / 1000)} />
      )}
      {recording?.status === "deleted" && (
        <Note icon={<FileAudio />}>The recording was deleted {recording.deleted_reason ? `(${recording.deleted_reason.replace(/_/g, " ")})` : ""}. The transcript and scores stay until their own retention ends.</Note>
      )}
      {localId && recording?.status !== "deleted" && <RecordingReview key={localId} tid={tid} id={localId} now={nowMs/1000} seek={s=>player.current?.seek(s)}/>}
      {insightsUp && (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <Transcript initialFind={find} loading={conv.isLoading} error={conv.error} lines={lines} source={conv.data?.conversation.source} pending={conv.data?.conversation.post_call_status === "pending"} current={current} onSeek={canPlay && audioSrc ? (ms) => player.current?.seek(ms / 1000) : undefined} />
          <div className="space-y-3">
            {conv.data?.summary && (
              <Panel icon={<MessageSquareText />} title="Summary" aside={conv.data.summary.status === "confirmed" ? <Tag tone="success">Confirmed by agent</Tag> : <Tag>Draft</Tag>}>
                <p className="text-[13px] leading-relaxed">{conv.data.summary.summary}</p>
                {conv.data.summary.disposition && <div className="mt-2 text-[12px] text-muted-fg">Outcome: <span className="font-medium text-fg">{conv.data.summary.disposition.replace(/_/g, " ")}</span></div>}
              </Panel>
            )}
            {conv.data?.insights && <InsightsPanel ins={conv.data.insights} onSeek={canPlay && audioSrc ? (ms) => player.current?.seek(ms / 1000) : undefined} />}
            {list(conv.data?.evaluations).length > 0 && (
              <Panel icon={<ListChecks />} title="Quality score">
                <ul className="space-y-1.5">
                  {list(conv.data?.evaluations).map((e) => (
                    <li key={e.id} className="flex items-center gap-2 text-[13px]">
                      <Tag tone={scoreTone(e.score_pct)}>{scorePct(e.score_pct)}</Tag>
                      <span className="min-w-0 flex-1 truncate">{e.scorecard_name}</span>
                      {e.needs_review && <Tag tone="warning">Needs review</Tag>}
                      {e.status === "disputed" && <Tag tone="danger">Disputed</Tag>}
                      <Link to={tenantPath(tid, `quality?evaluation=${e.id}`)} className="text-[12px] font-medium text-primary hover:underline">Open</Link>
                    </li>
                  ))}
                </ul>
              </Panel>
            )}
            {recording && <RecordingPanel tid={tid} r={recording} admin={admin} />}
          </div>
        </div>
      )}
      {!insightsUp && recording && <RecordingPanel tid={tid} r={recording} admin={admin} />}
    </div>
  );
}

function Transcript({ initialFind, loading, error, lines, source, pending, current, onSeek }: {
  initialFind?: string; loading: boolean; error: unknown; lines: TranscriptLine[]; source?: string; pending: boolean; current: number; onSeek?: (ms: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [find, setFind] = useState(initialFind ?? "");
  const [hit, setHit] = useState(0);
  const hits = useMemo(() => findLines(lines, find), [lines, find]);
  useEffect(() => {
    if (current < 0 || find) return;
    box.current?.querySelector(`[data-i="${current}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [current, find]);
  useEffect(() => {
    if (!hits.length) return;
    box.current?.querySelector(`[data-i="${hits[hit % hits.length]}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [hits, hit]);
  const copy = () => {
    void navigator.clipboard?.writeText(transcriptText(lines)).then(() => toast.success("Transcript copied."), () => toast.error("Your browser did not allow copying."));
  };

  let body;
  if (loading) body = <div className="space-y-2 p-4">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-8" />)}</div>;
  else if (error instanceof ApiError && error.status === 404)
    body = <p className="p-4 text-[13px] text-muted-fg">No transcript for this call. Calls are transcribed when an agent or extension answered them and transcription is on in Recording and AI settings.</p>;
  else if (error) body = <p className="p-4 text-[13px] text-danger">{errorText(error)}</p>;
  else if (lines.length === 0) body = <p className="p-4 text-[13px] text-muted-fg">{pending ? "The transcript is being prepared from the recording. This takes a few minutes after the call." : "Nothing was transcribed for this call."}</p>;
  else
    body = (
      <ol className="space-y-1 p-2">
        {lines.map((l, i) =>
          l.speaker === "system" ? (
            <li key={l.seq} className="px-2 py-1 text-center text-[11.5px] text-muted-fg">{l.text}</li>
          ) : (
            <li key={l.seq} data-i={i}>
              <button
                type="button"
                disabled={!onSeek}
                onClick={() => onSeek?.(l.start_ms)}
                className={cn(
                  "flex w-full gap-3 rounded-md px-2 py-1.5 text-left transition-colors enabled:hover:bg-muted",
                  i === current && "bg-primary/10",
                  hits.length > 0 && hits[hit % hits.length] === i && "ring-1 ring-warning",
                )}
              >
                <span className="w-11 shrink-0 pt-px font-mono text-[11.5px] tabular text-muted-fg">{duration(l.start_ms / 1000)}</span>
                <span className={cn("w-16 shrink-0 text-[12px] font-semibold", l.speaker === "customer" ? "text-teal-700 dark:text-teal-300" : l.speaker === "agent" ? "text-primary dark:text-blue-300" : "text-muted-fg")}>{SPEAKER_LABEL[l.speaker]}</span>
                <span className="min-w-0 flex-1 text-[13px] leading-relaxed" dir="auto"><Highlight text={l.text} find={find} /></span>
              </button>
            </li>
          ),
        )}
      </ol>
    );

  return (
    <div className="flex max-h-[460px] min-h-[160px] flex-col overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-[12.5px] font-semibold">
        Transcript
        {source === "recording" && <Tag tone="info">From the recording</Tag>}
        {source === "live" && lines.some((l) => l.speaker === "unknown") && <Tag>Live, speakers not separated</Tag>}
        {onSeek && lines.length > 0 && <span className="ml-auto hidden text-[11.5px] font-normal text-muted-fg sm:inline">Click a line to hear it</span>}
      </div>
      {lines.length > 0 && (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-fg" aria-hidden />
            <input value={find} onChange={(e) => { setFind(e.target.value); setHit(0); }}
              onKeyDown={(e) => { if (e.key === "Enter" && hits.length) { e.preventDefault(); setHit((h) => (h + (e.shiftKey ? hits.length - 1 : 1)) % hits.length); } }}
              placeholder="Find in transcript" aria-label="Find in transcript"
              className="h-7 w-full rounded-md border border-input bg-card pl-7 pr-2 text-[12.5px] outline-none focus:border-primary" />
          </div>
          {find && <span className="shrink-0 text-[11.5px] tabular text-muted-fg" aria-live="polite">{hits.length ? `${(hit % hits.length) + 1} of ${hits.length}` : "No match"}</span>}
          {find && hits.length > 1 && <>
            <button type="button" aria-label="Previous match" onClick={() => setHit((h) => (h + hits.length - 1) % hits.length)} className="rounded p-1 text-muted-fg hover:bg-muted hover:text-fg"><ChevronUp className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label="Next match" onClick={() => setHit((h) => (h + 1) % hits.length)} className="rounded p-1 text-muted-fg hover:bg-muted hover:text-fg"><ChevronDown className="h-3.5 w-3.5" /></button>
          </>}
          <button type="button" onClick={copy} className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-muted-fg hover:bg-muted hover:text-fg"><Copy className="h-3.5 w-3.5" aria-hidden />Copy</button>
        </div>
      )}
      <div ref={box} className="min-h-0 flex-1 overflow-y-auto scroll-thin">{body}</div>
    </div>
  );
}

function InsightsPanel({ ins, onSeek }: { ins: CallInsights; onSeek?: (ms: number) => void }) {
  const talk = ins.customer_talk_ms + ins.agent_talk_ms;
  const agentPct = talk > 0 ? (ins.agent_talk_ms / talk) * 100 : 0;
  return (
    <Panel icon={<Sparkles />} title="Insights" aside={<span className="text-[11px] text-muted-fg">{ins.method === "model" ? "AI" : "Rules"}</span>}>
      {ins.reason && <p className="text-[13px]"><span className="text-muted-fg">Reason: </span>{ins.reason}</p>}
      {list(ins.topics).length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">{ins.topics.map((t) => <Tag key={t} tone="primary">{t}</Tag>)}</div>
      )}
      {talk > 0 && (
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-[11.5px] text-muted-fg"><span>Agent {ratioPct(ins.agent_talk_ratio)}</span><span>Customer {ratioPct(ins.agent_talk_ratio === null ? null : 1 - ins.agent_talk_ratio)}</span></div>
          <div className="flex h-2 overflow-hidden rounded-full bg-info/30"><div className="bg-primary" style={{ width: `${agentPct}%` }} /></div>
          <div className="mt-2 grid grid-cols-3 gap-2 text-[11.5px] text-muted-fg">
            <span>Silence <b className="font-medium text-fg">{duration(ins.silence_ms / 1000)}</b></span>
            <span>Overtalk <b className="font-medium text-fg">{duration(ins.overtalk_ms / 1000)}</b></span>
            <span>Interruptions <b className="font-medium text-fg">{ins.interruptions}</b></span>
          </div>
        </div>
      )}
      {list(ins.tracker_hits).length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {ins.tracker_hits.map((h) => (
            <button key={h.tracker_id} type="button" disabled={!onSeek} onClick={() => onSeek?.(h.first_ms)} title="Hear the first mention">
              <Tag tone={h.kind === "risk" ? "danger" : h.kind === "compliance" ? "success" : "neutral"}>{h.name} ×{h.count}</Tag>
            </button>
          ))}
        </div>
      )}
      {list(ins.action_items).length > 0 && (
        <div className="mt-3">
          <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">Follow-ups promised</div>
          <ul className="space-y-1 text-[13px]">
            {ins.action_items.map((a, i) => (
              <li key={i} className="flex gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-fg" /><span>{a.text}{a.due ? <span className="text-muted-fg"> · {a.due}</span> : null}</span></li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

function RecordingPanel({ tid, r, admin }: { tid: string; r: RecordingRow; admin: boolean }) {
  const qc = useQueryClient();
  const [holdOpen, setHoldOpen] = useState(false);
  const [reason, setReason] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["rec", tid, r.call_id] });
  const hold = useMutation({
    mutationFn: (on: boolean) => svc("recordings", `tenants/${tid}/recordings/${r.id}/legal-hold`, on ? { method: "PUT", body: { reason } } : { method: "DELETE" }),
    onSuccess: (_, on) => { toast.success(on ? "Legal hold placed. The recording will not be deleted." : "Legal hold lifted."); setHoldOpen(false); setReason(""); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const verify = useMutation({
    mutationFn: () => svc<{ result: string }>("recordings", `tenants/${tid}/recordings/${r.id}/verify`, { method: "POST" }),
    onSuccess: (v) => (v.result === "intact" ? toast.success("The file is unchanged since it was recorded.") : toast.error(v.result === "changed" ? "The file has changed since it was recorded." : v.result === "missing" ? "The file is missing." : "This file has no stored checksum to compare.")),
    onError: (e) => toast.error(errorText(e)),
  });
  const retention = useMemo(() => {
    if (r.legal_hold) return "Kept while on legal hold";
    if (r.delete_after) return `Deleted automatically after ${new Date(r.delete_after).toLocaleDateString("en-GB", { timeZone: displayZone(), day: "numeric", month: "short", year: "numeric" })}`;
    return "Kept until deleted";
  }, [r]);
  return (
    <Panel icon={<FileAudio />} title="Recording" aside={r.legal_hold ? <Tag tone="warning"><Gavel className="h-3 w-3" />Legal hold</Tag> : null}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12.5px]">
        <dt className="text-muted-fg">Status</dt><dd>{r.status === "ready" ? "Stored" : r.status}{r.channels === 2 ? " · stereo" : ""}{r.duration_sec ? ` · ${duration(r.duration_sec)}` : ""}</dd>
        <dt className="text-muted-fg">Why</dt><dd>{r.reason === "policy" ? "Recording policy" : r.reason === "on_demand" ? "Started on request" : "Extension setting"}</dd>
        <dt className="text-muted-fg">Retention</dt><dd>{retention}</dd>
        {r.legal_hold && r.legal_hold_reason && (<><dt className="text-muted-fg">Hold reason</dt><dd>{r.legal_hold_reason}</dd></>)}
      </dl>
      {r.status === "ready" && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" loading={verify.isPending} onClick={() => verify.mutate()}><ShieldCheck className="h-3.5 w-3.5" />Check integrity</Button>
          {admin && (r.legal_hold
            ? <Button size="sm" variant="secondary" loading={hold.isPending} onClick={() => hold.mutate(false)}><Unlock className="h-3.5 w-3.5" />Lift legal hold</Button>
            : <Button size="sm" variant="secondary" onClick={() => setHoldOpen(true)}><Lock className="h-3.5 w-3.5" />Legal hold</Button>)}
        </div>
      )}
      <Dialog
        open={holdOpen}
        onOpenChange={setHoldOpen}
        title="Place a legal hold"
        description="A held recording is never deleted, by retention or by anyone, until the hold is lifted. The hold and its reason are written to the recording's audit trail."
        footer={<><Button variant="secondary" onClick={() => setHoldOpen(false)}>Cancel</Button><Button disabled={!reason.trim()} loading={hold.isPending} onClick={() => hold.mutate(true)}>Place hold</Button></>}
      >
        <Field label="Reason" hint="For example a case or ticket number.">
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
        </Field>
      </Dialog>
    </Panel>
  );
}

function Panel({ icon, title, aside, children }: { icon: ReactNode; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="mb-2 flex items-center gap-2 text-[12.5px] font-semibold [&>svg]:h-4 [&>svg]:w-4 [&>svg]:text-muted-fg">
        {icon}
        <span className="flex-1">{title}</span>
        {aside}
      </div>
      {children}
    </div>
  );
}

function Note({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2 text-[12.5px] text-muted-fg [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0">
      {icon}
      <span>{children}</span>
    </div>
  );
}


/** The text with every case-insensitive occurrence of `find` marked. */
function Highlight({ text, find }: { text: string; find: string }) {
  const f = find.trim();
  if (!f) return <>{text}</>;
  const parts = text.split(new RegExp(`(${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "i"));
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="rounded-sm bg-warning/30 px-0.5 text-fg">{p}</mark> : p))}</>;
}

/** Badge with text shades that keep AA contrast on the tinted fill in dark mode too. */
const DARK_TEXT = { neutral: "", primary: "dark:text-blue-300", success: "dark:text-emerald-300", warning: "dark:text-amber-300", danger: "dark:text-red-300", info: "dark:text-sky-300" } as const;
function Tag({ tone = "neutral", className, ...p }: ComponentProps<typeof Badge>) {
  return <Badge tone={tone} className={cn(DARK_TEXT[tone], className)} {...p} />;
}
