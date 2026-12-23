import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Circle, Pause, Play, Square } from "lucide-react";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { svc, useServiceAvailable } from "@/lib/svc";
import { useScreen } from "@/lib/screen";
import type { CallRecordingState } from "@/lib/quality";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";

/**
 * Recording indicator and controls for the agent's live call (services/recordings).
 * Shows only the actions the tenant's policy allows this user. Pause holds the recordings only; for card details
 * agents use "Take a payment" (PaymentPause.tsx), which also hides the call from live transcription, AI and supervisors.
 */
export function RecordingControls({ tid, callId }: { tid: string; callId: string }) {
  const up = useServiceAvailable("recordings");
  const qc = useQueryClient();
  const key = ["rec-call", tid, callId];
  const q = useQuery({
    queryKey: key,
    enabled: up,
    retry: false,
    refetchInterval: 5000,
    queryFn: () => svc<CallRecordingState>("recordings", `tenants/${tid}/calls/${callId}/recording`),
  });
  const screen = useScreen();
  const act = useMutation({
    mutationFn: async (action: "start" | "pause" | "resume" | "stop") => {
      // The screen stops with the click, not when the server has answered.
      const release = action === "pause" || action === "stop" ? screen?.hold() : undefined;
      try {
        return await svc("recordings", `tenants/${tid}/calls/${callId}/recording`, { method: "POST", body: { action } });
      } finally {
        release?.();
      }
    },
    onSuccess: (_, action) => {
      toast.success(action === "pause" ? "Recording paused. For card details, use Take a payment." : action === "resume" ? "Recording resumed." : action === "stop" ? "Recording stopped." : "Recording started.");
      qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const s = q.data;
  if (!up || !s || !s.live) return null;
  const c = s.controls;
  return (
    <div className="flex items-center gap-1.5">
      <span
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] font-medium",
          s.payment ? "bg-warning/10 text-warning" : s.state === "recording" ? "bg-danger/10 text-danger" : s.state === "paused" ? "bg-warning/10 text-warning" : "bg-muted text-muted-fg",
        )}
        aria-live="polite"
      >
        <Circle className={cn("h-2.5 w-2.5", s.state === "recording" && !s.payment && "animate-pulse fill-current")} />
        {s.payment ? "Paused for a payment" : s.state === "recording" ? "Recording" : s.state === "paused" ? "Recording paused" : s.state === "stopped" ? "Recording stopped" : "Not recording"}
      </span>
      {c.start && <Tip label="Start recording"><Button size="iconSm" variant="ghost" aria-label="Start recording" loading={act.isPending} onClick={() => act.mutate("start")}><Circle className="h-4 w-4 text-danger" /></Button></Tip>}
      {c.pause && <Tip label='Pause the recording. For card details use "Take a payment"'><Button size="iconSm" variant="ghost" aria-label="Pause recording" loading={act.isPending} onClick={() => act.mutate("pause")}><Pause className="h-4 w-4" /></Button></Tip>}
      {c.resume && !s.payment && <Tip label="Resume recording"><Button size="iconSm" variant="ghost" aria-label="Resume recording" loading={act.isPending} onClick={() => act.mutate("resume")}><Play className="h-4 w-4" /></Button></Tip>}
      {c.stop && <Tip label="Stop recording for the rest of the call"><Button size="iconSm" variant="ghost" aria-label="Stop recording" loading={act.isPending} onClick={() => act.mutate("stop")}><Square className="h-4 w-4" /></Button></Tip>}
    </div>
  );
}
