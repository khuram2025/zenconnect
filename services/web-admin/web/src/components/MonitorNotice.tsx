import { Ear } from "lucide-react";
import type { LiveMonitor, MonitorMode } from "@server/live/projection";
import type { Words } from "@/lib/presence-status";

const DOING: Record<MonitorMode, Words> = {
  listen: { en: "is listening to this call. You and the customer do not hear them.", ar: "يستمع إلى هذه المكالمة. لا تسمعه أنت ولا العميل." },
  whisper: { en: "is speaking to you. The customer does not hear them.", ar: "يتحدث إليك. العميل لا يسمعه." },
  barge: { en: "has joined this call. The customer hears them too.", ar: "انضم إلى هذه المكالمة. العميل يسمعه أيضًا." },
};
const PAUSED: Words = { en: "is on this call but hears nothing while the payment is taken.", ar: "في هذه المكالمة لكنه لا يسمع شيئًا أثناء الدفع." };

/** Tells the agent that a supervisor is on their call (ADR 0036), when the company tells its agents. */
export function MonitorNotice({ monitors }: { monitors: LiveMonitor[] }) {
  return (
    <div role="status" aria-live="polite">
      {monitors.map((m) => {
        const w = m.state === "paused" ? PAUSED : DOING[m.mode];
        return (
          <div key={m.id} data-testid="monitor-notice" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-info/30 bg-info/10 px-4 py-2 text-[13px]">
            <Ear className="h-4 w-4 shrink-0 text-info" aria-hidden />
            <span><b className="font-semibold" dir="auto">{m.supervisor_name}</b> {w.en}</span>
            <span lang="ar" dir="rtl" className="text-muted-fg sm:ml-auto"><bdi>{m.supervisor_name}</bdi> {w.ar}</span>
          </div>
        );
      })}
    </div>
  );
}
