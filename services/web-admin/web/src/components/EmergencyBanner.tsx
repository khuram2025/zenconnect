import { Siren } from "lucide-react";
import type { Alert } from "@/lib/live";
import { time } from "@/lib/format";

/** Emergency calls of the last half hour, for the people who watch the floor. */
export function EmergencyBanner({ alerts }: { alerts: Alert[] }) {
  if (!alerts.length) return null;
  return (
    <div role="alert" data-testid="emergency-banner" className="flex items-start gap-3 rounded-[12px] border border-danger/40 bg-danger/10 px-4 py-3 text-[13.5px]">
      <Siren className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden />
      <ul className="min-w-0 flex-1 space-y-0.5">
        {alerts.map((a) => <li key={a.id}><b className="font-semibold">{a.message}</b> <span className="text-muted-fg">at {time(a.at)}</span></li>)}
      </ul>
    </div>
  );
}
