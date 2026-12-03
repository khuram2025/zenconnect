import { useState } from "react";
import { toast } from "sonner";
import { Delete, Grid3x3, Mic, MicOff, Pause, Phone, PhoneCall, PhoneIncoming, PhoneOff, Play, RotateCw } from "lucide-react";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Avatar } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { duration, phone } from "@/lib/format";
import { errorText, post } from "@/lib/api";
import type { Softphone } from "@/lib/softphone";

const KEYS: Array<[string, string]> = [
  ["1", ""], ["2", "ABC"], ["3", "DEF"],
  ["4", "GHI"], ["5", "JKL"], ["6", "MNO"],
  ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"],
  ["*", ""], ["0", "+"], ["#", ""],
];
const VALID = /^\+?[0-9*#]{2,20}$/;

function StatusDot({ status }: { status: Softphone["status"] }) {
  const meta = {
    ready: ["bg-success", "Ready"],
    connecting: ["bg-warning animate-pulse", "Connecting…"],
    failed: ["bg-danger", "Not connected"],
    off: ["bg-muted-fg/50", "Off"],
  }[status];
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-fg">
      <span className={cn("h-1.5 w-1.5 rounded-full", meta[0])} />
      {meta[1]}
    </span>
  );
}

function Keypad({ onKey, compact }: { onKey: (k: string) => void; compact?: boolean }) {
  return (
    <div className="grid grid-cols-3 gap-1.5">
      {KEYS.map(([k, sub]) => (
        <button
          key={k}
          type="button"
          onClick={() => onKey(k)}
          className={cn(
            "flex flex-col items-center justify-center rounded-lg border border-border bg-card font-medium transition-colors hover:bg-muted active:bg-muted/70",
            compact ? "h-9 text-[15px]" : "h-11 text-[17px]",
          )}
          aria-label={k === "*" ? "star" : k === "#" ? "hash" : k}
        >
          <span className="leading-none tabular">{k}</span>
          {!compact && <span className="mt-0.5 h-2.5 text-[8.5px] font-semibold tracking-[0.12em] text-muted-fg">{sub}</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * Phone panel on the agent desktop: browser softphone (WebRTC) with dial pad, in-call
 * controls and DTMF, plus "ring my desk phone" (click-to-call through the PBX).
 */
export function PhoneCard({ tid, sp, now }: { tid: string; sp: Softphone; now: number }) {
  const [number, setNumber] = useState("");
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [deskBusy, setDeskBusy] = useState(false);
  const c = sp.call;
  const canDial = VALID.test(number.trim());

  function dialBrowser() {
    try {
      sp.dial(number.trim());
      setNumber("");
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
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setDeskBusy(false);
    }
  }

  return (
    <Card className="shrink-0">
      <CardHeader
        title={<span className="inline-flex items-center gap-2"><Phone className="h-4 w-4 text-primary" />Phone</span>}
        description={<StatusDot status={sp.enabled ? sp.status : "off"} />}
        action={
          <label className="flex items-center gap-2 text-[12px] text-muted-fg">
            Browser
            <Switch checked={sp.enabled} onCheckedChange={sp.setEnabled} />
          </label>
        }
      />
      <div className="px-5 pb-4 pt-3">
        {sp.enabled && sp.status === "failed" && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">
            <span className="min-w-0 flex-1">{sp.error ?? "The browser phone could not connect."}</span>
            <button type="button" className="inline-flex items-center gap-1 font-medium hover:underline" onClick={sp.retry}><RotateCw className="h-3 w-3" />Retry</button>
          </div>
        )}

        {c ? (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <Avatar name={c.peerName ?? c.peer} size={38} className={cn(c.state === "ringing" && "animate-ring rounded-full")} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14px] font-semibold">{c.peerName ?? phone(c.peer)}</div>
                <div className="flex items-center gap-1.5 text-[12px] text-muted-fg">
                  {c.state === "ringing" ? <><PhoneIncoming className="h-3 w-3 text-st-ringing" />Incoming call</> : c.state === "dialing" ? <><PhoneCall className="h-3 w-3" />Calling…</> : c.held ? <><Pause className="h-3 w-3" />On hold</> : <>In call · <span className="font-mono tabular">{duration((now - (c.answeredAt ?? now)) / 1000)}</span></>}
                </div>
              </div>
            </div>
            {c.state === "ringing" ? (
              <div className="grid grid-cols-2 gap-2">
                <Button variant="success" data-testid="phone-answer" onClick={sp.answer}><Phone className="h-4 w-4" />Answer</Button>
                <Button variant="outlineDanger" onClick={sp.hangup}><PhoneOff className="h-4 w-4" />Decline</Button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-1.5">
                  <Button variant={c.muted ? "primary" : "secondary"} size="sm" disabled={c.state !== "talking"} onClick={sp.toggleMute}>{c.muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}{c.muted ? "Unmute" : "Mute"}</Button>
                  <Button variant={c.held ? "primary" : "secondary"} size="sm" disabled={c.state !== "talking"} onClick={sp.toggleHold}>{c.held ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}{c.held ? "Resume" : "Hold"}</Button>
                  <Button variant={keypadOpen ? "primary" : "secondary"} size="sm" disabled={c.state !== "talking"} onClick={() => setKeypadOpen((o) => !o)}><Grid3x3 className="h-4 w-4" />Keys</Button>
                </div>
                {keypadOpen && c.state === "talking" && <Keypad compact onKey={sp.dtmf} />}
                <Button variant="danger" className="w-full" onClick={sp.hangup}><PhoneOff className="h-4 w-4" />{c.state === "dialing" ? "Cancel" : "End call"}</Button>
              </>
            )}
          </div>
        ) : (
          <form
            className="space-y-2.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!canDial) return;
              if (sp.enabled && sp.status === "ready") dialBrowser();
              else dialDesk();
            }}
          >
            <div className="flex items-center gap-1 rounded-lg border border-border bg-card px-3 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15">
              <input
                value={number}
                onChange={(e) => setNumber(e.target.value.replace(/[^0-9*#+]/g, ""))}
                inputMode="tel"
                autoComplete="off"
                placeholder="Number or extension"
                aria-label="Number or extension to call"
                className="h-10 min-w-0 flex-1 bg-transparent font-mono text-[16px] tracking-wide outline-none placeholder:font-sans placeholder:text-[13px] placeholder:tracking-normal placeholder:text-muted-fg"
              />
              {number && (
                <button type="button" aria-label="Delete last digit" className="text-muted-fg hover:text-fg" onClick={() => setNumber((n) => n.slice(0, -1))}>
                  <Delete className="h-4 w-4" />
                </button>
              )}
            </div>
            <Keypad onKey={(k) => setNumber((n) => (n + k).slice(0, 20))} />
            {sp.enabled && sp.status === "ready" ? (
              <Button type="submit" variant="success" className="w-full" disabled={!canDial}><Phone className="h-4 w-4" />Call</Button>
            ) : (
              <Button type="submit" variant="success" className="w-full" disabled={!canDial} loading={deskBusy}><Phone className="h-4 w-4" />Call from desk phone</Button>
            )}
            {sp.enabled && sp.status === "ready" && (
              <button type="button" disabled={!canDial || deskBusy} onClick={dialDesk} className="block w-full text-center text-[12px] text-muted-fg hover:text-fg disabled:opacity-50">
                Ring my desk phone instead
              </button>
            )}
          </form>
        )}
      </div>
    </Card>
  );
}
