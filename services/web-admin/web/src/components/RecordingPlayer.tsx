import { useMe } from "@/lib/session";
import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Download, Loader2, Pause, Play, RotateCcw, RotateCw } from "lucide-react";
import { cn } from "@/lib/cn";
import { duration } from "@/lib/format";
import { api } from "@/lib/api";
import { laneTotals, peaksUrl, type Lane, type Marker, type WaveformPeaks } from "@/lib/recordingLibrary";

export type { Lane, Marker } from "@/lib/recordingLibrary";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

/**
 * Plays a call recording streamed from web-admin (/api/v1/tenants/{tid}/cdrs/{id}/recording).
 * The browser fetches it with the session cookie and byte ranges, so seeking works without
 * downloading the whole file. When the file can't play, the server's reason is shown.
 *
 * Over the seek bar: the recording's waveform per channel (from {src}/peaks, stereo files show the
 * customer above and the agent below), who spoke when (`lanes`, e.g. from the transcript) and pins for
 * moments worth hearing (`markers`). When the audio file is missing the timeline still works: moving
 * along it reports the time through onTime, so a transcript can follow without sound.
 *
 * Keyboard (with focus anywhere in the player): Space or K play/pause, ←/→ 5 s, J/L 10 s, Home/End.
 */
export interface PlayerHandle { seek: (seconds: number) => void }

type PlayerProps = {
  src: string; fallbackSeconds?: number; autoPlay?: boolean;
  /** Called as playback moves (seconds), e.g. to highlight the transcript line being heard. */
  onTime?: (seconds: number) => void;
  /** Called when playback starts, stops or changes speed, and with the length once known. */
  onState?: (s: { playing: boolean; rate: number; seconds: number }) => void;
  /** Lets a transcript line jump the player to its time. */
  handle?: MutableRefObject<PlayerHandle | null>;
  /** Who spoke when, drawn as a timeline under the waveform. */
  lanes?: Lane[];
  /** Moments to jump to (tracker hits, notes, quality evidence). */
  markers?: Marker[];
  /** Waveform source; defaults to {src}/peaks for console recordings, false to leave it out. */
  peaksSrc?: string | false;
  /** Hide the download button (e.g. for people who may listen but not keep a copy). */
  noDownload?: boolean;
};

export function RecordingPlayer(props: PlayerProps) {
  const { data: me } = useMe();
  if (!me) return null;
  if (me.user.recording_playback_allowed === false) {
    return <p className="text-sm text-muted-fg">Recording playback is disabled for your account.</p>;
  }
  return <AuthorizedPlayer {...props} />;
}

const LANE_ROWS: Array<{ key: Lane["speaker"][]; label: string; cls: string }> = [
  { key: ["customer"], label: "Customer", cls: "bg-teal-500 dark:bg-teal-400" },
  { key: ["agent", "ai"], label: "Agent", cls: "bg-primary" },
];
const MARK_TONE: Record<NonNullable<Marker["tone"]>, string> = {
  info: "bg-info", success: "bg-success", warning: "bg-warning", danger: "bg-danger", ai: "bg-ai", neutral: "bg-muted-fg",
};

function AuthorizedPlayer({ src, fallbackSeconds, autoPlay, onTime, onState, handle, lanes, markers, peaksSrc, noDownload }: PlayerProps) {
  const el = useRef<HTMLAudioElement>(null);
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const [blocked, setBlocked] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pos, setPos] = useState(0);
  const [len, setLen] = useState(fallbackSeconds ?? 0);
  const [speed, setSpeed] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const audioOk = !error;

  const wave = peaksSrc === false ? undefined : peaksSrc ?? peaksUrl(src);
  const peaks = useQuery({
    queryKey: ["recording-peaks", wave],
    enabled: !!wave && !error,
    retry: false,
    staleTime: Infinity,
    queryFn: () => api<WaveformPeaks>(wave!.replace(/^\/api\/v1/, "")),
  });

  // Length: the file's, else the CDR's, else the end of the last thing said.
  const laneEnd = useMemo(() => Math.max(0, ...(lanes ?? []).map((l) => l.end_ms / 1000)), [lanes]);
  const total = len > 0 ? len : peaks.data?.duration_sec || laneEnd;

  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  useEffect(() => { onStateRef.current?.({ playing, rate: speed, seconds: total }); }, [playing, speed, total]);

  const report = (s: number) => {
    setPos(s);
    onTimeRef.current?.(s);
  };

  useEffect(() => {
    const a = el.current;
    if (!a) return;
    setError(null);
    setLoading(true);
    const onMeta = () => {
      if (Number.isFinite(a.duration)) setLen(a.duration);
      setLoading(false);
      if (autoPlay) a.play().catch(() => { if (a.paused) setBlocked(true); });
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
    const onTimeUpdate = () => report(a.currentTime);
    const onPlay = () => { setPlaying(true); setBlocked(false); };
    const onPause = () => setPlaying(false);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("error", onErr);
    a.addEventListener("timeupdate", onTimeUpdate);
    a.addEventListener("play", onPlay);
    a.addEventListener("pause", onPause);
    a.addEventListener("ended", onPause);
    if (a.readyState >= 1) onMeta();
    return () => {
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("error", onErr);
      a.removeEventListener("timeupdate", onTimeUpdate);
      a.removeEventListener("play", onPlay);
      a.removeEventListener("pause", onPause);
      a.removeEventListener("ended", onPause);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, autoPlay]);

  const seekTo = (t: number, play = true) => {
    const s = Math.max(0, total ? Math.min(total, t) : t);
    const a = el.current;
    if (a && audioOk && !loading) {
      a.currentTime = s;
      if (play) a.play().catch(() => { if (a.paused) setBlocked(true); });
    } else {
      // No audio: move along the timeline anyway, so the transcript follows.
      report(s);
    }
  };
  const seekRef = useRef(seekTo);
  seekRef.current = seekTo;

  useEffect(() => {
    if (!handle) return;
    handle.current = { seek: (t) => seekRef.current(t) };
    return () => { handle.current = null; };
  }, [handle]);

  const toggle = () => {
    const a = el.current;
    if (!a || !audioOk) return;
    if (playing) a.pause();
    else a.play().catch(() => { if (a.paused) setBlocked(true); });
  };
  const nudge = (d: number) => seekTo((audioOk && el.current ? el.current.currentTime : pos) + d, false);

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input,textarea,select")) return;
    const k = e.key.toLowerCase();
    if (k === " " || k === "k") { e.preventDefault(); toggle(); }
    else if (k === "arrowright") { e.preventDefault(); nudge(5); }
    else if (k === "arrowleft") { e.preventDefault(); nudge(-5); }
    else if (k === "l") { e.preventDefault(); nudge(10); }
    else if (k === "j") { e.preventDefault(); nudge(-10); }
    else if (k === "home") { e.preventDefault(); seekTo(0, false); }
    else if (k === "end") { e.preventDefault(); seekTo(total, false); }
  };

  const pct = total > 0 ? Math.min(100, (pos / total) * 100) : 0;
  const at = (clientX: number, target: HTMLElement) => {
    const r = target.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * total;
  };
  const totals = useMemo(() => laneTotals(lanes ?? []), [lanes]);
  const hasLanes = (lanes?.length ?? 0) > 0;
  const p = peaks.data && peaks.data.peaks.length > 0 ? peaks.data : undefined;

  return (
    <div className="rounded-lg border border-border bg-card px-3 py-3" onKeyDown={onKey} data-testid="recording-player">
      <audio ref={el} src={src} preload="metadata" />
      {blocked && <p role="status" className="mb-2 text-xs text-warning">Playback paused by the browser. Press Play.</p>}
      {error && (
        <p role="status" className="mb-2 flex items-start gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-[12.5px] text-fg">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <span>{error}{hasLanes ? " You can still move along the timeline to follow the transcript." : ""}</span>
        </p>
      )}
      <div className="flex items-center gap-1.5 sm:gap-2">
        <button
          type="button"
          aria-label={playing ? "Pause" : "Play"}
          disabled={loading || !audioOk}
          onClick={toggle}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-fg transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {loading && audioOk ? <Loader2 className="h-4 w-4 animate-spin" /> : playing ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
        </button>
        <button type="button" aria-label="Back 10 seconds" title="Back 10 s (J)" onClick={() => nudge(-10)}
          className="rounded-md p-1.5 text-muted-fg transition-colors hover:bg-muted hover:text-fg"><RotateCcw className="h-4 w-4" /></button>
        <button type="button" aria-label="Forward 10 seconds" title="Forward 10 s (L)" onClick={() => nudge(10)}
          className="rounded-md p-1.5 text-muted-fg transition-colors hover:bg-muted hover:text-fg"><RotateCw className="h-4 w-4" /></button>
        <span className="font-mono text-[12px] tabular text-muted-fg" aria-live="off">
          <span className="text-fg">{duration(pos)}</span> / {duration(total)}
        </span>
        <span className="ml-auto" />
        <button
          type="button"
          aria-label={`Playback speed ${speed}×`}
          title="Playback speed"
          disabled={!audioOk}
          onClick={() => {
            const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!;
            setSpeed(next);
            if (el.current) el.current.playbackRate = next;
          }}
          className={cn("w-12 shrink-0 rounded-md border border-border px-1.5 py-1 text-[11.5px] font-semibold tabular transition-colors hover:bg-muted disabled:opacity-50", speed !== 1 && "border-primary/40 text-primary")}
        >
          {speed}×
        </button>
        {!noDownload && audioOk && (
          <a href={`${src}?download=1`} aria-label="Download recording" title="Download (audited)" className="shrink-0 rounded-md p-1.5 text-muted-fg transition-colors hover:bg-muted hover:text-fg">
            <Download className="h-4 w-4" />
          </a>
        )}
      </div>

      <div className="mt-2 flex gap-2">
        {hasLanes && total > 0 && (
          <div className="w-[60px] shrink-0 text-[10.5px] font-medium text-muted-fg" aria-hidden>
            {(markers?.length ?? 0) > 0 && <div className="h-4" />}
            <div className={p ? "h-14" : "h-6"} />
            <div className="mt-1.5 space-y-1">{LANE_ROWS.map((r) => <div key={r.label} className="h-2 leading-[8px]">{r.label}</div>)}</div>
          </div>
        )}
        <div className="min-w-0 flex-1">
          {/* Pins above the timeline */}
          {(markers?.length ?? 0) > 0 && total > 0 && (
            <div className="relative h-4" role="group" aria-label="Moments">
              {markers!.map((m, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => seekTo(m.at_ms / 1000)}
                  title={`${m.label} · ${duration(m.at_ms / 1000)}`}
                  aria-label={`${m.label} at ${duration(m.at_ms / 1000)}`}
                  className="group absolute top-0 -translate-x-1/2 p-0.5"
                  style={{ left: `${Math.min(100, (m.at_ms / 1000 / total) * 100)}%` }}
                >
                  <span className={cn("block h-2.5 w-2.5 rotate-45 rounded-[2px] ring-2 ring-card transition-transform group-hover:scale-125", MARK_TONE[m.tone ?? "warning"])} />
                </button>
              ))}
            </div>
          )}
          <div
            role="slider"
            tabIndex={0}
            aria-label="Position"
            aria-valuemin={0}
            aria-valuemax={Math.round(total)}
            aria-valuenow={Math.round(pos)}
            aria-valuetext={`${duration(pos)} of ${duration(total)}`}
            onClick={(e) => seekTo(at(e.clientX, e.currentTarget), audioOk && playing)}
            onMouseMove={(e) => setHover(at(e.clientX, e.currentTarget))}
            onMouseLeave={() => setHover(null)}
            className="relative cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {p ? (
              <Waveform peaks={p} pct={pct} />
            ) : (
              <div className="relative h-6">
                <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted" />
                <div className="absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary" style={{ width: `${pct}%` }} />
              </div>
            )}
            {hasLanes && total > 0 && (
              <div className="mt-1.5 space-y-1" aria-hidden>
                {LANE_ROWS.map((row) => (
                  <div key={row.label} className="relative h-2 overflow-hidden rounded-full bg-muted/60">
                    {lanes!.filter((l) => row.key.includes(l.speaker)).map((l, i) => (
                      <span key={i} className={cn("absolute inset-y-0 rounded-full", l.speaker === "ai" ? "bg-ai/80" : row.cls)}
                        style={{ left: `${(l.start_ms / 1000 / total) * 100}%`, width: `${Math.max(0.4, ((l.end_ms - l.start_ms) / 1000 / total) * 100)}%` }} />
                    ))}
                  </div>
                ))}
              </div>
            )}
            <div className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 rounded bg-fg/70" style={{ left: `${pct}%` }} />
            {hover !== null && (
              <span className="pointer-events-none absolute -top-6 -translate-x-1/2 whitespace-nowrap rounded bg-fg px-1.5 py-0.5 font-mono text-[10.5px] text-bg shadow"
                style={{ left: `${(hover / Math.max(total, 1)) * 100}%` }}>{duration(hover)}</span>
            )}
          </div>
        </div>
      </div>
      <div>
        {hasLanes && (totals.customer + totals.agent > 0) && (
          <p className="mt-1.5 text-[11px] text-muted-fg">
            Talk time: customer {duration(totals.customer / 1000)} · agent {duration(totals.agent / 1000)}
            {p?.channels === 2 ? " · stereo recording" : ""}
          </p>
        )}
      </div>
    </div>
  );
}

/** Bars per slice of time; the played part in the brand colour. Stereo: first channel up, second down. */
function Waveform({ peaks, pct }: { peaks: WaveformPeaks; pct: number }) {
  const id = useId().replace(/:/g, "");
  const n = peaks.buckets;
  const stereo = peaks.channels >= 2;
  const up = peaks.peaks[0] ?? [];
  const down = stereo ? peaks.peaks[1] ?? [] : up;
  const bars = (fill: string) => (
    <g className={fill}>
      {up.map((v, i) => {
        const a = Math.max(1, (v / 100) * 46);
        const b = Math.max(1, ((down[i] ?? 0) / 100) * 46);
        return <rect key={i} x={i + 0.15} width={0.7} y={50 - a} height={a + b} rx={0.3} />;
      })}
    </g>
  );
  const roles = peaks.channel_roles ?? [];
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" className="block h-14 w-full" aria-hidden>
        <defs><clipPath id={`played-${id}`}><rect x={0} y={0} width={(pct / 100) * n} height={100} /></clipPath></defs>
        {bars("fill-muted-fg/35")}
        <g clipPath={`url(#played-${id})`}>{bars("fill-primary")}</g>
        <line x1={0} x2={n} y1={50} y2={50} className="stroke-border" strokeWidth={0.4} vectorEffect="non-scaling-stroke" />
      </svg>
      {stereo && roles.length >= 2 && (
        <>
          <span className="pointer-events-none absolute left-1 top-0 rounded bg-card/80 px-1 text-[10px] font-medium text-muted-fg">{roleLabel(roles[0]!)}</span>
          <span className="pointer-events-none absolute bottom-0 left-1 rounded bg-card/80 px-1 text-[10px] font-medium text-muted-fg">{roleLabel(roles[1]!)}</span>
        </>
      )}
    </div>
  );
}

const roleLabel = (r: string) => (r === "customer" ? "Customer" : r === "agent" ? "Agent" : r === "internal" ? "Internal" : r);
