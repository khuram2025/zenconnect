import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowRightLeft, Bot, Check, Coffee, Globe, Headset, Lightbulb, Mic, MicOff, Pause, Phone, PhoneIncoming, PhoneOff, Play,
  Sparkles, User, Clock, Info, BookOpen, Zap, PhoneForwarded,
} from "lucide-react";
import { useMe, useTenantId, rolesIn } from "@/lib/session";
import { useLive, useNow, type LiveCall, type Segment, type Suggestion } from "@/lib/live";
import { segmentFrom, suggestionFrom } from "@server/live/projection";
import { api, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RecordingControls } from "@/components/RecordingControls";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Avatar, EmptyState, Kbd, Skeleton } from "@/components/ui/misc";
import { LANG_LABEL, LiveIndicator, SentimentBar, StateChip, STATE_META } from "@/components/live";
import { cn } from "@/lib/cn";
import { duration, phone, shortDuration } from "@/lib/format";
import type { Envelope } from "@server/events/types";
import type { Softphone } from "@/lib/softphone";
import { usePhone } from "@/lib/phone";
import { PhoneCard } from "@/components/PhoneCard";
import { PreviewDialer } from "@/components/PreviewDialer";
import { AskForHelp, type HelpCall } from "@/components/collab/AskForHelp";

const DISPOSITIONS = ["Resolved", "Follow-up needed", "Escalated", "Sale", "Information only", "Wrong number"];
const LANG_NAME: Record<string, string> = { en: "English", ar: "Arabic" };

export function AgentDesktopPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const { live, status, simulated, lag, onEvent } = useLive(tid);
  const now = useNow();
  const [practiceExt, setPracticeExt] = useState<string | null>(null);
  const ext = me?.user.extension ?? practiceExt;

  const agent = ext && live ? live.agents.get(ext) : undefined;
  const call = agent?.call_uuid && live ? live.calls.get(agent.call_uuid) : undefined;

  const control = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      try {
        await post(`/tenants/${tid}/agent/control`, { action, ...(me?.user.extension ? {} : { extension: ext }), ...extra });
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [tid, ext, me?.user.extension],
  );
  // The browser phone logs in as the user's own extension only (not when an admin practises as another).
  // It is the same phone as the top bar (one registration per browser tab).
  const shared = usePhone().phone;
  const ownExt = !!me?.user.extension && ext === me.user.extension && !!shared;
  const sp = ownExt ? shared : null;

  if (!live) {
    return <div className="grid h-full gap-4 p-4 lg:grid-cols-[280px_1fr_320px]"><Skeleton className="h-full" /><Skeleton className="h-full" /><Skeleton className="h-full" /></div>;
  }

  if (!ext) {
    const options = [...live.agents.values()].map((a) => ({ value: a.extension, label: `${a.extension} · ${a.name}` }));
    return (
      <div className="mx-auto max-w-xl px-6 py-16">
        <Card>
          <EmptyState
            icon={<Headset />}
            title="Your account has no extension"
            description={isAdmin ? "Link an extension to your user in Users to take calls. To try the desktop now, act as one of the agents below." : "Ask an administrator to link an extension to your account in Users."}
            action={isAdmin && options.length > 0 && (
              <div className="w-72 text-left"><Select value="" onValueChange={setPracticeExt} options={options} placeholder="Act as an extension…" /></div>
            )}
          />
        </Card>
      </div>
    );
  }

  const state = agent?.state ?? "offline";

  return (
    <div className="flex h-full flex-col">
      <StatusBar
        name={agent?.name ?? me?.user.display_name ?? ""}
        ext={ext}
        practice={!me?.user.extension}
        state={state}
        since={agent?.since ?? now}
        now={now}
        handled={agent?.handled ?? 0}
        talk={agent?.talk_seconds ?? 0}
        status={status}
        lag={lag}
        simulated={simulated}
        onState={(s) => control("set_state", { state: s })}
        helpCall={call ? { call_id: call.call_uuid, number: call.caller_id_number, name: call.caller_name, direction: call.direction, queue: call.queue, started_at: call.started_at } : null}
      />
      <div className="grid min-h-0 flex-1 gap-4 p-4 lg:grid-cols-[272px_minmax(0,1fr)] xl:grid-cols-[272px_minmax(0,1fr)_330px]">
        <div className="flex min-h-0 flex-col gap-4">
          {sp && <PhoneCard tid={tid} sp={sp} now={now} />}
          <PreviewDialer tid={tid} ext={ext} />
          <QueueColumn live={live} now={now} />
        </div>
        <ActiveColumn key={call?.call_uuid ?? "idle"} tid={tid} call={call} state={state} now={now} simulated={simulated} phone={sp} control={control} onEvent={onEvent} agents={[...live.agents.values()].filter((a) => a.extension !== ext)} />
      </div>
    </div>
  );
}

function StatusBar(p: {
  name: string; ext: string; practice: boolean; state: keyof typeof STATE_META; since: number; now: number; handled: number; talk: number;
  status: string; lag: number | null; simulated: boolean; onState: (s: string) => void; helpCall: HelpCall | null;
}) {
  const canChange = p.state !== "busy" && p.state !== "ringing";
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-border bg-card px-5 py-3">
      <div className="flex items-center gap-3">
        <div className="relative">
          <Avatar name={p.name} size={36} />
          <span className={cn("absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-card", STATE_META[p.state].dot)} />
        </div>
        <div>
          <div className="text-[13.5px] font-semibold">{p.name}{p.practice && <span className="ml-2 text-[11.5px] font-medium text-warning">acting as this agent</span>}</div>
          <div className="text-[12px] text-muted-fg">Extension {p.ext}</div>
        </div>
      </div>
      <div className="flex items-center gap-1 rounded-xl bg-muted p-1" role="radiogroup" aria-label="Your status">
        {(["available", "away"] as const).map((s) => (
          <button
            key={s}
            role="radio"
            aria-checked={p.state === s}
            disabled={!canChange}
            onClick={() => p.onState(s)}
            className={cn(
              "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              p.state === s ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg",
            )}
          >
            {s === "available" ? <Check className="h-4 w-4 text-st-available" /> : <Coffee className="h-4 w-4 text-st-away" />}
            {STATE_META[s].label}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2 text-[13px]">
        <StateChip state={p.state} />
        <span className="font-mono tabular text-muted-fg">{duration((p.now - p.since) / 1000)}</span>
      </div>
      <div className="hidden items-center gap-5 text-[12.5px] text-muted-fg md:flex">
        <span><b className="text-[14px] font-semibold text-fg tabular">{p.handled}</b> calls today</span>
        <span><b className="text-[14px] font-semibold text-fg tabular">{shortDuration(p.talk)}</b> talk time</span>
      </div>
      <div className="ml-auto flex items-center gap-3">
        <AskForHelp call={p.helpCall} />
        <LiveIndicator status={p.status} lag={p.lag} simulated={p.simulated} />
      </div>
    </div>
  );
}

function QueueColumn({ live, now }: { live: NonNullable<ReturnType<typeof useLive>["live"]>; now: number }) {
  const waiting = [...live.calls.values()].filter((c) => c.state === "queued").sort((a, b) => (a.queued_at ?? a.started_at) - (b.queued_at ?? b.started_at));
  const queues = [...live.queues.values()].sort((a, b) => a.name.localeCompare(b.name));
  const avail = [...live.agents.values()].filter((a) => a.state === "available").length;
  return (
    <Card className="hidden min-h-0 flex-col lg:flex">
      <CardHeader title="Queues" description={`${waiting.length} waiting · ${avail} agents free`} />
      <CardBody className="space-y-2 pb-2">
        {queues.map((q) => (
          <div key={q.name} className="flex items-center justify-between rounded-lg bg-subtle px-3 py-2 text-[13px]">
            <span className="font-medium">{q.name}</span>
            <span className={cn("rounded-md px-1.5 py-0.5 text-[12px] font-semibold tabular", q.waiting > 2 ? "bg-danger/10 text-danger" : q.waiting ? "bg-warning/10 text-warning" : "text-muted-fg")}>{q.waiting} waiting</span>
          </div>
        ))}
      </CardBody>
      <div className="px-5 pb-1 pt-2 text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">Waiting callers</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 scroll-thin focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0} role="region" aria-label="Waiting callers">
        {waiting.length === 0 && <p className="px-2 py-6 text-center text-[12.5px] text-muted-fg">Nobody is waiting.</p>}
        {waiting.map((c) => {
          const w = (now - (c.queued_at ?? c.started_at)) / 1000;
          return (
            <div key={c.call_uuid} className="flex items-center gap-2.5 rounded-lg px-2 py-2 animate-slide-up">
              <Avatar name={c.caller_name ?? "?"} size={28} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">{c.caller_name ?? phone(c.caller_id_number)}</div>
                <div className="truncate text-[11.5px] text-muted-fg">{c.queue} · {LANG_NAME[c.language] ?? c.language}</div>
              </div>
              <span className={cn("font-mono text-[12px] tabular", w > 30 ? "font-semibold text-danger" : "text-muted-fg")}>{duration(w)}</span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function ActiveColumn({ tid, call, state, now, simulated, phone: sp, control, onEvent, agents }: {
  tid: string;
  call?: LiveCall;
  state: string;
  now: number;
  /** Simulated calls are answered here; real calls are answered on the agent's phone. */
  simulated: boolean;
  /** Browser softphone, when this desktop is the user's own extension. */
  phone: Softphone | null;
  control: (action: string, extra?: Record<string, unknown>) => Promise<void>;
  onEvent: (fn: (e: Envelope) => void) => () => void;
  agents: Array<{ extension: string; name: string; state: string }>;
}) {
  const [segs, setSegs] = useState<Segment[]>([]);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [muted, setMuted] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [disposition, setDisposition] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const uuid = call?.call_uuid;

  useEffect(() => {
    if (!uuid) return;
    api<{ transcript: Segment[]; suggestions: Suggestion[] }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => { setSegs(d.transcript); setSugs(d.suggestions); }).catch(() => {});
    return onEvent((e) => {
      const seg = segmentFrom(e);
      if (seg?.callId === uuid) setSegs((s) => [...s, seg.seg]);
      const sug = suggestionFrom(e);
      if (sug?.callId === uuid) setSugs((s) => [sug.sug, ...s.filter((x) => x.id !== sug.sug.id)]);
    });
  }, [uuid, tid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [segs.length]);

  const wrapping = state === "wrap_up";
  const browserRinging = sp?.call?.direction === "incoming" && sp.call.state === "ringing";
  const draftSummary = useMemo(() => {
    if (!call) return "";
    const titles = sugs.filter((s) => s.kind === "next_action").map((s) => s.title.toLowerCase());
    return `${call.caller_name ?? "Caller"} called about ${(call.topic ?? call.queue ?? "an enquiry").toLowerCase()}.${titles.length ? ` Actions: ${titles.join("; ")}.` : ""}`;
  }, [call, sugs]);

  useEffect(() => {
    if (wrapping && !notes) setNotes(draftSummary);
  }, [wrapping]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard: A answer, H hold/resume, E end, T transfer, Ctrl/⌘+Enter finish wrap-up.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && wrapping) {
        e.preventDefault();
        finish();
        return;
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey || !call) return;
      const k = e.key.toLowerCase();
      if (k === "a" && call.state === "ringing" && simulated) control("answer", { call_uuid: call.call_uuid });
      else if (k === "a" && call.state === "ringing" && browserRinging) sp?.answer();
      else if (k === "h" && (call.state === "talking" || call.state === "held")) control(call.state === "held" ? "resume" : "hold", { call_uuid: call.call_uuid });
      else if (k === "e" && (call.state === "talking" || call.state === "held")) control("hangup", { call_uuid: call.call_uuid });
      else if (k === "t" && call.state === "talking") setTransferOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function finish() {
    await control("set_state", { state: "available", disposition: disposition ?? undefined, notes });
    toast.success("Wrap-up saved. You are available.");
  }

  // ----- Idle -----
  if (!call || (call.state === "ended" && !wrapping)) {
    return (
      <>
        <Card className="flex min-h-[420px] flex-col items-center justify-center p-10 text-center">
          <div className={cn("flex h-16 w-16 items-center justify-center rounded-2xl", state === "available" ? "bg-st-available/10 text-st-available" : "bg-muted text-muted-fg")}>
            {state === "available" ? <Headset className="h-7 w-7" /> : <Coffee className="h-7 w-7" />}
          </div>
          <h2 className="mt-5 text-[18px] font-semibold tracking-tight">{state === "available" ? "Ready for the next call" : state === "away" ? "You are away" : "You are offline"}</h2>
          <p className="mt-1.5 max-w-sm text-[13.5px] text-muted-fg">
            {state === "available" ? "Calls from your queues will ring here. Answer with the button or press A." : "Set yourself to Available to start receiving calls."}
          </p>
          {state !== "available" && <Button className="mt-5" onClick={() => control("set_state", { state: "available" })}><Check className="h-4 w-4" />Go available</Button>}
          <div className="mt-8 flex flex-wrap justify-center gap-4 text-[12px] text-muted-fg">
            <span className="inline-flex items-center gap-1.5"><Kbd>A</Kbd> answer</span>
            <span className="inline-flex items-center gap-1.5"><Kbd>H</Kbd> hold</span>
            <span className="inline-flex items-center gap-1.5"><Kbd>T</Kbd> transfer</span>
            <span className="inline-flex items-center gap-1.5"><Kbd>E</Kbd> end</span>
          </div>
        </Card>
        <Card className="hidden xl:block">
          <CardHeader title="AI assist" description="Suggestions appear here during a call." />
          <CardBody><EmptyState icon={<Sparkles />} title="No active call" description="Live transcript, customer context and next best actions show up as soon as you answer." className="py-10" /></CardBody>
        </Card>
      </>
    );
  }

  const talkSecs = call.answered_at ? (now - call.answered_at) / 1000 : 0;

  return (
    <>
      <Card className="flex min-h-0 flex-col overflow-hidden">
        {/* Caller header */}
        <div className="flex flex-wrap items-center gap-4 border-b border-border px-5 py-4">
          <div className={cn("rounded-full", call.state === "ringing" && "animate-ring")}>
            <Avatar name={call.caller_name ?? "?"} size={46} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-[17px] font-semibold tracking-tight">{call.caller_name ?? phone(call.caller_id_number)}</h2>
              <Badge tone="info"><Globe className="h-3 w-3" />{LANG_NAME[call.language] ?? call.language}</Badge>
              {call.queue && <Badge>{call.queue}</Badge>}
              {!simulated && (call.state === "talking" || call.state === "held") && <RecordingControls tid={tid} callId={call.call_uuid} />}
            </div>
            <div className="mt-0.5 font-mono text-[12.5px] text-muted-fg">{phone(call.caller_id_number)}</div>
          </div>
          <div className="text-right">
            <div className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">
              {call.state === "ringing" ? "Incoming" : call.state === "held" ? "On hold" : wrapping ? "Call ended" : "In call"}
            </div>
            <div className="font-mono text-[22px] font-semibold tabular">{call.state === "ringing" ? duration((now - (call.queued_at ?? call.started_at)) / 1000) : duration(call.ended_at && call.answered_at ? (call.ended_at - call.answered_at) / 1000 : talkSecs)}</div>
          </div>
        </div>

        {/* Ringing */}
        {call.state === "ringing" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-6 bg-gradient-to-b from-st-ringing/[0.06] to-transparent p-10 text-center">
            <div>
              <div className="inline-flex items-center gap-2 text-[13px] font-medium text-st-ringing"><PhoneIncoming className="h-4 w-4 animate-pulse" />Incoming call from the {call.queue} queue</div>
              {call.topic && <p className="mt-2 text-[13.5px] text-muted-fg">AI intent: <span className="font-medium text-fg">{call.topic}</span></p>}
            </div>
            {simulated ? (
              <>
                <div className="flex gap-3">
                  <Button size="lg" variant="success" className="min-w-40" data-testid="desktop-answer-simulated" onClick={() => control("answer", { call_uuid: call.call_uuid })}><Phone className="h-5 w-5" />Answer <Kbd className="ml-1 border-white/30 bg-white/15 text-white">A</Kbd></Button>
                </div>
                <p className="text-[12px] text-muted-fg">Unanswered calls go back to the queue after 25 seconds.</p>
              </>
            ) : browserRinging ? (
              <>
                <div className="flex gap-3">
                  <Button size="lg" variant="success" className="min-w-40" data-testid="desktop-answer" onClick={() => sp?.answer()}><Phone className="h-5 w-5" />Answer <Kbd className="ml-1 border-white/30 bg-white/15 text-white">A</Kbd></Button>
                </div>
                <p className="text-[12px] text-muted-fg">Answers in this browser. Your desk phone rings too; pick up either one.</p>
              </>
            ) : (
              <>
                <div className="inline-flex items-center gap-2.5 rounded-xl border border-st-ringing/40 bg-card px-5 py-3 text-[14px] font-medium"><Phone className="h-5 w-5 text-st-ringing" />Pick up your phone to answer</div>
                <p className="text-[12px] text-muted-fg">If you don't answer, the call goes to the next agent and you are set to Away.</p>
              </>
            )}
          </div>
        )}

        {/* Talking / held / wrap-up */}
        {call.state !== "ringing" && (
          <>
            {!wrapping && (
              <div className="flex flex-wrap items-center gap-2 border-b border-border bg-subtle px-5 py-2.5">
                <Button variant={muted ? "primary" : "secondary"} size="sm" onClick={() => setMuted(!muted)} aria-pressed={muted}>{muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}{muted ? "Unmute" : "Mute"}</Button>
                <Button variant={call.state === "held" ? "primary" : "secondary"} size="sm" onClick={() => control(call.state === "held" ? "resume" : "hold", { call_uuid: call.call_uuid })}>
                  {call.state === "held" ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}{call.state === "held" ? "Resume" : "Hold"}<Kbd className="ml-0.5">H</Kbd>
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setTransferOpen(true)} disabled={call.state !== "talking"}><ArrowRightLeft className="h-4 w-4" />Transfer<Kbd className="ml-0.5">T</Kbd></Button>
                <Button variant="danger" size="sm" className="ml-auto" onClick={() => control("hangup", { call_uuid: call.call_uuid })}><PhoneOff className="h-4 w-4" />End call<Kbd className="ml-0.5 border-white/30 bg-white/15 text-white">E</Kbd></Button>
              </div>
            )}
            <div className="flex items-center justify-between px-5 pb-1 pt-3">
              <span className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">Live transcript</span>
              <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-fg"><Bot className="h-3.5 w-3.5" />Speech to text · {LANG_NAME[call.language] ?? call.language}</span>
            </div>
            <div ref={scroller} className={cn("min-h-[180px] flex-1 space-y-2.5 overflow-y-auto px-5 pb-4 pt-1 scroll-thin", wrapping && "max-h-[220px]")}>
              {segs.length === 0 && <p className="py-10 text-center text-[13px] text-muted-fg">Listening…</p>}
              {segs.map((s, i) => (
                <div key={i} className={cn("flex animate-slide-up", s.speaker === "agent" ? "justify-end" : "justify-start")}>
                  <div className="max-w-[80%]">
                    <div className={cn("mb-0.5 text-[11px] text-muted-fg", s.speaker === "agent" && "text-right")}>{s.speaker === "agent" ? "You" : call.caller_name ?? "Caller"}</div>
                    <div dir="auto" className={cn("rounded-2xl px-3.5 py-2 text-[13.5px] leading-relaxed", s.speaker === "agent" ? "rounded-br-md bg-primary text-primary-fg" : "rounded-bl-md border border-border bg-subtle")}>{s.text}</div>
                  </div>
                </div>
              ))}
            </div>
            {wrapping && (
              <div className="border-t border-border bg-subtle/60 px-5 py-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13.5px] font-semibold">Wrap-up</span>
                  <span className="text-[12px] text-muted-fg">Finish to become available again</span>
                </div>
                <div className="mb-3 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Disposition">
                  {DISPOSITIONS.map((d) => (
                    <button key={d} role="radio" aria-checked={disposition === d} onClick={() => setDisposition(d)} className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", disposition === d ? "border-primary bg-primary text-primary-fg" : "border-border bg-card hover:bg-muted")}>{d}</button>
                  ))}
                </div>
                <div className="relative">
                  <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} aria-label="Call notes" />
                  <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary"><Sparkles className="h-3 w-3" />Draft from AI</span>
                </div>
                <div className="mt-3 flex justify-end gap-2">
                  <Button onClick={finish} disabled={!disposition}><Check className="h-4 w-4" />Finish wrap-up <Kbd className="ml-1 border-white/30 bg-white/15 text-white">⌘↵</Kbd></Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      <div className="hidden min-h-0 flex-col gap-4 overflow-y-auto scroll-thin xl:flex">
        <Card>
          <CardHeader title="Customer" action={<User className="h-4 w-4 text-muted-fg" />} />
          <CardBody className="space-y-3 text-[13px]">
            <Row icon={<Phone />} label="Number" value={<span className="font-mono">{phone(call.caller_id_number)}</span>} />
            <Row icon={<Globe />} label="Language" value={LANG_NAME[call.language] ?? call.language} />
            <Row icon={<Zap />} label="Intent" value={call.topic ?? "Unknown"} />
            <Row icon={<Clock />} label="Waited" value={call.answered_at && call.queued_at ? shortDuration((call.answered_at - call.queued_at) / 1000) : "–"} />
            <div className="flex items-center justify-between border-t border-border pt-3"><span className="text-muted-fg">Sentiment</span><SentimentBar score={call.sentiment} /></div>
            <p className="flex gap-2 rounded-lg bg-subtle p-2.5 text-[12px] text-muted-fg"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />CRM history appears here once a CRM connector is set up.</p>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="AI assist" description="Next best actions and knowledge for this call." action={<Sparkles className="h-4 w-4 text-primary" />} />
          <CardBody className="space-y-2.5">
            {sugs.length === 0 && <p className="py-4 text-center text-[12.5px] text-muted-fg">Listening for something to help with…</p>}
            {sugs.map((s, i) => (
              <div key={s.id} className={cn("rounded-xl border p-3 animate-slide-up", i === 0 ? "border-primary/30 bg-primary/[0.04]" : "border-border")}>
                <div className="flex items-center gap-2 text-[12.5px] font-semibold">
                  {s.kind === "next_action" ? <Lightbulb className="h-4 w-4 text-warning" /> : s.kind === "knowledge" ? <BookOpen className="h-4 w-4 text-info" /> : <Sparkles className="h-4 w-4 text-primary" />}
                  {s.title}
                </div>
                <p className="mt-1 text-[12.5px] leading-relaxed text-muted-fg">{s.text}</p>
                {wrapping && (
                  <button className="mt-2 text-[12px] font-medium text-primary hover:underline" onClick={() => setNotes((n) => `${n}${n ? "\n" : ""}${s.title}.`)}>Add to notes</button>
                )}
              </div>
            ))}
            <p className="pt-1 text-[11px] text-muted-fg">Suggestions are generated by AI. Check before acting.</p>
          </CardBody>
        </Card>
      </div>

      <TransferDialog
        open={transferOpen}
        onClose={() => setTransferOpen(false)}
        agents={agents}
        onTransfer={async (target) => {
          await control("transfer", { call_uuid: call.call_uuid, target });
          setTransferOpen(false);
          toast.success(`Transferred to ${target}`);
        }}
      />
    </>
  );
}

function Row({ icon, label, value }: { icon: React.ReactNode; label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className="text-muted-fg [&>svg]:h-4 [&>svg]:w-4">{icon}</span>
      <span className="text-muted-fg">{label}</span>
      <span className="ml-auto text-right font-medium">{value}</span>
    </div>
  );
}

function TransferDialog({ open, onClose, agents, onTransfer }: { open: boolean; onClose: () => void; agents: Array<{ extension: string; name: string; state: string }>; onTransfer: (target: string) => void }) {
  const [q, setQ] = useState("");
  const list = agents
    .filter((a) => !q || a.name.toLowerCase().includes(q.toLowerCase()) || a.extension.includes(q))
    .sort((a, b) => (a.state === "available" ? -1 : 0) - (b.state === "available" ? -1 : 0));
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()} title="Transfer call" description="Blind transfer to a colleague. If they are busy, the call goes back to the queue.">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or extension" autoFocus className="mb-3 h-9 w-full rounded-lg border border-input bg-card px-3 text-[13.5px] focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15" />
      <div className="max-h-72 space-y-1 overflow-y-auto scroll-thin">
        {list.map((a) => (
          <button key={a.extension} onClick={() => onTransfer(a.extension)} className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-muted">
            <Avatar name={a.name} size={30} />
            <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-medium">{a.name}</div><div className="text-[12px] text-muted-fg">Ext {a.extension}</div></div>
            <StateChip state={a.state as keyof typeof STATE_META} />
            <PhoneForwarded className="h-4 w-4 text-muted-fg" />
          </button>
        ))}
        {list.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No one matches.</p>}
      </div>
    </Dialog>
  );
}
