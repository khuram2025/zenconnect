import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Ear, LogOut, Megaphone, Volume2 } from "lucide-react";
import { api, errorText, post } from "@/lib/api";
import { usePhone } from "@/lib/phone";
import { callBlocked, isMyJoinRing, whyNot, type MonitorRule } from "@/lib/liveTeam";
import type { LiveCall } from "@/lib/live";
import type { LiveMonitor, MonitorMode } from "@server/live/projection";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";

/** Joining a live call as a supervisor (ADR 0036): listen, whisper to the agent, or barge in. */

export const MODES: Array<{ id: MonitorMode; label: string; hint: string; doing: string; icon: typeof Ear }> = [
  { id: "listen", label: "Listen", hint: "Hear the call. Nobody hears you.", doing: "Listening", icon: Ear },
  { id: "whisper", label: "Whisper", hint: "Speak to the agent. The customer does not hear you.", doing: "Whispering", icon: Volume2 },
  { id: "barge", label: "Barge", hint: "Join the call. Everyone hears you.", doing: "In the call", icon: Megaphone },
];

export function useMonitorRule(tid: string) {
  return useQuery({ queryKey: ["monitor-rule", tid], queryFn: () => api<MonitorRule>(`/tenants/${tid}/live/monitor/settings`), staleTime: 30_000 });
}

/** How long after the click the supervisor's own browser phone answers by itself. */
const ANSWER_MS = 20_000;

/** Join, change and leave. The browser phone answers the ring that this click caused, and only that one. */
export function useJoinCall(tid: string) {
  const qc = useQueryClient();
  const phone = usePhone().phone;
  const [busy, setBusy] = useState<string | null>(null);
  const expect = useRef<{ ext: string; until: number } | null>(null);
  const ring = phone?.call;
  useEffect(() => {
    if (!isMyJoinRing(expect.current, ring, Date.now())) return;
    expect.current = null;
    phone?.answer();
  }, [ring, phone]);

  async function run<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
    setBusy(key);
    try {
      return await fn();
    } catch (e) {
      expect.current = null;
      toast.error(errorText(e));
      return null;
    } finally {
      setBusy(null);
      void qc.invalidateQueries({ queryKey: ["monitor-rule", tid] });
    }
  }
  return {
    busy,
    join: (call: Pick<LiveCall, "call_uuid" | "agent_extension">, mode: MonitorMode) => run(`${call.call_uuid}:${mode}`, () => {
      expect.current = { ext: call.agent_extension ?? "", until: Date.now() + ANSWER_MS };
      return post<LiveMonitor>(`/tenants/${tid}/live/monitor`, { call_uuid: call.call_uuid, mode });
    }),
    leave: () => run("leave", () => post(`/tenants/${tid}/live/monitor/stop`, {})),
  };
}
export type JoinCall = ReturnType<typeof useJoinCall>;

export function JoinButtons({ rule, call, agentName, mine, join, ownExtension, compact }: {
  rule: MonitorRule; call: LiveCall; agentName: string;
  /** The supervisor's own session, on any call. */
  mine: LiveMonitor | null; join: JoinCall; ownExtension: string | null | undefined; compact?: boolean;
}) {
  const blocked = whyNot(rule) ?? callBlocked(rule, call, ownExtension);
  const here = mine?.call_id === call.call_uuid ? mine : null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`Join ${agentName}'s call`}>
      {MODES.filter((m) => rule.modes.includes(m.id)).map((m) => {
        const on = here?.mode === m.id;
        const wait = here?.state === "ringing" && !on;
        return (
          <Tip key={m.id} label={blocked ?? (wait ? "Answer your phone first" : m.hint)}>
            <Button
              size="sm"
              variant={on ? "primary" : "secondary"}
              aria-pressed={on}
              aria-label={compact ? `${m.label}: ${agentName}` : undefined}
              aria-disabled={!!blocked || wait}
              className={cn((!!blocked || wait) && "cursor-not-allowed opacity-60")}
              loading={join.busy === `${call.call_uuid}:${m.id}`}
              onClick={() => { if (blocked || wait) toast.message(blocked ?? "Answer your phone first."); else if (!on) void join.join(call, m.id); }}
            >
              <m.icon className="h-3.5 w-3.5" />{m.label}
            </Button>
          </Tip>
        );
      })}
    </div>
  );
}

/** What the supervisor is doing on a call right now, with the ways to change it and to leave. */
export function SessionBar({ rule, mine, agentName, call, join, ownExtension }: {
  rule: MonitorRule; mine: LiveMonitor; agentName: string; call: LiveCall | undefined; join: JoinCall; ownExtension: string | null | undefined;
}) {
  const mode = MODES.find((m) => m.id === mine.mode)!;
  const text = mine.state === "ringing" ? "Your phone is ringing. Answer it to join."
    : mine.state === "paused" ? "The customer is paying by card. You hear nothing until the payment is finished."
    : mode.hint;
  return (
    <section aria-label="Your live call session" data-testid="session-bar" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[12px] border border-primary/40 bg-primary/5 px-4 py-3">
      <mode.icon className="h-5 w-5 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1" role="status" aria-live="polite">
        <p className="text-[13.5px] font-semibold">{mine.state === "ringing" ? "Joining" : mode.doing}: <span dir="auto">{agentName}</span></p>
        <p className="text-[12.5px] text-muted-fg">{text} {mine.agent_notified ? "The agent is told that you are on the call." : "The agent is not told."}</p>
      </div>
      {call && <JoinButtons rule={rule} call={call} agentName={agentName} mine={mine} join={join} ownExtension={ownExtension} />}
      <Button size="sm" variant="outlineDanger" loading={join.busy === "leave"} onClick={() => void join.leave()}><LogOut className="h-3.5 w-3.5" />Leave call</Button>
    </section>
  );
}
