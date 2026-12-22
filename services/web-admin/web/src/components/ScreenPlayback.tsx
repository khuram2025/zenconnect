import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Maximize2, MonitorPlay, Trash2 } from "lucide-react";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { ScreenCall, ScreenPart } from "@/lib/quality";
import { gapReason, partAfter, partAt, people, personAt, spans, wallTime } from "@/lib/screen-timeline";
import { rolesIn, useMe } from "@/lib/session";
import { svc, useServiceAvailable } from "@/lib/svc";
import { displayZone } from "@/lib/zone";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

/**
 * The agent's screen next to the call recording (docs/adr/0169). The call's player is the clock: play, pause,
 * speed and jumps there move the picture here. Shows nothing for calls without a screen recording.
 */
export function ScreenPlayback({ tid, callId, audioMs, totalMs, playing, rate, onSeek }: {
  tid: string; callId: string;
  /** Position in the call recording's file; negative before it starts. */
  audioMs: number; totalMs: number; playing: boolean; rate: number; onSeek: (audioMs: number) => void;
}) {
  const { data: me } = useMe();
  const may = me?.user.recording_playback_allowed !== false;
  const up = useServiceAvailable("recordings");
  const q = useQuery({
    queryKey: ["screen-call", tid, callId],
    enabled: up && may,
    retry: false,
    queryFn: () => svc<ScreenCall>("recordings", `tenants/${tid}/screen-recordings/${callId}`),
  });
  if (!q.data?.parts.length) return null;
  return <Screen {...{ tid, callId, audioMs, totalMs, playing, rate, onSeek }} call={q.data} admin={rolesIn(me).has("tenant_admin")} />;
}

const partUrl = (tid: string, callId: string, p: ScreenPart) => `/api/v1/svc/recordings/tenants/${tid}/screen-recordings/${callId}/parts/${p.id}`;

/** Loads parts as they are needed and keeps the last few. The first one writes a line in the audit log. */
function usePart(tid: string, callId: string) {
  const cache = useRef(new Map<string, { url: string | null; error: string | null }>());
  const [, redraw] = useState(0);
  useEffect(() => {
    const m = cache.current;
    return () => { for (const x of m.values()) if (x.url) URL.revokeObjectURL(x.url); m.clear(); };
  }, [tid, callId]);
  const load = (p: ScreenPart | undefined) => {
    const m = cache.current;
    if (!p || m.has(p.id)) return;
    const entry: { url: string | null; error: string | null } = { url: null, error: null };
    m.set(p.id, entry);
    void fetch(partUrl(tid, callId, p), { credentials: "same-origin" }).then(async (r) => {
      if (!r.ok) {
        const e = await r.json().catch(() => null) as { detail?: string; title?: string } | null;
        throw new Error(e?.detail || e?.title || "This part can't be played.");
      }
      const blob = await r.blob();
      if (m.get(p.id) !== entry) return;
      entry.url = URL.createObjectURL(blob);
    }).catch((e: Error) => { entry.error = e.message; }).finally(() => redraw((n) => n + 1));
    for (const [id, x] of m) {
      if (m.size <= 6) break;
      if (x.url) URL.revokeObjectURL(x.url);
      m.delete(id);
    }
  };
  return { load, get: (p: ScreenPart | undefined) => (p ? cache.current.get(p.id) : undefined) };
}

function Screen({ tid, callId, audioMs, totalMs, playing, rate, onSeek, call, admin }: Parameters<typeof ScreenPlayback>[0] & { call: ScreenCall; admin: boolean }) {
  const list = useMemo(() => people(call.parts), [call.parts]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const qc = useQueryClient();
  const wall = wallTime(call, audioMs);
  const who = personAt(list, wall, chosen);
  const part = audioMs >= 0 && who ? partAt(who.parts, wall) : undefined;
  const parts = usePart(tid, callId);
  const loaded = parts.get(part);
  const offset = part ? (wall - Date.parse(part.started_at)) / 1000 : 0;
  const total = Math.max(totalMs, 1);
  const strip = useMemo(() => (who ? spans(call, who.parts, total) : []), [call, who, total]);

  useEffect(() => { if (playing) setShown(true); }, [playing]);
  useEffect(() => {
    if (!shown || !who) return;
    parts.load(part);
    if (playing) parts.load(partAfter(who.parts, wall));
  });

  // Follow the clock. Small differences are left alone: a jump shows, a third of a second does not.
  useEffect(() => {
    const v = video.current;
    if (!v || !loaded?.url) return;
    const follow = () => {
      if (Math.abs(v.currentTime - offset) > 0.35) v.currentTime = offset;
      v.playbackRate = rate;
      if (playing && v.paused) void v.play().catch(() => undefined);
      if (!playing && !v.paused) v.pause();
    };
    if (v.readyState >= 1) { follow(); return; }
    v.addEventListener("loadedmetadata", follow, { once: true });
    return () => v.removeEventListener("loadedmetadata", follow);
  }, [loaded?.url, offset, playing, rate]);

  const remove = useMutation({
    mutationFn: () => svc("recordings", `tenants/${tid}/screen-recordings/${callId}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Screen recording deleted. The call recording stays."); setAsking(false); void qc.invalidateQueries({ queryKey: ["screen-call", tid, callId] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const kept = call.legal_hold ? "On legal hold" : call.delete_after
    ? `Deleted after ${new Date(call.delete_after).toLocaleDateString("en-GB", { timeZone: displayZone(), day: "numeric", month: "short", year: "numeric" })}`
    : "Kept as long as the call recording";

  return (
    <section className="rounded-lg border border-border bg-card p-3" aria-label="Screen recording" data-testid="screen-playback">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[12.5px]">
        <MonitorPlay className="h-4 w-4 text-muted-fg" aria-hidden />
        <span className="font-medium">Screen</span>
        {list.length > 1 ? (
          <div role="radiogroup" aria-label="Whose screen" className="inline-flex rounded-lg bg-muted p-0.5">
            {list.map((p) => (
              <button key={p.userId} type="button" role="radio" aria-checked={p === who} onClick={() => setChosen(p.userId)}
                className={cn("rounded-md px-2 py-0.5 text-[11.5px] font-medium", p === who ? "bg-card text-fg shadow-[var(--shadow-segment)]" : "text-muted-fg hover:text-fg")}>{p.name}</button>
            ))}
          </div>
        ) : <span className="text-muted-fg">{who?.name}</span>}
        <span className="ml-auto text-[11.5px] text-muted-fg" data-testid="screen-kept">{kept}</span>
        <Button size="iconSm" variant="ghost" aria-label="Full screen" title="Full screen" onClick={() => void box.current?.requestFullscreen?.()}><Maximize2 className="h-4 w-4" /></Button>
        {admin && !call.legal_hold && <Button size="iconSm" variant="ghost" aria-label="Delete screen recording" title="Delete screen recording" onClick={() => setAsking(true)}><Trash2 className="h-4 w-4" /></Button>}
      </div>
      <div ref={box} className="relative flex aspect-video items-center justify-center overflow-hidden rounded-md bg-slate-950 text-center text-[13px] text-slate-300">
        {shown && part && loaded?.url && (
          <video key={part.id} ref={video} src={loaded.url} muted playsInline preload="auto" className="h-full w-full object-contain" data-testid="screen-video" data-part={part.id} />
        )}
        {!shown ? (
          <button type="button" onClick={() => setShown(true)} className="rounded-lg bg-white/10 px-4 py-2 font-medium text-white hover:bg-white/20">Show the screen</button>
        ) : !part ? (
          <p className="px-6" data-testid="screen-gap">{gapReason(call.pauses, wall)}</p>
        ) : loaded?.error ? (
          <p role="alert" className="px-6">{loaded.error}</p>
        ) : !loaded?.url && <Loader2 className="h-6 w-6 animate-spin" aria-label="Loading the screen" />}
      </div>
      <div className="relative mt-2 h-2.5 cursor-pointer overflow-hidden rounded-full bg-muted" aria-hidden
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const x = (e.clientX - r.left) / r.width;
          onSeek((getComputedStyle(e.currentTarget).direction === "rtl" ? 1 - x : x) * total);
        }}>
        {strip.map((s, i) => (
          <span key={i} className={cn("absolute inset-y-0", s.kind === "screen" ? "bg-primary/60" : s.kind === "payment" ? "bg-warning" : "bg-muted-fg/50")}
            style={{ insetInlineStart: `${(s.from / total) * 100}%`, width: `${((s.to - s.from) / total) * 100}%` }} />
        ))}
        <span className="absolute inset-y-0 w-0.5 bg-fg" style={{ insetInlineStart: `${Math.max(0, Math.min(100, (audioMs / total) * 100))}%` }} />
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 text-[11px] text-muted-fg">
        <Key cls="bg-primary/60">Screen recorded</Key>
        {strip.some((s) => s.kind === "payment") && <Key cls="bg-warning">Payment, not recorded</Key>}
        {strip.some((s) => s.kind === "agent" || s.kind === "stopped") && <Key cls="bg-muted-fg/50">Paused, not recorded</Key>}
      </div>
      <Dialog open={asking} onOpenChange={setAsking} title="Delete the screen recording of this call?" description="This cannot be undone. The call recording and its transcript stay."
        footer={<><Button variant="secondary" onClick={() => setAsking(false)}>Keep it</Button><Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>Delete</Button></>} />
    </section>
  );
}

const Key = ({ cls, children }: { cls: string; children: string }) => (
  <span className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-3.5 rounded-sm", cls)} aria-hidden />{children}</span>
);
