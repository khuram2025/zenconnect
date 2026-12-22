import "./call-panel.css";
import { publicPilot } from "@/lib/pilot";
import { useEffect, useRef, useState } from "react";
import { LinkExtension } from "./LinkExtension";
import { Link, useNavigate } from "react-router-dom";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { Minus, Maximize2, Grid3x3, History, MicOff, Phone, PhoneIncoming, PhoneMissed, PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { duration, phone } from "@/lib/format";
import { useNow } from "@/lib/live";
import { usePhone } from "@/lib/phone";
import { errorText } from "@/lib/api";
import type { Softphone } from "@/lib/softphone";
import { ParkedCalls } from "./Calls";
import { ConnectionProblem, Dialer, InCall, RecentCalls, StatusDot } from "./parts";
import { tenantPath } from "@/lib/session";

type Tab = "keypad" | "recent" | "missed";

/**
 * Everything the phone does when no call is up: keypad, recent calls and missed calls.
 * Shared by the top-bar phone and the Phone card on the agent desktop.
 */
export function PhonePanel({ tid, sp, now, compact, onDialled }: { tid: string; sp: Softphone; now: number; compact?: boolean; onDialled?: () => void }) {
  const [tab, setTab] = useState<Tab>("keypad");
  const [prefill, setPrefill] = useState<{ n: string; k: number } | null>(null);

  useEffect(() => {
    if (tab === "missed" && sp.missed) sp.markMissedSeen();
  }, [tab, sp.missed, sp]);

  if (sp.call) return null;

  function callBack(n: string, name?: string) {
    if (sp.enabled && sp.status === "ready") {
      try {
        sp.dial(n, name);
        onDialled?.();
      } catch (e) {
        toast.error(errorText(e));
      }
    } else {
      setPrefill({ n, k: Date.now() });
      setTab("keypad");
    }
  }

  const tabs: Array<{ id: Tab; label: string; icon: typeof Phone; badge?: number }> = [
    { id: "keypad", label: "Keypad", icon: Grid3x3 },
    { id: "recent", label: "Recent", icon: History },
    { id: "missed", label: "Missed", icon: PhoneMissed, badge: sp.missed },
  ];

  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Phone" className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            data-testid={`phone-tab-${t.id}`}
            className={cn(
              "relative flex items-center justify-center gap-1.5 rounded-md py-1.5 text-[12.5px] font-medium transition-colors",
              tab === t.id ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg",
            )}
          >
            <t.icon className="h-3.5 w-3.5" />
            {t.label}
            {!!t.badge && <span className="ml-0.5 rounded-full bg-danger px-1.5 text-[10.5px] font-semibold leading-[16px] text-white tabular">{t.badge}</span>}
          </button>
        ))}
      </div>
      {sp.enabled && <ParkedCalls tid={tid} sp={sp} />}
      {tab === "keypad" && <Dialer key={prefill?.k ?? 0} tid={tid} sp={sp} initial={prefill?.n} compact={compact} onDialled={onDialled} />}
      {tab !== "keypad" && (
        <div className="max-h-[320px] overflow-y-auto scroll-thin">
          <RecentCalls tid={tid} sp={sp} filter={tab === "missed" ? "missed" : "all"} onCall={callBack} />
        </div>
      )}
      {tab !== "keypad" && <Link to={tenantPath(tid, "phone?tab=calls")} className="block w-full text-center text-[11.5px] text-muted-fg hover:text-fg">All calls</Link>}
    </div>
  );
}

/** Phone button in the top bar: status, missed-call badge, live call timer; opens the full phone. */
export function PhoneDock({ tid }: { tid: string | undefined }) {
  const { phone: sp, reason } = usePhone();
  const [open, setOpen] = useState(false);
  const now = useNow();
  const c = sp?.call;
  const ringing = c?.direction === "incoming" && c.state === "ringing" && !c.answering;

  // A missed call while the phone is closed gets a toast with a call-back action.
  const lastShown = useRef<string | null>(null);
  useEffect(() => {
    const e = sp?.lastEnded;
    if (!sp || !e || e.result !== "missed" || lastShown.current === e.id) return;
    lastShown.current = e.id;
    if (open) return;
    toast.message(`Missed call from ${e.peerName ?? phone(e.peer)}`, {
      icon: <PhoneMissed className="h-4 w-4 text-danger" />,
      action: { label: "Call back", onClick: () => { try { sp.dial(e.peer); } catch (err) { toast.error(errorText(err)); } } },
    });
  }, [sp, sp?.lastEnded, open]);

  const lastOutcome = useRef<string | null>(null);
  useEffect(() => {
    const e = sp?.lastEnded;
    if (!e || (e.direction !== "outgoing" && e.result !== "failed") || e.micIssue || e.result === "answered" || e.reason === "Cancelled" || lastOutcome.current === e.id) return;
    lastOutcome.current = e.id;
    const who = e.peerName || phone(e.peer);
    toast.message(e.result === "busy" ? who + " is busy" : e.result === "declined" ? who + " declined the call" : e.reason || "Call ended", { id: "dial-" + e.id });
  }, [sp?.lastEnded]);

  // A call that failed because the microphone could not open says why, and where to fix it.
  const navigate = useNavigate();
  const lastMic = useRef<string | null>(null);
  useEffect(() => {
    const e = sp?.lastEnded;
    if (!e?.micIssue || lastMic.current === e.id) return;
    lastMic.current = e.id;
    toast.error(e.micIssue === "missing" ? "No microphone" : e.micIssue === "blocked" ? "Microphone blocked" : "Microphone unavailable", {
      id: `mic-${e.id}`,
      description: `${e.direction === "outgoing" ? `The call to ${e.peerName ?? phone(e.peer)} was not placed.` : `The call from ${e.peerName ?? phone(e.peer)} could not be answered.`} ${e.reason ?? ""}`,
      icon: <MicOff className="h-4 w-4 text-danger" />,
      duration: 15_000,
      action: tid ? { label: "Audio settings", onClick: () => navigate(tenantPath(tid, `phone?tab=settings`)) } : undefined,
    });
  }, [sp?.lastEnded, tid, navigate]);

  useEffect(() => { if (c?.id) setOpen(false); }, [c?.id]);
  if (!tid || reason === "no_tenant") return null;

  function onOpenChange(v: boolean) {
    if (c) {
      window.dispatchEvent(new Event("zc:restore-call"));
      return;
    }
    const homeDial=document.querySelector<HTMLInputElement>('[data-testid="home-phone"] [data-testid="dial-input"]');
    if (v && homeDial && sp?.enabled && sp.status==="ready" && !sp.missed) {
      homeDial.scrollIntoView({block:"nearest"});
      homeDial.focus();
      return;
    }
    setOpen(v);
    // Ask once, so an incoming call can alert you while this tab is in the background.
    if (!publicPilot && v && "Notification" in window && Notification.permission === "default") void Notification.requestPermission().catch(() => {});
  }

  const status = sp ? (sp.enabled ? sp.status : "off") : "off";
  const dot = { ready: "bg-success", connecting: "bg-warning animate-pulse", failed: "bg-danger", off: "bg-muted-fg/50" }[status];

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Tip label={c ? "Open the call" : "Dial pad"} side="bottom">
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={c ? "Show call controls" : "New call"+(sp?.missed?" "+(sp.missed > 9 ? "9+" : sp.missed)+" missed":"")+" · Dial pad"+(sp?.extension?" · "+sp.extension:"")}
            data-active={!!c}
            data-testid="phone-dock"
            className={cn(
              "relative flex h-9 items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium transition-colors",
              c ? (ringing ? "animate-pulse bg-success text-white dark:bg-emerald-700" : "bg-success/10 text-success hover:bg-success/15") : "text-muted-fg hover:bg-muted hover:text-fg",
            )}
          >
            {ringing ? <PhoneIncoming className="h-[18px] w-[18px]" /> : <Phone className="h-[18px] w-[18px]" />}
            {!c && <span className="hidden sm:inline">New call</span>}
            {c && (
              <span className="hidden font-mono tabular sm:inline">
                {c.state === "talking" ? duration((now - (c.answeredAt ?? now)) / 1000) : ringing ? "Incoming" : c.answering ? "Connecting…" : "Calling…"}
              </span>
            )}
            {!c && <span className={cn("absolute bottom-1.5 left-[25px] h-2 w-2 rounded-full ring-2 ring-card", dot)} />}
            {!!sp?.missed && !c && " "}
            {!!sp?.missed && !c && (
              <span className="absolute -right-0.5 -top-0.5 min-w-[17px] rounded-full bg-danger px-1 text-center text-[10.5px] font-semibold leading-[17px] text-white tabular" data-testid="missed-badge">
                {sp.missed > 9 ? "9+" : sp.missed}
              </span>
            )}
          </button>
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={12}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="z-50 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-card shadow-pop animate-slide-up"
          data-testid="phone-panel"
        >
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <Phone className="h-4 w-4 text-primary" />
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold">Phone{sp?.extension && <span className="ml-1.5 font-mono text-[12px] font-normal text-muted-fg">ext {sp.extension}</span>}</div>
              {sp && <StatusDot status={status} />}
            </div>
            {sp && (
              <label className="flex items-center gap-2 text-[12px] text-muted-fg">
                Browser
                <Switch checked={sp.enabled} onCheckedChange={sp.setEnabled} />
              </label>
            )}
          </div>
          <div className="space-y-3 p-4">
            {sp ? (
              <>
                <ConnectionProblem sp={sp} />
                {!publicPilot && !sp.enabled && !c && <p className="text-[12px] text-muted-fg">The browser phone is off. Calls ring your desk phone, and the keypad places calls from it.</p>}
                <PhonePanel tid={tid} sp={sp} now={now} compact />
              </>
            ) : (
              tid ? <LinkExtension tid={tid} compact onDone={() => setOpen(false)} /> : (
                <p className="py-2 text-center text-[12.5px] text-muted-fg">Open a company to use the phone.</p>
              )
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** One shared surface follows the call from ringing through hangup. Dark in both themes (studio.css), so it takes the dark theme's colours. */
export function IncomingCallPopup() {
  const { phone: sp } = usePhone();
  if (!sp?.call) return null;
  return <CallPanel key={sp.call.id} sp={sp}/>;
}

function CallPanel({sp}:{sp:Softphone}) {
  const c=sp.call!;
  const now=useNow();
  const [mini,minimize]=useState(false);
  const incoming=c.state==="ringing" && !c.answering;
  useEffect(()=>{
    const restore=()=>minimize(false);
    window.addEventListener("zc:restore-call",restore);
    return ()=>window.removeEventListener("zc:restore-call",restore);
  },[]);
  // A second caller must not be missed because the call controls are minimized.
  const waiting=sp.waiting.length;
  useEffect(()=>{if(waiting)minimize(false);},[waiting]);
  const video=c.state==="talking" && (c.video.local || c.video.remote);
  return <section role={incoming?"alertdialog":"region"} aria-label={incoming?"Incoming call":"Call controls"}
    data-testid={incoming?"incoming-call":"call-panel"}
    data-minimized={mini} className={cn("dark zc-call-panel pointer-events-auto fixed z-[65] bottom-2 right-2 sm:bottom-5 sm:right-5 overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card text-fg shadow-2xl",
      "max-w-[calc(100vw-16px)] max-h-[calc(100dvh-24px)]",
      mini?"w-[312px]":video?"w-[512px]":"w-[360px]")}>
    {mini && <div className="flex items-center gap-2 p-2">
      <button type="button" className="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-2 text-left hover:bg-muted" aria-label="Restore call" onClick={()=>minimize(false)}>
        <Maximize2 size={17} className="shrink-0 text-primary"/>
        <span className="min-w-0"><b className="block truncate text-sm">{c.peerName||phone(c.peer)}</b>
          <span className="text-xs tabular text-muted-fg">{c.held||c.remoteHeld?"On hold":c.answeredAt?duration((now-c.answeredAt)/1000):"Calling…"}{c.muted?" · Muted":""}{c.video.screen?" · Sharing":c.video.local?" · Camera on":""}</span>
        </span>
      </button>
      <Button variant="danger" size="icon" aria-label="End call" onClick={sp.hangup}><PhoneOff size={18}/></Button>
    </div>}
    <div hidden={mini} className="relative p-4">
      {c.state==="talking" && <button type="button" aria-label="Minimize call" title="Minimize call" onClick={()=>minimize(true)}
        className="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-full bg-muted hover:text-primary"><Minus size={18}/></button>}
      <InCall sp={sp} now={now} compactKeys/>
    </div>
  </section>;
}
