import { Phone } from "lucide-react";
import { Card, CardHeader } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import type { Softphone } from "@/lib/softphone";
import { ConnectionProblem, StatusDot } from "@/components/phone/parts";
import { PhonePanel } from "@/components/phone/PhoneDock";

/**
 * Phone panel on the agent desktop: the same browser phone as the top bar (keypad, recent and
 * missed calls, in-call controls with DTMF, transfer and call quality), plus "ring my desk phone".
 */
export function PhoneCard({ tid, sp, now }: { tid: string; sp: Softphone; now: number }) {
  return (
    <Card className="shrink-0" data-testid="phone-card">
      <CardHeader
        title={<span className="inline-flex items-center gap-2"><Phone className="h-4 w-4 text-primary" />Phone</span>}
        description={<span className="inline-flex items-center gap-1.5 whitespace-nowrap"><StatusDot status={sp.enabled ? sp.status : "off"} />{sp.extension && <span className="font-mono text-[12px] text-muted-fg">· {sp.extension}</span>}</span>}
        action={
          <label className="flex items-center gap-2 text-[12px] text-muted-fg">
            Browser
            <Switch checked={sp.enabled} onCheckedChange={sp.setEnabled} />
          </label>
        }
      />
      <div className="space-y-3 px-5 pb-4 pt-3">
        <ConnectionProblem sp={sp} />
        <PhonePanel tid={tid} sp={sp} now={now} />
      </div>
    </Card>
  );
}
