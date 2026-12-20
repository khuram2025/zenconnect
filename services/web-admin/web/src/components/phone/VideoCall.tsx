import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Maximize2, Minimize2, MonitorUp } from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { phone } from "@/lib/format";
import { api, errorText } from "@/lib/api";
import { useMeetNow } from "@/lib/meetings";
import type { Softphone } from "@/lib/softphone";

/** Attaches a stream to a <video> element (muted: call audio plays through the phone's own element). */
function StreamVideo({ stream, mirror, className, testid }: { stream: MediaStream; mirror?: boolean; className?: string; testid?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing,setPlaying]=useState<MediaStream|null>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.srcObject = stream;
    v.play().catch(() => {});
    return () => {
      v.srcObject = null;
    };
  }, [stream]);
  return <><video ref={ref} onPlaying={()=>setPlaying(stream)} autoPlay playsInline muted data-testid={testid} className={cn("h-full w-full bg-black object-cover", mirror && "-scale-x-100", className)} />
    {playing!==stream && testid==="video-remote" && <div role="status" className="absolute inset-0 grid place-items-center bg-slate-950 text-sm text-white">Connecting video…</div>}
  </>;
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
    if (!tid || !c || !window.confirm("Start a meeting and end this call? Your colleague will receive an invitation if they have a web account.")) return;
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

export function VideoStage({sp}:{sp:Softphone}) {
  const [big,setBig]=useState(false);
  const [busy,setBusy]=useState(false);
  const c=sp.call!;
  const {remote,local}=sp.media;
  async function share() {
    setBusy(true);
    try { await sp.shareScreen(!c.video.screen); }
    catch(e){ toast.error(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div data-testid="video-call" data-expanded={big} data-remote={c.video.remote?"on":"off"} data-local={c.video.local?"on":"off"}>
    <div className="zc-video-frame relative aspect-video overflow-hidden rounded-xl bg-slate-950 text-white">
      {remote && c.video.remote ? <StreamVideo stream={remote} testid="video-remote" className="object-contain"/> :
        <div className="grid h-full place-content-center justify-items-center gap-2 text-sm"><Avatar name={c.peerName||phone(c.peer)} size={44}/>Remote camera is off</div>}
      {local && c.video.local && <div className="absolute right-2 top-2 aspect-video w-1/4 overflow-hidden rounded-lg border border-white/40 shadow-lg">
        <StreamVideo stream={local} mirror={!c.video.screen} testid="video-local"/>
      </div>}
      <button className="absolute bottom-2 right-2 grid h-10 w-10 place-items-center rounded-full bg-black/70" type="button" aria-label={big?"Shrink video":"Expand video"} onClick={()=>setBig(!big)}>
        {big?<Minimize2 size={18}/>:<Maximize2 size={18}/>}
      </button>
      {(c.video.screen || !!navigator.mediaDevices?.getDisplayMedia) && <button type="button" disabled={busy} onClick={share}
        className={cn("absolute bottom-2 left-2 flex h-10 items-center gap-2 rounded-full px-3 text-xs font-semibold",c.video.screen?"bg-red-600":"bg-black/70")}>
        <MonitorUp size={16}/>{c.video.screen?"Stop sharing":"Share screen"}
      </button>}
    </div>
  </div>;
}
