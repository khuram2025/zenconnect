import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { AlertCircle, Download, Loader2, Pause, Play } from "lucide-react";
import { cn } from "@/lib/cn";
import { duration } from "@/lib/format";

const SPEEDS = [1, 1.25, 1.5, 2];

/**
 * Plays a call recording streamed from web-admin (/api/v1/tenants/{tid}/cdrs/{id}/recording).
 * The browser fetches it with the session cookie and byte ranges, so seeking works without
 * downloading the whole file. When the file can't play, the server's reason is shown.
 */
export interface PlayerHandle { seek: (seconds: number) => void }

export function RecordingPlayer({ src, fallbackSeconds, autoPlay, onTime, handle }: {
  src: string; fallbackSeconds?: number; autoPlay?: boolean;
  /** Called as playback moves (seconds), e.g. to highlight the transcript line being heard. */
  onTime?: (seconds: number) => void;
  /** Lets a transcript line jump the player to its time. */
  handle?: MutableRefObject<PlayerHandle | null>;
}) {
  const el = useRef<HTMLAudioElement>(null);
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pos, setPos] = useState(0);
  const [len, setLen] = useState(fallbackSeconds ?? 0);
  const [speed, setSpeed] = useState(1);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const a = el.current;
    if (!a) return;
    const onMeta = () => {
      if (Number.isFinite(a.duration)) setLen(a.duration);
      setLoading(false);
      if (autoPlay) a.play().catch(() => {});
    };
    const onErr = async () => {
      setLoading(false);
      setPlaying(false);
      try {
        const r = await fetch(src, { headers: { range: "bytes=0-0" }, credentials: "same-origin" });
        if (!r.ok) {
          const p = await r.json().catch(() => null);
          setError(p?.detail ?? p?.title ?? "This recording can't be played.");
          return;
        }
      } catch {
        /* fall through */
      }
      setError("Your browser could not play this recording.");
    };
    const onTime = () => {
      setPos(a.currentTime);
      onTimeRef.current?.(a.currentTime);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("error", onErr);
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("play", onPlay);
    a.addEventListener("pause", onPause);
    a.addEventListener("ended", onPause);
    return () => {
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("error", onErr);
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("play", onPlay);
      a.removeEventListener("pause", onPause);
      a.removeEventListener("ended", onPause);
    };
  }, [src, autoPlay]);

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      seek: (t) => {
        const a = el.current;
        if (!a) return;
        a.currentTime = Math.max(0, t);
        a.play().catch(() => {});
      },
    };
    return () => {
      handle.current = null;
    };
  }, [handle]);

  if (error) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2 text-[12.5px] text-muted-fg">
        <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
        {error}
      </div>
    );
  }

  const pct = len > 0 ? Math.min(100, (pos / len) * 100) : 0;
  const seek = (clientX: number, target: HTMLElement) => {
    const a = el.current;
    if (!a || !len) return;
    const r = target.getBoundingClientRect();
    a.currentTime = Math.max(0, Math.min(len, ((clientX - r.left) / r.width) * len));
  };

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2">
      <audio ref={el} src={src} preload="metadata" />
      <button
        type="button"
        aria-label={playing ? "Pause" : "Play"}
        disabled={loading}
        onClick={() => (playing ? el.current?.pause() : el.current?.play().catch(() => {}))}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-fg transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : playing ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
      </button>
      <span className="w-11 shrink-0 text-right font-mono text-[12px] tabular text-muted-fg">{duration(pos)}</span>
      <div
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(len)}
        aria-valuenow={Math.round(pos)}
        onClick={(e) => seek(e.clientX, e.currentTarget)}
        onKeyDown={(e) => {
          const a = el.current;
          if (!a) return;
          if (e.key === "ArrowRight") a.currentTime = Math.min(len, a.currentTime + 5);
          if (e.key === "ArrowLeft") a.currentTime = Math.max(0, a.currentTime - 5);
          if (e.key === " ") {
            e.preventDefault();
            if (playing) a.pause();
            else a.play().catch(() => {});
          }
        }}
        className="group relative h-6 min-w-0 flex-1 cursor-pointer outline-none"
      >
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted" />
        <div className="absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary" style={{ width: `${pct}%` }} />
        <div
          className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card bg-primary shadow-sm transition-transform group-hover:scale-110 group-focus-visible:ring-2 group-focus-visible:ring-primary/40"
          style={{ left: `${pct}%` }}
        />
      </div>
      <span className="w-11 shrink-0 font-mono text-[12px] tabular text-muted-fg">{duration(len)}</span>
      <button
        type="button"
        aria-label="Playback speed"
        onClick={() => {
          const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!;
          setSpeed(next);
          if (el.current) el.current.playbackRate = next;
        }}
        className={cn("w-12 shrink-0 rounded-md border border-border px-1.5 py-1 text-[11.5px] font-semibold tabular transition-colors hover:bg-muted", speed !== 1 && "border-primary/40 text-primary")}
      >
        {speed}×
      </button>
      <a href={`${src}?download=1`} aria-label="Download recording" className="shrink-0 rounded-md p-1.5 text-muted-fg transition-colors hover:bg-muted hover:text-fg">
        <Download className="h-4 w-4" />
      </a>
    </div>
  );
}
