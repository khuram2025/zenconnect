import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useSoftphone, type Softphone } from "@/lib/softphone";
import { useCallSummary, useMarkSeen, useRefreshOnCallEnd } from "@/lib/call-history";
import { getHost, runHostCommand, sameHostState, toHostState, type HostPhoneState } from "@/lib/host-bridge";
import type { Me } from "@/lib/types";

/**
 * One browser phone for the whole console. It registers only for a user linked to an
 * extension, and only inside that user's own tenant, so calls ring on any page. Missed calls and history
 * are the phone system's, so they are the same here, on the desk phone and in the phone app.
 */
const PhoneContext = createContext<{ phone: Softphone | null; reason: "no_tenant" | "no_extension" | null }>({ phone: null, reason: "no_tenant" });

export function PhoneProvider({ me, tid, children }: { me: Me; tid: string | undefined; children: ReactNode }) {
  const own = !!tid && me.user.tenant_id === tid;
  const available = own && !!me.user.extension;
  const line = useSoftphone(tid ?? "", available);
  const missed = useCallSummary(tid ?? "", available).data?.missed_new ?? 0;
  const { mutate: seen } = useMarkSeen(tid ?? "");
  useRefreshOnCallEnd(tid ?? "", available ? line : null, me.user.extension);
  const history = useMemo(() => ({ missed, markMissedSeen: () => seen() }), [missed, seen]);
  const shared: Softphone | null = available ? { ...line, ...history } : null;
  useHostBridge(shared);
  return (
    <PhoneContext.Provider value={{ phone: shared, reason: available ? null : own ? "no_extension" : "no_tenant" }}>
      {children}
    </PhoneContext.Provider>
  );
}

export const usePhone = () => useContext(PhoneContext);

/**
 * When a native host (the desktop app) loads this console, tell it about the phone and let it
 * drive the phone (lib/host-bridge.ts). Does nothing in a plain browser.
 */
function useHostBridge(phone: Softphone | null) {
  const host = getHost();
  const latest = useRef(phone);
  latest.current = phone;
  const sent = useRef<HostPhoneState | null>(null);

  const state = toHostState(phone);
  useEffect(() => {
    if (!host?.phoneState || sameHostState(sent.current, state)) return;
    sent.current = state;
    host.phoneState(state);
  });

  useEffect(() => {
    if (!host?.onCommand) return;
    const off = host.onCommand((cmd) => runHostCommand(latest.current, cmd));
    return () => {
      off?.();
      // Leaving the tenant pages: the phone stops, so the host shows it as gone.
      host.phoneState?.(toHostState(null));
      sent.current = null;
    };
  }, [host]);
}
