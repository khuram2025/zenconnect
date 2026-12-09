import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Maximize2, Mic, MicOff, Minimize2, MonitorUp, Pause, PhoneOff, Play, Users, Video, VideoOff } from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { duration, phone } from "@/lib/format";
import { useNow } from "@/lib/live";
import { usePhone } from "@/lib/phone";
import { api, errorText } from "@/lib/api";
import { useMeetNow } from "@/lib/meetings";
import type { Softphone } from "@/lib/softphone";

/** Attaches a stream to a <video> element (muted: call audio plays through the phone's own element). */
function StreamVideo({ stream, mirror, className, testid }: { stream: MediaStream; mirror?: boolean; className?: string; testid?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.srcObject = stream;
    v.play().catch(() => {});
    return () => {
      v.srcObject = null;
    };
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted data-testid={testid} className={cn("h-full w-full bg-black object-cover", mirror && "-scale-x-100", className)} />;
}

/** Camera on/off for a live call, with the reason when the camera can't open. */
export async function toggleCamera(sp: Softphone) {
  const on = !sp.call?.video.local;
  try {
    await sp.setCamera(on);
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    toast.error(
      name === "NotAllowedError" ? "Camera blocked. Allow it in the browser's site settings."
        : name === "NotFoundError" ? "No camera found."
        : name === "NotReadableError" ? "The camera is in use by another app."
        : errorText(e),
    );
  }
}

/** Moves a phone call into a meeting (so more people can join): rings the other person, then hangs up. */
export function useMoveToMeeting(tid: string | undefined) {
  const meetNow = useMeetNow(tid ?? "");
  return async (sp: Softphone) => {
    const c = sp.call;
    if (!tid || !c) return;
    let userId: string | null = null;
    try {
      const d = await api<{ items: Array<{ extension: string | null; user_id: string | null }> }>(`/tenants/${tid}/directory?q=${encodeURIComponent(c.peer)}&limit=5`);
      userId = d.items.find((i) => i.extension === c.peer)?.user_id ?? null;
    } catch {
      /* not a colleague */
    }
    const m = await meetNow({ userIds: userId ? [userId] : [], title: `Call with ${c.peerName ?? phone(c.peer)}` });
    if (!m) return;
    if (!userId) toast.message("Meeting started", { description: `${c.peerName ?? phone(c.peer)} has no web account, so share the meeting link with them.` });
    sp.hangup();
  };
}

/**
 * Floating video window for a one-to-one phone call with video (SIP video through the phone system).
 * Shows on every page while video flows either way; expands to fill the window.
 */
export function VideoCallWindow({ tid }: { tid: string | undefined }) {
  const { phone: sp } = usePhone();
  const now = useNow();
  const [big, setBig] = useState(false);
  const [busy, setBusy] = useState(false);
  const moveToMeeting = useMoveToMeeting(tid);
  const c = sp?.call;
  if (!sp || !c || c.state !== "talking" || !(c.video.local || c.video.remote)) return null;
  const name = c.peerName ?? phone(c.peer);
  const remote = sp.media.remote;
  const local = sp.media.local;

  const run = (f: () => Promise<void>) => async () => {
    if (busy) return;
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="region"
      aria-label={`Video call with ${name}`}
      data-testid="video-call"
      data-remote={c.video.remote ? "on" : "off"}
      data-local={c.video.local ? "on" : "off"}
      className={cn(
        "group fixed z-[55] overflow-hidden bg-neutral-950 text-white shadow-pop animate-slide-up",
        big ? "inset-3 rounded-2xl sm:inset-6" : "bottom-4 right-4 aspect-video w-[400px] max-w-[calc(100vw-32px)] rounded-2xl",
      )}
    >
      {remote ? (
        <StreamVideo stream={remote} testid="video-remote" className={cn(big && "object-contain")} />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2">
          <Avatar name={name} size={big ? 96 : 56} />
          <div className="text-[13px] text-white/70">{name}'s camera is off</div>
        </div>
      )}

      {local && (
        <div className={cn("absolute right-3 top-3 overflow-hidden rounded-lg border border-white/20 shadow-lg", big ? "w-56" : "w-28", "aspect-video")}>
          <StreamVideo stream={local} mirror={!c.video.screen} testid="video-local" />
        </div>
      )}

      <div className="pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/60 to-transparent px-3 py-2">
        <div className="truncate text-[13px] font-semibold">{name}</div>
        <div className="font-mono text-[11.5px] tabular text-white/70">{c.held ? "On hold · " : ""}{duration((now - (c.answeredAt ?? now)) / 1000)}</div>
      </div>

      {c.video.remote && !c.video.local && !c.video.screen && (
        <button
          type="button"
          onClick={run(() => toggleCamera(sp))}
          data-testid="video-turn-on"
          className="absolute left-1/2 top-12 -translate-x-1/2 rounded-full bg-white/90 px-3 py-1.5 text-[12.5px] font-medium text-neutral-900 shadow hover:bg-white"
        >
          <Video className="mr-1 inline h-3.5 w-3.5" />Turn on your camera
        </button>
      )}

      <div className={cn(
        "absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-3 pb-3 pt-8 transition-opacity",
        !big && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
      )}>
        <RoundButton label={c.muted ? "Unmute" : "Mute"} active={c.muted} onClick={sp.toggleMute}>{c.muted ? <MicOff /> : <Mic />}</RoundButton>
        <RoundButton label={c.video.local && !c.video.screen ? "Turn camera off" : "Turn camera on"} active={!c.video.local || c.video.screen} onClick={run(() => toggleCamera(sp))} testid="video-cam">
          {c.video.local && !c.video.screen ? <Video /> : <VideoOff />}
        </RoundButton>
        {"getDisplayMedia" in (navigator.mediaDevices ?? {}) && (
          <RoundButton label={c.video.screen ? "Stop sharing" : "Share screen"} active={c.video.screen} onClick={run(async () => {
            try {
              await sp.shareScreen(!c.video.screen);
            } catch (e) {
              if ((e as { name?: string })?.name !== "NotAllowedError") toast.error(errorText(e));
            }
          })}><MonitorUp /></RoundButton>
        )}
        <RoundButton label={c.held ? "Resume" : "Hold"} active={c.held} onClick={sp.toggleHold}>{c.held ? <Play /> : <Pause />}</RoundButton>
        {tid && <RoundButton label="Move to a meeting (add people)" onClick={run(() => moveToMeeting(sp))}><Users /></RoundButton>}
        <RoundButton label={big ? "Smaller" : "Bigger"} onClick={() => setBig((b) => !b)}>{big ? <Minimize2 /> : <Maximize2 />}</RoundButton>
        <RoundButton label="End call" danger onClick={sp.hangup} testid="video-hangup"><PhoneOff /></RoundButton>
      </div>
    </div>
  );
}

function RoundButton({ label, active, danger, onClick, children, testid }: { label: string; active?: boolean; danger?: boolean; onClick: () => void; children: React.ReactNode; testid?: string }) {
  return (
    <Tip label={label} side="top">
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        data-testid={testid}
        className={cn(
          "flex h-10 w-10 items-center justify-center rounded-full transition-colors [&_svg]:h-[18px] [&_svg]:w-[18px]",
          danger ? "bg-red-600 hover:bg-red-500" : active ? "bg-white text-neutral-900 hover:bg-white/90" : "bg-white/15 hover:bg-white/25",
        )}
      >
        {children}
      </button>
    </Tip>
  );
}
