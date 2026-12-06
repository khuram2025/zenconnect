import { useEffect, useRef, useState } from "react";
import { Video, X } from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { post } from "@/lib/api";
import { joinPath } from "@/lib/meetings";

interface Ring { meeting_id: string; code: string; title: string; kind: string; from_name: string | null; at: number }

/** A soft two-note chime every 2.5 s while an invitation rings (WebAudio, no files). */
function chime() {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const play = () => {
    if (!ctx) return;
    const t = ctx.currentTime;
    [659, 880].forEach((f, i) => {
      const o = ctx!.createOscillator();
      const g = ctx!.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.07, t + i * 0.18 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.18 + 0.5);
      o.connect(g).connect(ctx!.destination);
      o.start(t + i * 0.18);
      o.stop(t + i * 0.18 + 0.55);
    });
  };
  return {
    start() {
      try {
        ctx = new AudioContext();
        play();
        timer = setInterval(play, 2500);
      } catch {
        /* no audio */
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      void ctx?.close().catch(() => {});
      ctx = null;
    },
  };
}

/**
 * Rings when a colleague invites me into a meeting (Meet now with me, a video call, or "Add people").
 * One server-sent event stream per tab; the invitation rings for 45 seconds.
 */
export function MeetingRinger({ tid }: { tid: string }) {
  const [rings, setRings] = useState<Ring[]>([]);
  const tone = useRef<ReturnType<typeof chime> | null>(null);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const open = () => {
      es = new EventSource(`/api/v1/tenants/${tid}/me/meetings/stream`);
      es.addEventListener("ring", (e) => {
        const r = JSON.parse((e as MessageEvent).data) as Omit<Ring, "at">;
        setRings((x) => [...x.filter((y) => y.meeting_id !== r.meeting_id), { ...r, at: Date.now() }]);
        if (document.hidden && "Notification" in window && Notification.permission === "granted") {
          try {
            const n = new Notification(`${r.from_name ?? "Someone"} invites you to a meeting`, { body: r.title, tag: `zc-meet-${r.meeting_id}` });
            n.onclick = () => { window.focus(); n.close(); };
          } catch {
            /* unavailable */
          }
        }
      });
      es.addEventListener("ended", (e) => {
        const d = JSON.parse((e as MessageEvent).data) as { meeting_id?: string };
        setRings((x) => x.filter((y) => y.meeting_id !== d.meeting_id));
      });
      es.onerror = () => {
        es?.close();
        if (!closed) retry = setTimeout(open, 5000);
      };
    };
    open();
    return () => {
      closed = true;
      es?.close();
      if (retry) clearTimeout(retry);
    };
  }, [tid]);

  // Expire after 45 s; ring while any is showing.
  useEffect(() => {
    if (!rings.length) {
      tone.current?.stop();
      tone.current = null;
      return;
    }
    if (!tone.current) {
      tone.current = chime();
      tone.current.start();
    }
    const t = setInterval(() => setRings((x) => x.filter((r) => Date.now() - r.at < 45_000)), 1000);
    return () => clearInterval(t);
  }, [rings.length]);
  useEffect(() => () => tone.current?.stop(), []);

  const dismiss = (r: Ring, decline: boolean) => {
    setRings((x) => x.filter((y) => y.meeting_id !== r.meeting_id));
    if (decline) void post(`/tenants/${tid}/meetings/${r.meeting_id}/respond`, { response: "declined" }).catch(() => {});
  };

  if (!rings.length) return null;
  return (
    <div className="fixed bottom-5 right-5 z-[70] flex w-[340px] flex-col gap-2" role="alertdialog" aria-label="Meeting invitation">
      {rings.map((r) => (
        <div key={r.meeting_id} className="animate-slide-up overflow-hidden rounded-2xl bg-slate-900 text-white shadow-pop" data-testid="meeting-ring">
          <div className="flex items-center gap-3 p-4">
            <span className="animate-ring rounded-full"><Avatar name={r.from_name ?? "?"} size={44} /></span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14.5px] font-semibold">{r.from_name ?? "Someone"}</div>
              <div className="truncate text-[12.5px] text-white/70">{r.title.startsWith("Video call") ? "is video calling you" : `invites you to ${r.title}`}</div>
            </div>
            <button type="button" onClick={() => dismiss(r, false)} aria-label="Dismiss" className="rounded-full p-1 text-white/60 hover:bg-white/10"><X className="h-4 w-4" /></button>
          </div>
          <div className="grid grid-cols-2 gap-2 px-4 pb-4">
            <button type="button" onClick={() => dismiss(r, true)} className="h-10 rounded-full bg-rose-600 text-[13.5px] font-medium hover:bg-rose-500" data-testid="ring-decline">Decline</button>
            <button type="button" data-testid="ring-join" onClick={() => { dismiss(r, false); void post(`/tenants/${tid}/meetings/${r.meeting_id}/respond`, { response: "accepted" }).catch(() => {}); window.open(joinPath(r.code), "_blank"); }}
              className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-emerald-600 text-[13.5px] font-medium hover:bg-emerald-500"><Video className="h-4 w-4" />Join</button>
          </div>
        </div>
      ))}
    </div>
  );
}
