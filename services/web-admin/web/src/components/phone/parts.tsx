import { publicPilot, pilotPrefix, pilotDid } from "@/lib/pilot";
import { saudiDial, dialDigits } from "@/lib/saudi-dial";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  ArrowRightLeft, Delete, Grid3x3, Merge, Mic, MicOff, ParkingSquare, Pause, Phone, PhoneCall, PhoneIncoming, PhoneMissed, PhoneOff, PhoneOutgoing, UserPlus,
  Play, RotateCw, Signal, SignalHigh, SignalLow, SignalMedium, Users, Video, VideoOff,
} from "lucide-react";
import { AddCallPanel, CallSteps, CallStrip, TransferPanel, conferenceTitle, parkCall, useAction } from "./Calls";
import { VideoStage, toggleCamera, useMoveToMeeting } from "./VideoCall";
import { useTenantIdOptional } from "@/lib/session";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/misc";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { duration, phone, relative } from "@/lib/format";
import { api, errorText, post } from "@/lib/api";
import { STATUS_LABEL, useMyCalls } from "@/lib/call-history";
import { DIALABLE_TARGET } from "@/lib/phone-calls";
import type { CallQuality, Softphone } from "@/lib/softphone";

const KEYS: Array<[string, string]> = [
  ["1", ""], ["2", "ABC"], ["3", "DEF"],
  ["4", "GHI"], ["5", "JKL"], ["6", "MNO"],
  ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"],
  ["*", ""], ["0", "+"], ["#", ""],
];
export const VALID_TARGET = DIALABLE_TARGET;

function useMicMissing() {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!publicPilot || !navigator.mediaDevices?.enumerateDevices) return;
    let active = true;
    const update = () => {
      if (document.hidden) return;
      void navigator.mediaDevices.enumerateDevices().then(devices => {
        if (active) setMissing(!devices.some(device => device.kind === "audioinput"));
      }).catch(() => {});
    };
    update();
    navigator.mediaDevices.addEventListener("devicechange", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      navigator.mediaDevices.removeEventListener("devicechange", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return missing;
}

export function StatusDot({ status, className }: { status: Softphone["status"]; className?: string }) {
  const noMic = useMicMissing();
  const meta = {
    ready: noMic ? ["bg-warning","No microphone"] : ["bg-success", "Ready"],
    connecting: ["bg-warning animate-pulse", "Connecting…"],
    failed: ["bg-danger", "Not connected"],
    off: ["bg-muted-fg/50", "Off"],
  }[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-[12px] text-muted-fg", className)}>
      <span className={cn("h-1.5 w-1.5 rounded-full", meta[0])} />
      {meta[1]}
    </span>
  );
}

/** Short DTMF-like click so key presses feel like a phone (WebAudio). */
let keyCtx: AudioContext | null = null;
const DTMF: Record<string, [number, number]> = {
  "1": [697, 1209], "2": [697, 1336], "3": [697, 1477], "4": [770, 1209], "5": [770, 1336], "6": [770, 1477],
  "7": [852, 1209], "8": [852, 1336], "9": [852, 1477], "*": [941, 1209], "0": [941, 1336], "#": [941, 1477],
};
function keyTone(k: string) {
  const f = DTMF[k];
  if (!f) return;
  try {
    keyCtx ??= new AudioContext();
    const t = keyCtx.currentTime;
    for (const hz of f) {
      const o = keyCtx.createOscillator();
      const g = keyCtx.createGain();
      o.frequency.value = hz;
      g.gain.setValueAtTime(0.03, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      o.connect(g).connect(keyCtx.destination);
      o.start(t);
      o.stop(t + 0.13);
    }
  } catch {
    /* no audio */
  }
}

export function Keypad({ onKey, compact }: { onKey: (k: string) => void; compact?: boolean }) {
  return (
    <div className="grid grid-cols-3 gap-1.5">
      {KEYS.map(([k, sub]) => (
        <button
          key={k}
          type="button"
          onClick={() => { keyTone(k); onKey(k); }}
          className={cn(
            "flex flex-col items-center justify-center rounded-lg border border-border bg-card font-medium transition-colors hover:bg-muted active:bg-muted/70",
            compact ? "h-9 text-[15px]" : "h-11 text-[17px]",
          )}
          // Digits take their name from what the key shows ("2 ABC"), so it contains the visible label (WCAG 2.5.3).
          aria-label={k === "*" ? "star" : k === "#" ? "hash" : undefined}
        >
          <span className="leading-none tabular">{k}</span>
          {!compact && sub && " "}
          {!compact && <span className="mt-0.5 h-2.5 text-[8.5px] font-semibold tracking-[0.12em] text-muted-fg">{sub}</span>}
        </button>
      ))}
    </div>
  );
}

const GRADE = {
  excellent: { label: "Excellent", icon: SignalHigh, cls: "text-success" },
  good: { label: "Good", icon: SignalHigh, cls: "text-success" },
  fair: { label: "Fair", icon: SignalMedium, cls: "text-warning" },
  poor: { label: "Poor", icon: SignalLow, cls: "text-danger" },
} as const;

/** Signal bars plus codec; hover shows MOS, jitter, loss and round trip. */
export function QualityIndicator({ q }: { q: CallQuality | null }) {
  if (!q || !q.grade) {
    return <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-fg"><Signal className="h-3.5 w-3.5" />Measuring…</span>;
  }
  const g = GRADE[q.grade];
  return (
    <Tip label={
      <span className="block space-y-0.5 text-left">
        <span className="block">Quality {g.label} · MOS {q.mos?.toFixed(1)}</span>
        <span className="block font-normal opacity-80">Codec {q.codec ?? "unknown"}</span>
        <span className="block font-normal opacity-80">Jitter {q.jitterMs ?? "–"} ms · Loss {q.lossPct ?? "–"}% · Round trip {q.rttMs ?? "–"} ms</span>
      </span>
    }>
      <span className={cn("inline-flex cursor-default items-center gap-1 text-[11.5px] font-medium", g.cls)} data-testid="call-quality">
        <g.icon className="h-3.5 w-3.5" />{g.label}{q.codec && <span className="font-normal text-muted-fg">· {q.codec}</span>}
      </span>
    </Tip>
  );
}

/** The call in front (who, state, timer, quality, every control), with the other calls above it. */
export function InCall({ sp, now, compactKeys, tenant }: {
  sp: Softphone; now: number; compactKeys?: boolean;
  /** Where the page has no company in its address (the phone app). */
  tenant?: string;
}) {
  const c = sp.call!;
  const [panel, setPanel] = useState<"none" | "keys" | "transfer" | "add">("none");
  const { busy, run } = useAction();
  const talking = c.state === "talking" && !c.resuming;
  const tid = useTenantIdOptional() ?? tenant;
  const moveToMeeting = useMoveToMeeting(tid);
  const together = conferenceTitle(sp);
  const answered = sp.calls.filter((x) => x.state === "talking" && !x.resuming);
  const canJoin = answered.length > 1 && answered.some((x) => !x.inConference);
  const toggle = (p: typeof panel) => () => setPanel((now) => (now === p ? "none" : p));

  return (
    <div className="space-y-3" data-testid="in-call">
      <div className="flex items-center gap-3 pr-8">
        {c.peerName ? (
          <Avatar name={c.peerName} size={48} className={cn(c.state === "ringing" && "animate-ring rounded-full")} />
        ) : (
          <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary", c.state === "ringing" && "animate-ring")}><Phone className="h-[18px] w-[18px]" /></span>
        )}
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 break-words text-[16px] font-semibold leading-tight" title={c.peerName || phone(c.peer)}>{c.peerName ?? phone(c.peer)}</div>
          {c.peerName && <div className="truncate font-mono text-[12px] text-muted-fg">{phone(c.peer)}</div>}
          {together && <div className="text-[12px] text-muted-fg" data-testid="conference-people">{together}</div>}
          <div className="flex items-center gap-1.5 flex-wrap text-[13px] font-medium text-primary" role="status">
            {c.answering ? "Connecting…" : c.resuming ? "Reconnecting the call…" : c.state === "ringing" ? <><PhoneIncoming className="h-3 w-3 text-st-ringing" />{c.videoOffered ? "Incoming video call" : "Incoming call"}</>
              : c.state === "dialing" ? <><PhoneCall className="h-3 w-3" />{c.videoOffered ? "Video calling…" : c.ringingRemote ? "Ringing…" : "Calling…"}</>
              : c.remoteHeld && !c.held ? "On hold by other party" : c.held ? <><Pause className="h-3 w-3" />On hold · <span className="font-mono tabular">{duration((now - (c.answeredAt ?? now)) / 1000)}</span></>
              : <>{c.inConference ? "In conference" : "In call"} · <span className="font-mono tabular">{duration((now - (c.answeredAt ?? now)) / 1000)}</span></>}
          </div>
        </div>
      </div>
      <CallStrip sp={sp} now={now} />
      {talking && (c.video.local || c.video.remote) && <VideoStage sp={sp}/>}
        {sp.playBlocked && <button type="button" className="mt-2 w-full rounded bg-primary p-2 text-primary-fg" onClick={() => sp.resumeAudio()}>Enable call sound</button>}
      {c.state === "ringing" && !c.answering ? (
        <div className={cn("grid gap-2", c.videoOffered ? "grid-cols-3" : "grid-cols-2")}>
          {c.videoOffered && <Button variant="success" data-testid="popup-answer-video" onClick={() => sp.answer({ video: true })}><Video className="h-4 w-4" />Video</Button>}
          <Button variant={c.videoOffered ? "secondary" : "success"} data-testid="popup-answer" onClick={() => sp.answer()}><Phone className="h-4 w-4" />{c.videoOffered ? "Audio" : "Answer"}</Button>
          <Button variant="outlineDanger" onClick={sp.decline}><PhoneOff className="h-4 w-4" />Decline</Button>
        </div>
      ) : (
        <>
          <CallSteps sp={sp} />
          {talking && <div className="grid grid-cols-3 gap-1.5">
            <CtlButton active={c.muted} disabled={!talking} onClick={sp.toggleMute} icon={c.muted ? <MicOff /> : <Mic />} label={c.muted ? "Unmute" : "Mute"} />
            <CtlButton active={c.video.local} disabled={!talking || busy || !!c.holdPending || c.video.screen} onClick={() => void run(() => toggleCamera(sp))}
              icon={c.video.local ? <Video /> : <VideoOff />} label={c.video.screen?"Sharing":c.video.local ? "Stop video" : "Start video"} testid="call-video" />
            <CtlButton active={c.held} disabled={!talking || !!c.holdPending || busy} onClick={sp.toggleHold} icon={c.held ? <Play /> : <Pause />} label={c.holdPending === "holding" ? "Holding…" : c.holdPending === "resuming" ? "Resuming…" : c.held ? "Resume" : "Hold"} />
            <CtlButton active={panel === "keys"} disabled={!talking} onClick={toggle("keys")} icon={<Grid3x3 />} label="Keypad" />
            <CtlButton active={panel === "transfer"} disabled={!talking || !tid || busy} onClick={toggle("transfer")} icon={<ArrowRightLeft />} label="Transfer" testid="call-transfer" />
            <CtlButton active={panel === "add"} disabled={!talking || !tid || !sp.canAdd} onClick={toggle("add")} icon={<UserPlus />} label="Add call" testid="call-add" />
            <CtlButton active={false} disabled={busy || !canJoin} onClick={() => void run(sp.merge)} icon={<Merge />} label="Merge" testid="call-merge" />
            <CtlButton active={false} disabled={!talking || busy || !!c.inConference || !!c.holdPending} onClick={() => void run(() => parkCall(sp))} icon={<ParkingSquare />} label="Park" testid="call-park" />
            <CtlButton active={false} disabled={!talking || !tid || sp.calls.length > 1} onClick={() => void moveToMeeting(sp)} icon={<Users />} label="Meeting" />
          </div>}
          {panel === "keys" && talking && <Keypad compact={compactKeys} onKey={sp.dtmf} />}
          {panel === "transfer" && talking && tid && <TransferPanel tid={tid} sp={sp} onDone={() => setPanel("none")} />}
          {panel === "add" && talking && tid && <AddCallPanel tid={tid} sp={sp} onDone={() => setPanel("none")} />}
          {talking && !c.held && !c.remoteHeld && <details className="text-xs text-muted-fg">
            <summary className="cursor-pointer py-1 font-medium">Audio &amp; connection</summary>
          {talking && <div className="mt-0.5"><QualityIndicator q={sp.quality} /></div>}
          {talking && c.mic && (
            <div className="mt-0.5 truncate text-[11.5px] text-muted-fg" data-testid="call-mic" title={c.mic.label}>
              {c.mic.test ? "Test audio (not a real microphone)" : `Mic: ${c.mic.label}`}
            </div>
          )}
      <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs" data-testid="audio-path">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">{!sp.quality?.received ? "Waiting for audio" : sp.quality.relay ? "Relay connected" : "Audio connected"}</span>
          <button type="button" className="font-semibold text-primary underline underline-offset-2" onClick={() => sp.resumeAudio(true)}>Use default speaker</button>
        </div>

        {sp.quality && <div className="mt-2 grid grid-cols-2 gap-3">
          {[{name:"Microphone",level:sp.quality.micLevel,count:sp.quality.sent},{name:"Incoming",level:sp.quality.remoteLevel,count:sp.quality.received}].map(x=><div key={x.name}>
            <div className="mb-1 flex justify-between gap-1 text-[11px]"><span>{x.name}</span><span className="text-muted-fg">{!x.count?"No packets":x.level===undefined?"Active":x.level<0.003?"Quiet":"Signal"}</span></div>
            <div className="h-1.5 overflow-hidden rounded bg-muted"><div className="h-full rounded bg-teal-500 transition-all" style={{width:Math.min(100,Math.sqrt(x.level??0)*270)+"%"}}/></div>
          </div>)}
        </div>}
      </div>
          </details>}
          <Button variant="danger" className="sticky bottom-0 z-10 min-h-11 w-full" onClick={sp.hangup} data-testid="phone-hangup"><PhoneOff className="h-4 w-4" />{c.state === "dialing" ? "Cancel" : together ? "End conference" : "End call"}</Button>
        </>
      )}
    </div>
  );
}

function CtlButton({ active, disabled, onClick, icon, label, testid }: { active: boolean; disabled: boolean; onClick: () => void; icon: React.ReactNode; label: string; testid?: string }) {
  return (
    <button
      type="button"
      data-testid={testid}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        "flex flex-col items-center gap-1 rounded-lg border py-2 text-[11.5px] font-medium transition-colors disabled:opacity-40 [&_svg]:h-4 [&_svg]:w-4",
        active ? "border-primary bg-primary text-primary-fg" : "border-border bg-card hover:bg-muted",
      )}
    >
      {icon}
      {label}
    </button>
  );
}

/** Number field + keypad; calls from the browser, or rings the desk phone first. */
export function Dialer({ tid, sp, initial = "", compact, onDialled }: { tid: string; sp: Softphone; initial?: string; compact?: boolean; onDialled?: () => void }) {
  const [number, setNumber] = useState(initial);
  const [deskBusy, setDeskBusy] = useState(false);
  const outside=publicPilot ? saudiDial(number, pilotPrefix) : null;
  const digits=outside ?? dialDigits(number);
  const colleague=sp.internal?.find(x=>x.extension===digits);
  const matches=publicPilot&&digits&&!colleague?sp.internal?.filter(x=>x.extension!==sp.extension&&x.extension.startsWith(digits)).slice(0,3):[];
  const queue=sp.extension==="1002" && digits==="8099";
  const canDial=publicPilot ? digits!==sp.extension && (!!colleague || queue || !!outside) : VALID_TARGET.test(digits);
  const noMic = useMicMissing();
  const devices=useQuery({
    queryKey:["registered-phones",tid],
    queryFn:()=>api<{online:string[]}>("/tenants/"+tid+"/agent/phones"),
    enabled:publicPilot && !!colleague && sp.status==="ready",refetchInterval:10000,retry:false
  });
  const hint=outside?(outside.startsWith("05")?"Saudi mobile":"Saudi landline")+" · Calling from "+pilotDid:digits===sp.extension?"This is your extension.":queue?"DS practice queue":colleague ?
    colleague.name+(devices.isError||!devices.data?"":devices.data.online.includes(digits)?" · Browser phone online":" · Browser phone offline")
    : digits.length>=10?"Check the Saudi number. Company lines are excluded.":"Dial an extension, 05 mobile or 01 landline";
  const ready = sp.enabled && sp.status === "ready";

  function dialBrowser() {
    try {
      sp.dial(number.trim(),colleague?.name);
      setNumber("");
      onDialled?.();
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  async function dialDesk() {
    setDeskBusy(true);
    try {
      await post(`/tenants/${tid}/agent/dial`, { to: number.trim() });
      toast.success("Your desk phone is ringing. Pick it up to place the call.");
      setNumber("");
      onDialled?.();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setDeskBusy(false);
    }
  }

  return (
    <form
      className="space-y-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canDial) return;
        if (ready) dialBrowser();
        else if (!publicPilot) dialDesk();
      }}
    >
      {publicPilot && <div className={cn("rounded-lg text-xs leading-relaxed",noMic && "border border-warning/40 bg-warning/10 p-2.5")} role="status">
        {noMic && <p className="mb-1.5"><strong>No microphone detected.</strong> Connect a headset or enable microphone redirection in Remote Desktop and reconnect.</p>}
        <Link className="font-medium text-primary underline underline-offset-2" to="/phone?tab=settings">Test microphone and speaker</Link>
      </div>}
      <div className="flex items-center gap-1 rounded-lg border border-border bg-card px-3 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15">
        <input
          value={number}
          onChange={(e) => setNumber(dialDigits(e.target.value).replace(/[^0-9*#+]/g, ""))}
          onPaste={(e) => { e.preventDefault(); const pasted=dialDigits(e.clipboardData.getData("text"));if(/^[0-9*#+]{1,20}$/.test(pasted))setNumber(pasted); }}
          inputMode="tel"
          maxLength={20}
          onKeyDown={e=>{if(e.key==="Escape"&&number){e.preventDefault();setNumber("")}}}
          autoComplete="off"
          placeholder={publicPilot?"Extension or Saudi number":"Number or extension"}
          aria-label="Number or extension to call"
          data-testid="dial-input"
          className="h-10 min-w-0 flex-1 bg-transparent font-mono text-[16px] tracking-wide outline-none placeholder:font-sans placeholder:text-[13px] placeholder:tracking-normal placeholder:text-muted-fg"
        />
        {number && (
          <button type="button" aria-label="Delete last digit" className="p-2 text-muted-fg hover:text-fg" onClick={() => setNumber((n) => n.slice(0, -1))}>
            <Delete className="h-4 w-4" />
          </button>
        )}
      </div>
      {publicPilot && <div aria-live="polite" className="min-h-5 text-center text-[12px] text-muted-fg">{ready?hint:!sp.enabled?"Your browser phone is off":sp.error??"Connecting your extension…"}</div>}
      <Keypad compact={compact} onKey={(k) => setNumber((n) => (n + k).slice(0, 20))} />
      {ready ? (
        <Button type="submit" variant="success" className="w-full" disabled={!canDial} data-testid="dial-call"><Phone className="h-4 w-4" />Call{publicPilot&&canDial?" "+digits:""}</Button>
      ) : publicPilot ? (
        <Button type="button" className="w-full" disabled={sp.enabled&&sp.status==="connecting"} onClick={()=>sp.enabled?sp.retry():sp.setEnabled(true)}>{!sp.enabled?"Connect phone":sp.status==="connecting"?"Connecting…":"Reconnect"}</Button>
      ) : (
        <Button type="submit" variant="success" className="w-full" disabled={!canDial} loading={deskBusy}><Phone className="h-4 w-4" />Call from desk phone</Button>
      )}
      {matches&&matches.length>0&&<div className="flex flex-col gap-1.5" aria-label="Matching extensions">
        {matches.map(p=><button key={p.extension} type="button" title={p.name} aria-label={"Use extension "+p.extension+" for "+p.name} className="rounded-lg border border-primary/20 bg-primary/5 px-2 py-1.5 flex gap-2 text-xs font-semibold text-primary hover:bg-primary/10" onClick={()=>setNumber(p.extension)}>{p.extension}<span className="truncate font-normal text-fg">{p.name}</span></button>)}
      </div>}
      {publicPilot && <p className="text-center text-[11px] text-muted-fg">Calls may be recorded and transcribed.</p>}
      {!publicPilot && ready && (
        <button type="button" disabled={!canDial || deskBusy} onClick={dialDesk} className="block w-full text-center text-[12px] text-muted-fg hover:text-fg disabled:opacity-50">
          Ring my desk phone instead
        </button>
      )}
    </form>
  );
}

export function ConnectionProblem({ sp }: { sp: Softphone }) {
  if (!sp.enabled || sp.status !== "failed") return null;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">
      <span className="min-w-0 flex-1">{sp.error ?? "The browser phone could not connect."}</span>
      <button type="button" className="inline-flex items-center gap-1 font-medium hover:underline" onClick={sp.retry}><RotateCw className="h-3 w-3" />Retry</button>
    </div>
  );
}

/** Recent calls on my extension from any device, newest first; a row calls the number back. */
export function RecentCalls({ tid, sp, filter, onCall }: { tid: string; sp: Softphone; filter: "all" | "missed"; onCall: (n: string, name?: string) => void }) {
  const q = useMyCalls(tid, { type: filter });
  const items = q.data?.pages[0]?.items ?? [];
  if (!items.length) {
    return <p className="px-1 py-8 text-center text-[13px] text-muted-fg">{q.isPending ? "Loading calls…" : q.isError ? "Your calls can't be loaded right now." : filter === "missed" ? "No missed calls." : "Calls you make and receive on any phone show up here."}</p>;
  }
  return (
    <ul className="divide-y divide-border" data-testid="recent-calls">
      {items.map((e) => {
        const bad = e.status === "missed";
        const Icon = bad ? PhoneMissed : e.direction === "incoming" ? PhoneIncoming : PhoneOutgoing;
        const number = e.party.number ?? e.party.extension;
        const shown = number ? phone(number) : "Unknown number";
        return (
          <li key={e.id} className="group flex items-center gap-3 py-2">
            <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-full", bad ? "bg-danger/10 text-danger" : "bg-muted text-muted-fg")}><Icon className="h-3.5 w-3.5" /></span>
            <div className="min-w-0 flex-1">
              <div className={cn("truncate text-[13px] font-medium", bad && "text-danger")}>{e.party.name ?? shown}</div>
              <div className="truncate text-[11.5px] text-muted-fg">
                {relative(e.started_at)}
                {e.status === "answered" ? ` · ${duration(e.talk_seconds)}` : ` · ${STATUS_LABEL[e.status]}`}
                {e.party.name && number && <span className="font-mono"> · {shown}</span>}
              </div>
            </div>
            {number && <Tip label={`Call ${shown}`}>
              <button type="button" onClick={() => onCall(number, e.party.name ?? undefined)} disabled={sp.status === "ready" && !sp.canAdd} aria-label={`Call ${shown} back`}
                className="flex h-8 w-8 items-center justify-center rounded-full text-success hover:bg-success/10 disabled:opacity-40">
                <Phone className="h-4 w-4" />
              </button>
            </Tip>}
          </li>
        );
      })}
    </ul>
  );
}
