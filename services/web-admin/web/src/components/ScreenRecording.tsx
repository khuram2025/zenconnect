import { useState } from "react";
import { MonitorDot, MonitorOff, MonitorUp } from "lucide-react";
import { cn } from "@/lib/cn";
import { useScreen } from "@/lib/screen";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

/**
 * What an agent sees of screen recording: a sign in the top bar that is always there when their screen may be
 * recorded, red while it is, and the notice with their answer behind it. Nothing shows for people it does not
 * concern. The sign is never hidden while a screen is recorded.
 */
export function ScreenRecordingButton() {
  const s = useScreen();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!s?.me) return null;
  const { me, status } = s;
  const agreed = me.answer === "accepted";
  const paused = status.callId && !status.recording && ["payment", "paused", "stopped"].includes(status.reason ?? "");
  const [label, tone] = !s.supported ? ["Screen not recorded", "muted"]
    : me.answer === "none" ? ["Screen recording: your answer", "warning"]
    : !agreed ? ["Screen not recorded", "muted"]
    : !s.sharing ? ["Share your screen", "warning"]
    : status.recording ? ["Screen is recorded", "danger"]
    : paused ? [status.reason === "payment" ? "Screen paused: payment" : "Screen paused", "warning"]
    : ["Screen ready", "ok"];

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); setOpen(false); } catch { /* said in a toast */ } finally { setBusy(false); }
  };
  // The dialog stays open: browsers only ask for a screen right after a click, so sharing is the next button.
  const agree = async () => {
    setBusy(true);
    try { await s.answer("accepted"); } catch { /* said in a toast */ } finally { setBusy(false); }
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-testid="screen-sign" data-state={status.recording ? "recording" : tone} aria-live="polite" title={label}
        className={cn("inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold",
          tone === "danger" ? "border-danger/30 bg-danger/10 text-danger" : tone === "warning" ? "border-warning/40 bg-warning/10 text-warning" : "border-border text-muted-fg hover:bg-muted")}>
        {status.recording ? <MonitorDot className="h-4 w-4 animate-pulse" aria-hidden /> : tone === "muted" ? <MonitorOff className="h-4 w-4" aria-hidden /> : <MonitorUp className="h-4 w-4" aria-hidden />}
        <span className="max-md:sr-only">{label}</span>
      </button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={agreed ? "Screen recording" : "Your company would like to record your screen during calls"}
        footer={!s.supported ? <Button variant="secondary" onClick={() => setOpen(false)}>Close</Button> : agreed ? (
          <>
            <Button variant="ghost" loading={busy} onClick={() => act(() => s.answer("withdrawn"))}>Turn off screen recording</Button>
            {s.sharing
              ? <Button variant="secondary" onClick={() => { s.stopSharing(); setOpen(false); }}>Stop sharing for now</Button>
              : <Button loading={busy} onClick={() => act(s.share)}><MonitorUp className="h-4 w-4" />Share my screen</Button>}
          </>
        ) : (
          <>
            <Button variant="secondary" loading={busy} onClick={() => act(() => s.answer("declined"))}>No, don't record</Button>
            <Button loading={busy} onClick={() => void agree()}>I agree</Button>
          </>
        )}
      >
        <div className="space-y-3 text-[13.5px] leading-relaxed">
          <p className="whitespace-pre-wrap rounded-lg border border-border bg-subtle p-3" data-testid="screen-notice">{me.notice}</p>
          {!s.supported && <p className="text-warning">This browser can't record a screen. Use Chrome, Edge or Firefox on a computer.</p>}
          {s.supported && !agreed && <p className="text-muted-fg">You can take calls either way. Your answer is kept with the time and these words, and you can change it here whenever you like.</p>}
          {s.supported && agreed && (
            <p className="text-muted-fg">
              {status.recording ? "Your screen is being recorded for the call you are on."
                : s.sharing ? "Nothing is recorded now. Recording starts with your next recorded call and ends with it."
                : "Share your whole screen once when you start work. It is recorded only while you are on a recorded call. Your browser asks which screen to share."}
            </p>
          )}
          {status.recording && <p className="text-muted-fg">To hide something, use Pause next to the call's recording sign: the sound and the screen stop together.</p>}
        </div>
      </Dialog>
    </>
  );
}
