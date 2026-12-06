import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { Grid3x3, History, MicOff, Phone, PhoneIncoming, PhoneMissed, PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Avatar } from "@/components/ui/misc";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { duration, phone } from "@/lib/format";
import { useNow } from "@/lib/live";
import { usePhone } from "@/lib/phone";
import { errorText } from "@/lib/api";
import type { Softphone } from "@/lib/softphone";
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

  if (sp.call) return <InCall sp={sp} now={now} compactKeys={compact} />;

  function callBack(n: string) {
    if (sp.enabled && sp.status === "ready") {
      try {
        sp.dial(n);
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
      {tab === "keypad" && <Dialer key={prefill?.k ?? 0} tid={tid} sp={sp} initial={prefill?.n} compact={compact} onDialled={onDialled} />}
      {tab !== "keypad" && (
        <div className="max-h-[320px] overflow-y-auto scroll-thin">
          <RecentCalls sp={sp} filter={tab === "missed" ? "missed" : "all"} onCall={callBack} />
        </div>
      )}
      {tab !== "keypad" && sp.log.length > 0 && (
        <button type="button" onClick={sp.clearLog} className="block w-full text-center text-[11.5px] text-muted-fg hover:text-fg">Clear call history</button>
      )}
    </div>
  );
}

/** Phone button in the top bar: status, missed-call badge, live call timer; opens the full phone. */
export function PhoneDock({ tid, isAdmin }: { tid: string | undefined; isAdmin: boolean }) {
  const { phone: sp, reason } = usePhone();
  const [open, setOpen] = useState(false);
  const now = useNow();
  const c = sp?.call;
  const ringing = c?.direction === "incoming" && c.state === "ringing";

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

  if (!tid || reason === "no_tenant") return null;

  function onOpenChange(v: boolean) {
    setOpen(v);
    // Ask once, so an incoming call can alert you while this tab is in the background.
    if (v && "Notification" in window && Notification.permission === "default") void Notification.requestPermission().catch(() => {});
  }

  const status = sp ? (sp.enabled ? sp.status : "off") : "off";
  const dot = { ready: "bg-success", connecting: "bg-warning animate-pulse", failed: "bg-danger", off: "bg-muted-fg/50" }[status];

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Tip label={c ? "Open the call" : "Phone"} side="bottom">
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={sp?.missed ? `Phone, ${sp.missed} missed calls` : "Phone"}
            data-testid="phone-dock"
            className={cn(
              "relative flex h-9 items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium transition-colors",
              c ? (ringing ? "animate-pulse bg-success text-white" : "bg-success/10 text-success hover:bg-success/15") : "text-muted-fg hover:bg-muted hover:text-fg",
            )}
          >
            {ringing ? <PhoneIncoming className="h-[18px] w-[18px]" /> : <Phone className="h-[18px] w-[18px]" />}
            {c && (
              <span className="hidden font-mono tabular sm:inline">
                {c.state === "talking" ? duration((now - (c.answeredAt ?? now)) / 1000) : ringing ? "Incoming" : "Calling…"}
              </span>
            )}
            {!c && <span className={cn("absolute bottom-1.5 left-[25px] h-2 w-2 rounded-full ring-2 ring-card", dot)} />}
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
          className="z-50 w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-card shadow-pop animate-slide-up"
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
                {!sp.enabled && !c && <p className="text-[12px] text-muted-fg">The browser phone is off. Calls ring your desk phone, and the keypad places calls from it.</p>}
                <PhonePanel tid={tid} sp={sp} now={now} compact />
              </>
            ) : (
              <div className="space-y-3 py-2 text-center">
                <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-fg"><Phone className="h-5 w-5" /></span>
                <div className="text-[13.5px] font-medium">No extension on your account</div>
                <p className="text-[12.5px] text-muted-fg">
                  {isAdmin
                    ? "Link an extension to your user to make and take calls from this browser."
                    : "Ask an administrator to link an extension to your account. You can then make and take calls from this browser."}
                </p>
                {isAdmin && (
                  <Link to={tenantPath(tid, `users`)} onClick={() => setOpen(false)}
                    className="inline-flex h-8 items-center rounded-lg border border-border bg-card px-3 text-[12.5px] font-medium hover:bg-muted">
                    Open Users
                  </Link>
                )}
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Incoming call card, bottom right on every page, while the phone panel is closed. */
export function IncomingCallPopup() {
  const { phone: sp } = usePhone();
  const c = sp?.call;
  if (!sp || !c || c.direction !== "incoming" || c.state !== "ringing") return null;
  return (
    <div role="alertdialog" aria-label="Incoming call" data-testid="incoming-call"
      className="fixed bottom-4 right-4 z-[60] w-[320px] max-w-[calc(100vw-32px)] rounded-2xl border border-border bg-card p-4 shadow-pop animate-slide-up">
      <div className="flex items-center gap-3">
        <Avatar name={c.peerName ?? c.peer} size={44} className="animate-ring rounded-full" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium uppercase tracking-[0.06em] text-st-ringing"><PhoneIncoming className="h-3.5 w-3.5" />Incoming call</div>
          <div className="truncate text-[15px] font-semibold">{c.peerName ?? phone(c.peer)}</div>
          {c.peerName && <div className="truncate font-mono text-[12px] text-muted-fg">{phone(c.peer)}</div>}
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button variant="outlineDanger" onClick={sp.decline}><PhoneOff className="h-4 w-4" />Decline</Button>
        <Button variant="success" onClick={sp.answer} data-testid="popup-answer"><Phone className="h-4 w-4" />Answer</Button>
      </div>
    </div>
  );
}
