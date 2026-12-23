import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CreditCard, ShieldCheck, TriangleAlert } from "lucide-react";
import type { LiveCall } from "@/lib/live";
import { ApiError, errorText } from "@/lib/api";
import { useScreen } from "@/lib/screen";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";

type Control = (action: string, extra: Record<string, unknown>, onError: (e: unknown) => void) => Promise<boolean>;

/** Refused before anything changed (not this agent's call, or it has ended). After any other failure the call may be heard. */
const unchanged = (e: unknown) => e instanceof ApiError && e.status < 500;

/**
 * Hides the call while the customer gives card details: from the recordings, live transcription, AI and listening
 * supervisors (pbx-control pci_pause, ADR 0004). `state` is what the agent may rely on: "hidden" only when all of
 * them confirmed it, "unsure" when the call may still be heard somewhere.
 */
export function usePayment(call: LiveCall | undefined, control: Control) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<"start" | "end" | null>(null);
  const screen = useScreen();
  const release = useRef<(() => void) | undefined>(undefined);
  const free = () => { release.current?.(); release.current = undefined; };
  useEffect(() => free, []);
  // The phone system may confirm after this page gave up waiting: what it says last counts.
  useEffect(() => { setFailed(false); }, [call?.payment]);

  async function send(which: "start" | "end") {
    if (!call || busy) return;
    setBusy(which);
    // The screen stops with the click, and stays off as long as nobody knows whether the pause holds.
    if (which === "start") release.current ??= screen?.hold();
    let error: unknown = null;
    const ok = await control(`payment_${which}`, { call_uuid: call.call_uuid }, (e) => { error = e; });
    setBusy(null);
    if (ok) {
      setFailed(false);
      free();
      if (which === "end") toast.success("Payment finished. Recording and live assistance go on.");
    } else if (which === "end" && error instanceof ApiError && error.code === "still_paused") {
      toast.error(errorText(error));
    } else if (unchanged(error)) {
      if (!failed && !call.payment) free();
      toast.error(errorText(error));
    } else setFailed(true);
  }
  const state = failed ? "unsure" as const : call?.payment ?? null;
  return { state, busy, start: () => void send("start"), end: () => void send("end") };
}
export type Payment = ReturnType<typeof usePayment>;

export function PaymentButton({ payment: p }: { payment: Payment }) {
  if (p.state) return null;
  return (
    <Tip label="Hides the call from recordings, live transcription, AI and supervisors while the customer gives card details">
      <Button size="sm" variant="secondary" loading={p.busy === "start"} onClick={p.start}><CreditCard className="h-4 w-4" aria-hidden />Take a payment</Button>
    </Tip>
  );
}

export function PaymentNotice({ payment: p }: { payment: Payment }) {
  return (
    <>
      <div role="status" aria-live="polite">
        {p.state === "hidden" && (
          <div data-testid="payment-hidden" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-success/40 bg-success/10 px-5 py-3 text-[13px]">
            <ShieldCheck className="h-5 w-5 shrink-0 text-success" aria-hidden />
            <p className="min-w-[200px] flex-1"><b className="font-semibold">You can ask for the card details now.</b> Recordings, live transcription, AI and supervisors do not get this part of the call.</p>
            <Button size="sm" loading={p.busy === "end"} disabled={!!p.busy} onClick={p.end}>Payment finished</Button>
          </div>
        )}
      </div>
      <div role="alert">
        {p.state === "unsure" && (
          <div data-testid="payment-unsure" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-danger/40 bg-danger/10 px-5 py-3 text-[13px]">
            <TriangleAlert className="h-5 w-5 shrink-0 text-danger" aria-hidden />
            <p className="min-w-[200px] flex-1"><b className="font-semibold">Do not ask for card details yet.</b> The call may still be recorded or heard. The customer is still on the line.</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" loading={p.busy === "start"} disabled={!!p.busy} onClick={p.start}>Try again</Button>
              <Button size="sm" variant="secondary" loading={p.busy === "end"} disabled={!!p.busy} onClick={p.end}>No payment</Button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
