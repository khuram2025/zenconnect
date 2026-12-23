import {Guide,CallerExcerpt,ContactHistory} from "@/components/AgentAssist";
import { displayQueue, publicPilot } from "@/lib/pilot";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowRightLeft, Bot, Check, ChevronDown, Coffee, Globe, Headset, Lightbulb, Mic, MicOff, Pause, Phone, PhoneIncoming, PhoneOff, Play, Sparkles, User, Clock, BookOpen, Zap, PhoneForwarded, RefreshCw, TriangleAlert } from "lucide-react";
import { useMe, useTenantId, rolesIn } from "@/lib/session";
import { useLive, useNow, type LiveCall, type Segment, type Suggestion } from "@/lib/live";
import { useAiFeature } from "@/lib/ai-features";
import { detectedFrom, segmentFrom, suggestionFrom, translationFrom, withTranslation, type AiBrief, type DetectedChip } from "@server/live/projection";
import { SegmentTranslation, TranslationToggle, useShowTranslation } from "@/components/LiveTranslation";
import { CopilotReply, DetectedChips, isLanguageReply, useDetected } from "@/components/CopilotReply";
import { AiBriefCard } from "@/components/AiBriefCard";
import { Customer360Card } from "@/components/Customer360Card";
import { WrapUpPanel, type WrapUpHandle } from "@/components/WrapUpPanel";
import { ActionChip, CopilotActionsPanel, useCopilotActions, type ActionRun } from "@/components/CopilotActions";
import { api, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RecordingControls } from "@/components/RecordingControls";
import { PaymentButton, PaymentNotice, usePayment } from "@/components/PaymentPause";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { Avatar, EmptyState, Kbd, Skeleton } from "@/components/ui/misc";
import { LiveIndicator, SentimentBar, StateChip, STATE_META } from "@/components/live";
import { AWAY_CHOICES } from "@/lib/presence-status";
import type { AwayReason } from "@server/lib/away";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { MonitorNotice } from "@/components/MonitorNotice";
import { cn } from "@/lib/cn";
import { duration, phone, shortDuration } from "@/lib/format";
import type { Envelope } from "@server/events/types";
import type { Softphone } from "@/lib/softphone";
import { HomePhone } from "@/pages/WorkspaceHome";
import { usePhone } from "@/lib/phone";
import { PreviewDialer } from "@/components/PreviewDialer";
import { AskForHelp, type HelpCall } from "@/components/collab/AskForHelp";

const LANG_NAME: Record<string, string> = { en: "English", ar: "Arabic" };

/** How long the browser phone may take to show a call that the queue rings here before the page says it is missing. */
const BROWSER_RING_MS = 4000;

/** "customer_service" as people read it: "Customer service". */
const topicText = (t: string) => {
  const s = displayQueue(t);
  return s.slice(0, 1).toUpperCase() + s.slice(1);
};

/** Callers still waiting in a queue: the one that rings here is not counted (the ACD counts it until somebody answers). */
const waitingIn = (q: { id?: string | null; name: string; waiting: number }, ringing: LiveCall | undefined) =>
  Math.max(0, q.waiting - (ringing && (ringing.queue_id ? ringing.queue_id === q.id : ringing.queue === q.name) ? 1 : 0));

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

  const currentPhone = usePhone().phone;
  const control = useCallback(
    async (action: string, extra: Record<string, unknown> = {}, onError: (e: unknown) => void = (e) => toast.error(errorText(e))) => {
      try {
        if(publicPilot){
          if(action==="hangup"&&currentPhone?.call){currentPhone.hangup();return true}
          if(action!=="set_state")throw new Error("This control is unavailable in the queue test.");
          if(extra.state==="available" && currentPhone?.status!=="ready")throw new Error("Connect the browser phone first.");
          await api("/tenants/"+tid+"/agent/state",{method:"PUT",body:{state:extra.state,...(extra.reason?{reason:extra.reason}:{})}});
          return true;
        }
        const result=await post<{accepted:boolean}>(`/tenants/${tid}/agent/control`, { action, ...(me?.user.extension ? {} : { extension: ext }), ...extra });
        if(!result?.accepted) throw new Error("The contact center did not accept this action.");
        return true;
      } catch (e) {
        onError(e);
        return false;
      }
    },
    [tid, ext, me?.user.extension, currentPhone],
  );
  // The browser phone logs in as the user's own extension only (not when an admin practises as another).
  // It is the same phone as the top bar (one registration per browser tab).
  const shared = usePhone().phone;
  const ownExt = !!me?.user.extension && ext === me.user.extension && !!shared;
  const sp = ownExt ? shared : null;

  if (!live && status==="reconnecting") return <div role="status"><EmptyState title="Live connection interrupted" description="Reconnecting to the contact center. Check your network if this message persists." /></div>;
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
  const busy = !!call && (call.state !== "ended" || state === "wrap_up");
  const showPhone = !busy && sp && !sp.call && !simulated;
  const ringing = call?.state === "ringing" ? call : undefined;

  return (
    <div className="zc-agent flex h-full flex-col" data-busy={busy}>
      <StatusBar
        name={agent?.name ?? me?.user.display_name ?? ""}
        ext={ext}
        practice={!me?.user.extension}
        state={state}
        reason={agent?.reason ?? null}
        since={agent?.since ?? now}
        now={now}
        handled={agent?.handled ?? 0}
        talk={agent?.talk_seconds ?? 0}
        status={status}
        lag={lag}
        simulated={simulated}
        onState={(s, reason) => control("set_state", { state: s, ...(reason ? { reason } : {}) })}
        helpCall={call ? { call_id: call.call_uuid, number: call.caller_id_number, name: call.caller_name, direction: call.direction, queue: call.queue, started_at: call.started_at } : null}
      />
      <MonitorNotice monitors={[...live.monitors.values()].filter((m) => m.agent_extension === ext && m.agent_notified)} />
      {live.queues.size > 0 && <div className="studio-queues" aria-label="Live queues">
        <strong>Queues</strong>
        {[...live.queues.values()].map((q) => {
          const n = waitingIn(q, ringing);
          return <span key={q.name} data-busy={n > 0}>{displayQueue(q.name)} <b>{n} waiting</b></span>;
        })}
      </div>}
      <div className={cn("studio-agent-body grid min-h-0 flex-1 gap-4 p-4 lg:grid-cols-[minmax(280px,32%)_minmax(0,1fr)]",busy&&"xl:grid-cols-[272px_minmax(0,1fr)_330px]")}>
        <div className="studio-queue-list flex min-h-0 flex-col gap-4">

          <PreviewDialer tid={tid} ext={ext} />
          {showPhone ? <HomePhone tid={tid} extension={ext} /> : <QueueColumn live={live} now={now} ringing={ringing} />}
        </div>
        <div className={showPhone ? "studio-standby" : "contents"}>
        <ActiveColumn key={call?.call_uuid ?? "idle"} tid={tid} call={call} state={state} now={now} simulated={simulated} phone={sp} control={control} onEvent={onEvent} agents={[...live.agents.values()].filter((a) => a.extension !== ext)} />
        {showPhone && <QueueColumn live={live} now={now} />}
        </div>
      </div>
    </div>
  );
}

function StatusBar(p: {
  name: string; ext: string; practice: boolean; state: keyof typeof STATE_META; reason: string | null; since: number; now: number; handled: number; talk: number;
  status: string; lag: number | null; simulated: boolean; onState: (s: string, reason?: AwayReason) => void; helpCall: HelpCall | null;
}) {
  const canChange = p.state !== "busy" && p.state !== "ringing";
  const choice = (on: boolean) => cn(
    "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
    on ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg",
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border bg-card px-3 py-3">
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
      <div className="flex flex-wrap items-center gap-1 rounded-xl bg-muted p-1" role="group" aria-label="Queue status">
        <span className="px-2 text-xs font-medium text-muted-fg">Queue status</span>
        <button type="button" aria-pressed={p.state === "available"} disabled={!canChange} onClick={() => p.onState("available")} className={choice(p.state === "available")}>
          <Check className="h-4 w-4 text-st-available" />{p.state === "away" ? "Go available" : STATE_META.available.label}
        </button>
        {/* Away always says why: the reason shows to supervisors and in reports. Pick again to change it. */}
        <Menu>
          <MenuTrigger asChild>
            <button type="button" aria-pressed={p.state === "away"} disabled={!canChange} className={choice(p.state === "away")} data-testid="go-away">
              <Coffee className="h-4 w-4 text-st-away" />{STATE_META.away.label}<ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </button>
          </MenuTrigger>
          <MenuContent align="start" className="min-w-[230px]">
            <MenuLabel>Why are you away?</MenuLabel>
            {AWAY_CHOICES.map((r) => (
              <MenuItem key={r.id} onSelect={() => p.onState("away", r.id)}>
                <span className="flex-1">{r.en}</span><span lang="ar" dir="rtl" className="text-[12.5px] text-muted-fg">{r.ar}</span>
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </div>
      <div className="flex items-center gap-2 text-[13px]">
        <span className="text-xs text-muted-fg">Queue</span><StateChip state={p.state} reason={p.reason ?? (p.state === "away" ? "other" : null)} />
        <span className="font-mono tabular text-muted-fg">{duration((p.now - p.since) / 1000)}</span>
      </div>
      <div className="hidden items-center gap-5 text-[12.5px] text-muted-fg md:flex">
        <span><b className="text-[14px] font-semibold text-fg tabular">{p.handled}</b> queue calls today</span>
        <span><b className="text-[14px] font-semibold text-fg tabular">{shortDuration(p.talk)}</b> talk time</span>
      </div>
      <div className="ml-auto flex items-center gap-3">
        <AskForHelp call={p.helpCall} />
        <LiveIndicator status={p.status} lag={p.lag} simulated={p.simulated} />
      </div>
    </div>
  );
}

/** How long callers wait in the agent's queues. Who they are stays private until a call rings here. */
function QueueColumn({ live, now, ringing }: { live: NonNullable<ReturnType<typeof useLive>["live"]>; now: number; ringing?: LiveCall }) {
  const queues = [...live.queues.values()].map((q) => ({ ...q, waiting: waitingIn(q, ringing) })).filter((q) => q.waiting > 0).sort((a, b) => (a.longest_wait_since ?? now) - (b.longest_wait_since ?? now));
  const waiting = queues.reduce((n, q) => n + q.waiting, 0);

  const avail = [...live.agents.values()].filter((a) => a.state === "available").length;
  return (
    <Card className="flex min-h-0 flex-col">
      <CardHeader title="Queues" description={`${waiting} waiting · ${avail} agent${avail===1?"":"s"} free`} />
      <div className="px-5 pb-1 pt-2 text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">Waiting callers</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 scroll-thin focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0} role="region" aria-label="Waiting callers">
        {waiting === 0 && <p className="px-2 py-6 text-center text-[12.5px] text-muted-fg">Nobody is waiting.</p>}
        {queues.map((q) => {
          const w = Math.max(0, now - (q.longest_wait_since ?? now)) / 1000;
          return (
            <div key={q.id ?? q.name} className="flex items-center gap-2.5 rounded-lg px-2 py-2 animate-slide-up">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">{q.name.replace(/_/g, " ")}</div>
                <div className="truncate text-[11.5px] text-muted-fg">{q.waiting} waiting</div>
              </div>
              <span title="Longest wait" className={cn("font-mono text-[12px] tabular", w > 30 ? "font-semibold text-danger" : "text-muted-fg")}>{duration(w)}</span>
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
  control: (action: string, extra?: Record<string, unknown>, onError?: (e: unknown) => void) => Promise<boolean>;
  onEvent: (fn: (e: Envelope) => void) => () => void;
  agents: Array<{ extension: string; name: string; state: string }>;
}) {
  const [segs, setSegs] = useState<Segment[]>([]);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  // The AI agent's handover brief (P2-06), read with the call detail; refetched when one arrives.
  const [brief, setBrief] = useState<AiBrief | null>(null);
  const assist = useAiFeature(tid, "copilot");
  const [muted, setMuted] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [disposition] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const uuid = call?.call_uuid;
  const [chips, setChips, translation] = useDetected(tid, uuid, !publicPilot && !simulated);
  const [showTranslation, setShowTranslation] = useShowTranslation();

  const handoffAt = call?.ai_handoff_at ?? null;
  useEffect(() => {
    setBrief(null);
  }, [uuid]);
  useEffect(() => {
    if (!uuid || publicPilot || !handoffAt) return;
    api<{ brief: AiBrief | null }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => setBrief(d.brief ?? null)).catch(() => {});
  }, [uuid, tid, handoffAt, call?.agent_extension]);

  useEffect(() => {
    if (!uuid) return;
    if(publicPilot)return;
    api<{ transcript: Segment[]; suggestions: Suggestion[]; detected?: DetectedChip[] }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => {
      setSegs(d.transcript); setSugs(d.suggestions);
      if (d.detected?.length) setChips(d.detected);
    }).catch(() => {});
    return onEvent((e) => {
      const seg = segmentFrom(e);
      if (seg?.callId === uuid) setSegs((s) => [...s, seg.seg]);
      const sug = suggestionFrom(e);
      if (sug?.callId === uuid) setSugs((s) => [sug.sug, ...s.filter((x) => x.id !== sug.sug.id)]);
      const det = detectedFrom(e);
      if (det?.callId === uuid) setChips(det.chips);
      const tr = translationFrom(e);
      if (tr?.callId === uuid) setSegs((s) => withTranslation(s, tr));
    });
  }, [uuid, tid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [segs.length]);

  const wrapping = state === "wrap_up";
  const payment = usePayment(call, control);
  const canPay = !publicPilot && !simulated && (call?.state === "talking" || call?.state === "held");
  const browserRinging = sp?.call?.direction === "incoming" && sp.call.state === "ringing";
  // The queue rings this extension but the browser phone shows no call: say so instead of "pick up your phone".
  const ringsElsewhere = call?.state === "ringing" && !simulated && !!sp?.enabled && !sp.call;
  const [browserMissed, setBrowserMissed] = useState(false);
  useEffect(() => {
    setBrowserMissed(false);
    if (!ringsElsewhere) return;
    const t = setTimeout(() => setBrowserMissed(true), BROWSER_RING_MS);
    return () => clearTimeout(t);
  }, [ringsElsewhere]);
  const draftSummary = useMemo(() => {
    if (!call) return "";
    const titles = sugs.filter((s) => s.kind === "next_action").map((s) => s.title.toLowerCase());
    const ai = brief?.summary ? ` Before the handover the AI noted: ${brief.summary}` : "";
    return `${call.caller_name ?? "Caller"} called about ${(call.topic ?? call.queue ?? "an enquiry").toLowerCase().replace(/_/g, " ")}.${ai}${titles.length ? ` Actions: ${titles.join("; ")}.` : ""}`;
  }, [call, sugs, brief]);

  useEffect(() => {
    if (wrapping && !notes) setNotes(draftSummary);
  }, [wrapping]); // eslint-disable-line react-hooks/exhaustive-deps

  // Copilot actions (P2-11): proposals and Run in the AI assist card, results as chips in the transcript.
  const acts = useCopilotActions(tid, uuid, onEvent, !publicPilot && !simulated);
  const timeline = useMemo(() => {
    const runs: Array<{ at: number; run: ActionRun }> = (acts.view?.runs ?? []).map((r) => ({ at: Date.parse(r.created_at), run: r }));
    return [...segs.map((seg, i) => ({ at: seg.at, seg, i })), ...runs].sort((a, b) => a.at - b.at);
  }, [segs, acts.view]);
  // P2-09: the newest reply in the customer's language gets its own block; older ones and their rewordings drop out.
  const reply = sugs.find(isLanguageReply);
  const tips = sugs.filter((x) => x.kind !== "action" && !isLanguageReply(x));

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
      else if (!publicPilot && k === "h" && (call.state === "talking" || call.state === "held")) control(call.state === "held" ? "resume" : "hold", { call_uuid: call.call_uuid });
      else if (k === "e" && (call.state === "talking" || call.state === "held")) control("hangup", { call_uuid: call.call_uuid });
      else if (!publicPilot && k === "t" && call.state === "talking") setTransferOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const wrapUp = useRef<WrapUpHandle>(null);
  async function done(outcome: string | undefined, text: string) {
    const ok = await control("set_state", { state: "available", disposition: outcome, notes: text });
    if (ok) toast.success("Wrap-up submitted. Check your status before taking another call.");
    return ok;
  }
  async function finish() {
    if (!publicPilot && wrapUp.current) return wrapUp.current.finish();
    await done(disposition ?? undefined, notes);
  }

  // ----- Idle -----
  if (!call || (call.state === "ended" && !wrapping)) {
    return (
      <>
        <Card className="zc-ready flex min-h-[420px] flex-col items-center justify-center p-6 text-center">
          <div className={cn("flex h-16 w-16 items-center justify-center rounded-2xl", state === "available" ? "bg-st-available/10 text-st-available" : "bg-muted text-muted-fg")}>
            {state === "available" ? <Headset className="h-7 w-7" /> : <Coffee className="h-7 w-7" />}
          </div>
          <h2 className="mt-5 text-[18px] font-semibold tracking-tight">{sp?.call ? "Direct call in progress" : state === "available" ? "Ready for queue calls" : "Queue calls paused"}</h2>
          <p className="mt-1.5 max-w-sm text-[13.5px] text-muted-fg">
            {sp?.call ? "Your queue workspace will appear here for contact center calls." : state === "available" ? "Incoming queue calls and caller details will appear here." : "Choose Available to receive calls from your queues. Direct calls to your extension are separate."}
          </p>
          {!sp?.call && state !== "available" && <Button className="mt-5" onClick={() => control("set_state", { state: "available" })}><Check className="h-4 w-4" />Go available</Button>}
          {publicPilot && <Guide/>}
        </Card>
      </>
    );
  }

  const talkSecs = call.answered_at ? (now - call.answered_at) / 1000 : 0;

  return (
    <>
      <Card className="studio-session flex min-h-0 flex-col overflow-hidden">
        {/* Caller header: a dark surface in both themes (studio.css), so it takes the dark theme's colours */}
        <div className="dark flex flex-wrap items-center gap-4 border-b border-border px-5 py-4">
          <div className={cn("rounded-full", call.state === "ringing" && "animate-ring")}>
            <Avatar name={call.caller_name ?? "?"} size={46} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-[17px] font-semibold tracking-tight">{call.caller_name ?? phone(call.caller_id_number)}</h2>
              <Badge tone="info" className="dark:text-blue-300"><Globe className="h-3 w-3" />{LANG_NAME[call.language] ?? call.language}</Badge>
              {call.queue && <Badge>{displayQueue(call.queue)}</Badge>}
              {!simulated && (call.state === "talking" || call.state === "held") && <RecordingControls tid={tid} callId={call.call_uuid} />}
              {canPay && <PaymentButton payment={payment} />}
            </div>
            <div className="mt-0.5 font-mono text-[12.5px] text-muted-fg">{phone(call.caller_id_number)}</div>
          </div>
          <div className="text-right">
            <div className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">
              {call.state === "ringing" ? (call.queued_at ? "Caller waiting" : "Incoming") : call.state === "held" ? "On hold" : wrapping ? "Call ended" : "In call"}
            </div>
            <div className="font-mono text-[22px] font-semibold tabular">{call.state === "ringing" ? duration((now - (call.queued_at ?? call.started_at)) / 1000) : duration(call.ended_at && call.answered_at ? (call.ended_at - call.answered_at) / 1000 : talkSecs)}</div>
          </div>
        </div>

        {canPay && <PaymentNotice payment={payment} />}

        {/* Ringing */}
        {call.state === "ringing" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-6 bg-gradient-to-b from-st-ringing/[0.06] to-transparent p-10 text-center">
            <div>
              <div className="inline-flex items-center gap-2 text-[13px] font-medium text-st-ringing"><PhoneIncoming className="h-4 w-4 animate-pulse" />{call.queue ? `Incoming call from the ${displayQueue(call.queue)} queue` : "Incoming call"}</div>
              {call.topic && !brief && <p className="mt-2 text-[13.5px] text-muted-fg">{call.ai_handoff_at ? "AI intent" : "Reason for calling"}: <span className="font-medium text-fg">{topicText(call.topic)}</span></p>}
            </div>
            {brief && <AiBriefCard brief={brief} now={now} />}
            {/* P1-08: who is calling, loaded while it rings */}
            <div className="w-full max-w-md rounded-xl border border-border bg-card p-4 text-left" data-testid="c360-ringing">
              <Customer360Card tid={tid} number={call.caller_id_number} compact />
            </div>
            {simulated ? (
              <>
                <div className="flex gap-3">
                  <Button size="lg" variant="success" className="min-w-40" data-testid="desktop-answer-simulated" onClick={() => control("answer", { call_uuid: call.call_uuid })}><Phone className="h-5 w-5" />Answer <Kbd className="ml-1 border-white/30 bg-white/15 text-white">A</Kbd></Button>
                </div>
                <p className="text-[12px] text-muted-fg">Unanswered calls go back to the queue after 25 seconds.</p>
              </>
            ) : browserRinging ? (
              <p className="text-sm text-muted-fg">Answer in the call panel or press <Kbd>A</Kbd>.</p>
            ) : (
              <>
                {browserMissed && (
                  <div role="alert" data-testid="browser-phone-missed" className="flex w-full max-w-md items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4 text-left text-[13px]">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">This call is not ringing in this browser</p>
                      <p className="mt-0.5 text-muted-fg">Answer it on another phone signed in to your extension. Reconnect the browser phone to get the next ring here.</p>
                      <Button size="sm" variant="secondary" className="mt-2.5" onClick={() => sp?.retry()}><RefreshCw className="h-4 w-4" />Reconnect browser phone</Button>
                    </div>
                  </div>
                )}
                <div className="inline-flex items-center gap-2.5 rounded-xl border border-st-ringing/40 bg-card px-5 py-3 text-[14px] font-medium"><Phone className="h-5 w-5 text-st-ringing" />Pick up your phone to answer</div>
                <p className="text-[12px] text-muted-fg">If you don't answer, the call goes back to the queue. Some queues then set you to Away.</p>
              </>
            )}
          </div>
        )}

        {/* Talking / held / wrap-up */}
        {call.state !== "ringing" && (
          <>
            {!wrapping && (!sp?.call || simulated) && (
              <div className="flex flex-wrap items-center gap-2 border-b border-border bg-subtle px-5 py-2.5">
                {/* A desk phone is muted on the phone itself, and the browser phone has its own button in the call panel. */}
                {simulated && <Button variant={muted ? "primary" : "secondary"} size="sm" onClick={() => setMuted(!muted)} aria-pressed={muted}>{muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}{muted ? "Unmute" : "Mute"}</Button>}
                {!publicPilot && <><Button variant={call.state === "held" ? "primary" : "secondary"} size="sm" onClick={() => control(call.state === "held" ? "resume" : "hold", { call_uuid: call.call_uuid })}>
                  {call.state === "held" ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}{call.state === "held" ? "Resume" : "Hold"}<Kbd className="ml-0.5">H</Kbd>
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setTransferOpen(true)} disabled={call.state !== "talking"}><ArrowRightLeft className="h-4 w-4" />Transfer<Kbd className="ml-0.5">T</Kbd></Button></>}
                <Button variant="danger" size="sm" className="ml-auto" onClick={() => control("hangup", { call_uuid: call.call_uuid })}><PhoneOff className="h-4 w-4" />End call<Kbd className="ml-0.5 border-white/30 bg-white/15 text-white">E</Kbd></Button>
              </div>
            )}
            {brief && !wrapping && <div className="px-5 pt-3"><AiBriefCard brief={brief} now={now} compact /></div>}
            {!wrapping && <div className="border-b border-border px-5 py-3 xl:hidden" data-testid="c360-narrow"><Customer360Card tid={tid} number={call.caller_id_number} compact /></div>}
            {!publicPilot && !wrapping && uuid && (reply || chips.length > 0) && (
              <div className="space-y-2 border-b border-border px-5 py-2.5 xl:hidden" data-testid="reply-narrow">
                <CopilotReply tid={tid} callId={uuid} reply={reply} live={call.state !== "ended"} onNew={(g) => setSugs((s) => [g, ...s.filter((x) => x.id !== g.id)])} />
                <DetectedChips chips={chips} />
              </div>
            )}
            {!wrapping && acts.view?.available && <div className="border-b border-border px-5 py-2.5 xl:hidden"><CopilotActionsPanel view={acts.view} run={acts.run} compact /></div>}
            <div className="flex items-center justify-between px-5 pb-1 pt-3">
              <h3 className="text-base font-semibold">{publicPilot?"Local speech assistance":"Live transcript"}</h3>
              <span className="inline-flex items-center gap-3">
                {!publicPilot && <TranslationToggle state={translation || (segs.some((x) => x.translation) ? "on" : "")} show={showTranslation} onChange={setShowTranslation} />}
                <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-fg"><Bot className="h-3.5 w-3.5" />Speech to text · {LANG_NAME[call.language] ?? call.language}</span>
              </span>
            </div>
            <div ref={scroller} className={cn("min-h-[180px] flex-1 space-y-2.5 overflow-y-auto px-5 pb-4 pt-1 scroll-thin", wrapping && "max-h-[220px]")}>
              {publicPilot&&!wrapping&&call.state==="talking"&&<CallerExcerpt key={call.call_uuid} tid={tid} id={call.call_uuid}/>}
              {publicPilot&&<div className="space-y-3 xl:hidden"><Guide queue={call.queue??""}/><ContactHistory tid={tid} number={call.caller_id_number??""}/></div>}
              {timeline.length === 0 && <p className="py-3 text-center text-[13px] text-muted-fg">{publicPilot?"Full drafts are processed locally after eligible recorded calls.":"Listening…"}</p>}
              {timeline.map((t) => "run" in t ? <ActionChip key={t.run.id} run={t.run} /> : ((s, i) => (
                <div key={i} className={cn("flex animate-slide-up", s.speaker === "agent" ? "justify-end" : "justify-start")}>
                  <div className="max-w-[80%]">
                    <div className={cn("mb-0.5 text-[11px] text-muted-fg", s.speaker === "agent" && "text-right")}>{s.speaker === "agent" ? "You" : call.caller_name ?? "Caller"}</div>
                    <div dir="auto" className={cn("rounded-2xl px-3.5 py-2 text-[13.5px] leading-relaxed", s.speaker === "agent" ? "rounded-br-md bg-primary text-primary-fg" : "rounded-bl-md border border-border bg-subtle")}>{s.text}<SegmentTranslation seg={s} show={!publicPilot && showTranslation} /></div>
                  </div>
                </div>
              ))(t.seg, t.i))}
            </div>
            {wrapping && (
              <div className="border-t border-border bg-subtle/60 px-5 py-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13.5px] font-semibold">Wrap-up</span>
                  <span className="text-[12px] text-muted-fg">Finish to become available again</span>
                </div>
                {publicPilot ? (
                  <div className="mt-3 flex justify-end gap-2">
                    <Button onClick={finish}><Check className="h-4 w-4" />Finish wrap-up <Kbd className="ml-1 border-white/30 bg-white/15 text-white">⌘↵</Kbd></Button>
                  </div>
                ) : (
                  <WrapUpPanel key={call.call_uuid} tid={tid} callId={call.call_uuid} fallbackDraft={draftSummary} onDone={done} handle={wrapUp} />
                )}
              </div>
            )}
          </>
        )}
      </Card>

      {/* Below 1280 px this column sits under the call (studio.css). During the call the strips above already show the
          customer, the reply and the actions there, so the column leaves those out. */}
      <div className="studio-context hidden min-h-0 flex-col gap-4 overflow-y-auto scroll-thin xl:flex">
        <Card className="studio-customer">
          <CardHeader title="Customer" action={<User className="h-4 w-4 text-muted-fg" />} />
          <CardBody className="space-y-3 text-[13px]">
            <div className={cn(!wrapping && WIDE_ONLY)}><Customer360Card tid={tid} number={call.caller_id_number} /></div>
            <Row icon={<Phone />} label="Number" value={<span className="font-mono">{phone(call.caller_id_number)}</span>} />
            <Row icon={<Globe />} label="Language" value={LANG_NAME[call.language] ?? call.language} />
            <Row icon={<Zap />} label={call.ai_handoff_at ? "AI intent" : "Reason"} value={call.topic ? topicText(call.topic) : "Unknown"} />
            <Row icon={<Clock />} label={brief ? "Waited after the AI" : "Waited"} value={call.queued_at ? shortDuration(Math.max(0, (call.answered_at ?? call.ended_at ?? now) - call.queued_at) / 1000) : "–"} />
            <div className="flex items-center justify-between border-t border-border pt-3"><span className="text-muted-fg">Sentiment</span><SentimentBar score={call.sentiment} /></div>
            <div className={cn(publicPilot && WIDE_ONLY)}><ContactHistory tid={tid} number={call.caller_id_number??""}/></div>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="AI assist" description="Next best actions and knowledge for this call." action={<Sparkles className="h-4 w-4 text-primary" />} />
          <CardBody className="space-y-2.5">
            {publicPilot && <div className={WIDE_ONLY}><Guide queue={call.queue ?? ""} /></div>}
            <div className={cn("space-y-2.5 empty:hidden", !wrapping && WIDE_ONLY)}>
            {!publicPilot && uuid && <CopilotReply tid={tid} callId={uuid} reply={reply} live={call.state !== "ended" && !wrapping}
              onNew={(g) => setSugs((s) => [g, ...s.filter((x) => x.id !== g.id)])} />}
            {!publicPilot && <DetectedChips chips={chips} />}
            </div>
            {!publicPilot && !reply && tips.length === 0 && !acts.view?.proposals.length && (
              <p className="py-4 text-center text-[12.5px] text-muted-fg">
                {assist.state === "off" ? "AI assist is turned off. The call works as usual."
                  : assist.state === "unavailable" ? "AI assist is not available right now. The call works as usual."
                  : call.state === "ringing" ? "Suggestions start when you answer."
                  : "Listening for something to help with…"}
              </p>
            )}
            {tips.map((s, i) => (
              <div key={s.id} className={cn("rounded-xl border p-3 animate-slide-up", i === 0 ? "border-primary/30 bg-primary/[0.04]" : "border-border")}>
                <div className="flex items-center gap-2 text-[12.5px] font-semibold">
                  {s.kind === "next_action" ? <Lightbulb className="h-4 w-4 text-warning" /> : s.kind === "knowledge" ? <BookOpen className="h-4 w-4 text-info" /> : <Sparkles className="h-4 w-4 text-primary" />}
                  {s.title}
                </div>
                <p className="mt-1 text-[12.5px] leading-relaxed text-muted-fg">{s.text}</p>
                {wrapping && (
                  <button className="mt-2 text-[12px] font-medium text-primary hover:underline" onClick={() => wrapUp.current ? wrapUp.current.append(`${s.title}.`) : setNotes((n) => `${n}${n ? "\n" : ""}${s.title}.`)}>Add to notes</button>
                )}
              </div>
            ))}
            {!publicPilot && <div className={cn("empty:hidden", !wrapping && WIDE_ONLY)}><CopilotActionsPanel view={acts.view} run={acts.run} /></div>}
            {!publicPilot&&<p className="pt-1 text-[11px] text-muted-fg">Suggestions are generated by AI. Check before acting.</p>}
          </CardBody>
        </Card>
      </div>

      <TransferDialog
        open={transferOpen}
        onClose={() => setTransferOpen(false)}
        agents={agents}
        onTransfer={async (target) => {
          if (!await control("transfer", { call_uuid: call.call_uuid, target })) return;
          setTransferOpen(false);
          toast.success(`Call transferred to ${target}`);
        }}
      />
    </>
  );
}

/** Shown from 1280 px up, where the strips inside the call are hidden. */
const WIDE_ONLY = "hidden xl:[&:not(:empty)]:block";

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
