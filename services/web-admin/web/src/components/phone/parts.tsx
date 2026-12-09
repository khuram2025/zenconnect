import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  ArrowRightLeft, Delete, Grid3x3, Mic, MicOff, Pause, Phone, PhoneCall, PhoneIncoming, PhoneMissed, PhoneOff, PhoneOutgoing,
  Play, RotateCw, Signal, SignalHigh, SignalLow, SignalMedium, Users, Video, VideoOff,
} from "lucide-react";
import { toggleCamera, useMoveToMeeting } from "./VideoCall";
import { useTenantIdOptional } from "@/lib/session";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/misc";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { duration, phone, relative } from "@/lib/format";
import { errorText, post } from "@/lib/api";
import type { CallLogEntry, CallQuality, Softphone } from "@/lib/softphone";

const KEYS: Array<[string, string]> = [
  ["1", ""], ["2", "ABC"], ["3", "DEF"],
  ["4", "GHI"], ["5", "JKL"], ["6", "MNO"],
  ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"],
  ["*", ""], ["0", "+"], ["#", ""],
];
export const VALID_TARGET = /^\+?[0-9*#]{2,20}$/;

export function StatusDot({ status, className }: { status: Softphone["status"]; className?: string }) {
  const meta = {
    ready: ["bg-success", "Ready"],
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

/** The live call: who, state, timer, quality, and every control. */
export function InCall({ sp, now, compactKeys }: { sp: Softphone; now: number; compactKeys?: boolean }) {
  const c = sp.call!;
  const [panel, setPanel] = useState<"none" | "keys" | "transfer">("none");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const talking = c.state === "talking";
  const tid = useTenantIdOptional();
  const moveToMeeting = useMoveToMeeting(tid);

  async function transfer(e: FormEvent) {
    e.preventDefault();
    if (!VALID_TARGET.test(target)) return;
    setBusy(true);
    try {
      await sp.transfer(target);
      toast.success(`Call transferred to ${target}`);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="in-call">
      <div className="flex items-center gap-3">
        {c.peerName ? (
          <Avatar name={c.peerName} size={40} className={cn(c.state === "ringing" && "animate-ring rounded-full")} />
        ) : (
          <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary", c.state === "ringing" && "animate-ring")}><Phone className="h-[18px] w-[18px]" /></span>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold">{c.peerName ?? phone(c.peer)}</div>
          {c.peerName && <div className="truncate font-mono text-[12px] text-muted-fg">{phone(c.peer)}</div>}
          <div className="flex items-center gap-1.5 whitespace-nowrap text-[12px] text-muted-fg">
            {c.state === "ringing" ? <><PhoneIncoming className="h-3 w-3 text-st-ringing" />{c.videoOffered ? "Incoming video call" : "Incoming call"}</>
              : c.state === "dialing" ? <><PhoneCall className="h-3 w-3" />{c.videoOffered ? "Video calling…" : "Ringing…"}</>
              : c.held ? <><Pause className="h-3 w-3" />On hold · <span className="font-mono tabular">{duration((now - (c.answeredAt ?? now)) / 1000)}</span></>
              : <>In call · <span className="font-mono tabular">{duration((now - (c.answeredAt ?? now)) / 1000)}</span></>}
          </div>
          {talking && <div className="mt-0.5"><QualityIndicator q={sp.quality} /></div>}
          {talking && c.mic && (
            <div className="mt-0.5 truncate text-[11.5px] text-muted-fg" data-testid="call-mic" title={c.mic.label}>
              {c.mic.test ? "Test audio (not a real microphone)" : `Mic: ${c.mic.label}`}
            </div>
          )}
        </div>
      </div>

      {c.state === "ringing" ? (
        <div className={cn("grid gap-2", c.videoOffered ? "grid-cols-3" : "grid-cols-2")}>
          {c.videoOffered && <Button variant="success" data-testid="phone-answer-video" onClick={() => sp.answer({ video: true })}><Video className="h-4 w-4" />Video</Button>}
          <Button variant={c.videoOffered ? "secondary" : "success"} data-testid="phone-answer" onClick={() => sp.answer()}><Phone className="h-4 w-4" />{c.videoOffered ? "Audio" : "Answer"}</Button>
          <Button variant="outlineDanger" onClick={sp.decline}><PhoneOff className="h-4 w-4" />Decline</Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-1.5">
            <CtlButton active={c.muted} disabled={!talking} onClick={sp.toggleMute} icon={c.muted ? <MicOff /> : <Mic />} label={c.muted ? "Unmute" : "Mute"} />
            <CtlButton active={c.video.local} disabled={!talking || busy} onClick={async () => { setBusy(true); try { await toggleCamera(sp); } finally { setBusy(false); } }}
              icon={c.video.local ? <Video /> : <VideoOff />} label={c.video.local ? "Stop video" : "Video"} testid="call-video" />
            <CtlButton active={c.held} disabled={!talking} onClick={sp.toggleHold} icon={c.held ? <Play /> : <Pause />} label={c.held ? "Resume" : "Hold"} />
            <CtlButton active={panel === "keys"} disabled={!talking} onClick={() => setPanel((p) => (p === "keys" ? "none" : "keys"))} icon={<Grid3x3 />} label="Keypad" />
            <CtlButton active={panel === "transfer"} disabled={!talking} onClick={() => setPanel((p) => (p === "transfer" ? "none" : "transfer"))} icon={<ArrowRightLeft />} label="Transfer" />
            <CtlButton active={false} disabled={!talking || !tid} onClick={() => void moveToMeeting(sp)} icon={<Users />} label="Meeting" />
          </div>
          {panel === "keys" && talking && <Keypad compact={compactKeys} onKey={sp.dtmf} />}
          {panel === "transfer" && talking && (
            <form onSubmit={transfer} className="flex gap-2">
              <input
                value={target}
                onChange={(e) => setTarget(e.target.value.replace(/[^0-9*#+]/g, ""))}
                autoFocus
                inputMode="tel"
                placeholder="Extension or number"
                aria-label="Transfer to"
                className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-3 font-mono text-[14px] outline-none focus:border-primary focus:ring-4 focus:ring-primary/15"
              />
              <Button type="submit" size="md" loading={busy} disabled={!VALID_TARGET.test(target)}>Transfer</Button>
            </form>
          )}
          <Button variant="danger" className="w-full" onClick={sp.hangup} data-testid="phone-hangup"><PhoneOff className="h-4 w-4" />{c.state === "dialing" ? "Cancel" : "End call"}</Button>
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
  const canDial = VALID_TARGET.test(number.trim());
  const ready = sp.enabled && sp.status === "ready";

  function dialBrowser() {
    try {
      sp.dial(number.trim());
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
        else dialDesk();
      }}
    >
      <div className="flex items-center gap-1 rounded-lg border border-border bg-card px-3 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15">
        <input
          value={number}
          onChange={(e) => setNumber(e.target.value.replace(/[^0-9*#+]/g, ""))}
          onPaste={(e) => { e.preventDefault(); setNumber(e.clipboardData.getData("text").replace(/[^0-9*#+]/g, "").slice(0, 20)); }}
          inputMode="tel"
          autoComplete="off"
          placeholder="Number or extension"
          aria-label="Number or extension to call"
          data-testid="dial-input"
          className="h-10 min-w-0 flex-1 bg-transparent font-mono text-[16px] tracking-wide outline-none placeholder:font-sans placeholder:text-[13px] placeholder:tracking-normal placeholder:text-muted-fg"
        />
        {number && (
          <button type="button" aria-label="Delete last digit" className="text-muted-fg hover:text-fg" onClick={() => setNumber((n) => n.slice(0, -1))}>
            <Delete className="h-4 w-4" />
          </button>
        )}
      </div>
      <Keypad compact={compact} onKey={(k) => setNumber((n) => (n + k).slice(0, 20))} />
      {ready ? (
        <Button type="submit" variant="success" className="w-full" disabled={!canDial} data-testid="dial-call"><Phone className="h-4 w-4" />Call</Button>
      ) : (
        <Button type="submit" variant="success" className="w-full" disabled={!canDial} loading={deskBusy}><Phone className="h-4 w-4" />Call from desk phone</Button>
      )}
      {ready && (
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

const RESULT: Record<CallLogEntry["result"], string> = {
  answered: "", missed: "Missed", declined: "Declined", no_answer: "No answer", busy: "Busy", failed: "Failed",
};

/** Recent calls, newest first; a row calls the number back. */
export function RecentCalls({ sp, filter, onCall }: { sp: Softphone; filter: "all" | "missed"; onCall: (n: string) => void }) {
  const items = sp.log.filter((e) => filter === "all" || e.result === "missed");
  if (!items.length) {
    return <p className="px-1 py-8 text-center text-[13px] text-muted-fg">{filter === "missed" ? "No missed calls." : "Calls you make and receive in this browser show up here."}</p>;
  }
  return (
    <ul className="divide-y divide-border" data-testid="recent-calls">
      {items.map((e) => {
        const Icon = e.result === "missed" ? PhoneMissed : e.direction === "incoming" ? PhoneIncoming : PhoneOutgoing;
        const bad = e.result === "missed";
        return (
          <li key={e.id} className="group flex items-center gap-3 py-2">
            <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-full", bad ? "bg-danger/10 text-danger" : "bg-muted text-muted-fg")}><Icon className="h-3.5 w-3.5" /></span>
            <div className="min-w-0 flex-1">
              <div className={cn("truncate text-[13px] font-medium", bad && "text-danger")}>{e.peerName ?? phone(e.peer)}</div>
              <div className="truncate text-[11.5px] text-muted-fg">
                {relative(e.at)}
                {e.result === "answered" ? ` · ${duration(e.seconds)}` : ` · ${e.reason ?? RESULT[e.result]}`}
                {e.peerName && <span className="font-mono"> · {phone(e.peer)}</span>}
              </div>
            </div>
            <Tip label={`Call ${e.peer}`}>
              <button type="button" onClick={() => onCall(e.peer)} disabled={!!sp.call} aria-label={`Call ${e.peer} back`}
                className="flex h-8 w-8 items-center justify-center rounded-full text-success hover:bg-success/10 disabled:opacity-40">
                <Phone className="h-4 w-4" />
              </button>
            </Tip>
          </li>
        );
      })}
    </ul>
  );
}
