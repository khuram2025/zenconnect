import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Lock, Power } from "lucide-react";
import { errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { featuresKey, featuresPath, OFF_BY, useAiFeatures, type AiFeatures } from "@/lib/ai-features";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton } from "@/components/ui/misc";

/**
 * The AI off switches (ADR 0024) for a company (tid) or the whole site (no tid). Turning a feature off takes
 * effect within seconds and sends its work to people: calls to the AI agent's handover queue, chats to the
 * human queue, and so on. A switch set at a higher level (appliance or site) shows as locked.
 */
export function AiSwitches({ tid }: { tid?: string }) {
  const qc = useQueryClient();
  const q = useAiFeatures(tid);
  const save = useMutation({
    mutationFn: (off: string[]) => svc<AiFeatures>("ai-gateway", featuresPath(tid), { method: "PUT", body: { off } }),
    onSuccess: (d) => {
      qc.setQueryData(featuresKey(tid), d);
      toast.success("Saved. It takes effect within a few seconds.");
    },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (q.error || !q.data)
    return (
      <Card>
        <EmptyState icon={<AlertTriangle />} title="Couldn't load the AI switches"
          description="The AI gateway did not answer. While it is down, calls and chats already go to people." />
      </Card>
    );
  const d = q.data;
  // What this level has turned off itself (higher levels are shown, not saved here).
  const own = d.features.filter((f) => !f.enabled && f.off_by === (tid ? "company" : "site")).map((f) => f.id);
  const toggle = (id: string, on: boolean) => save.mutate(on ? own.filter((x) => x !== id) : [...own, id]);
  return (
    <div className="space-y-4">
      {d.switches_unavailable && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-[13px]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>The saved switches could not be read just now, so only the appliance's own settings apply.</div>
        </div>
      )}
      <Card className="divide-y divide-border">
        <div className="flex items-start gap-3 p-5">
          <Power className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div>
            <div className="text-[14px] font-medium">Turn AI features on or off</div>
            <p className="text-[13px] text-muted-fg">
              {tid ? "For this company only." : "For every company on this site."} When a feature is off, nothing is sent to an AI model
              for it and the work goes to people. Everything else keeps working.
            </p>
          </div>
        </div>
        {d.features.map((f) => {
          const locked = !f.enabled && f.off_by !== (tid ? "company" : "site");
          return (
            <div key={f.id} className="flex items-center justify-between gap-4 p-5">
              <div className="min-w-0">
                <label htmlFor={`ai-sw-${f.id}`} className="flex flex-wrap items-center gap-2 text-[13.5px] font-medium">
                  {f.label}
                  {!f.enabled && <Badge tone={locked ? "warning" : "neutral"}>{locked && <Lock className="h-3 w-3" />}{f.off_by ? OFF_BY[f.off_by] : "Off"}</Badge>}
                </label>
                <p className="text-[12.5px] text-muted-fg">When off: {f.when_off}</p>
              </div>
              <Switch id={`ai-sw-${f.id}`} checked={f.enabled} disabled={!d.can_edit || locked || save.isPending}
                onCheckedChange={(on) => toggle(f.id, on)} />
            </div>
          );
        })}
      </Card>
      {!d.can_edit && <p className="text-[12.5px] text-muted-fg">Only admins can change these switches.</p>}
    </div>
  );
}
