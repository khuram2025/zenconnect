import { useRef } from "react";
import { Pause, Play, RotateCcw, RotateCw, Volume2, FileText } from "lucide-react";
import { cn } from "@/lib/cn";
import { clock, type CallRecordData, type Part, type Step } from "@/lib/callIntel";
import type { Playback } from "./usePlayback";

const SPEEDS = [1, 1.25, 1.5, 2];

/** Who is who on the timeline: one lane for the customer, one for whoever answered (AI agent, then person). */
const LANE = {
  customer: "bg-slate-500 dark:bg-slate-400",
  agent: "bg-primary",
  ai: "bg-ai",
} as const;

/** Waiting in a queue: hatched, so it reads as "nobody speaking" without relying on colour. */
const HATCH = { backgroundImage: "repeating-linear-gradient(135deg, hsl(var(--warning) / 0.35) 0 3px, transparent 3px 7px)" } as const;

interface Band { from: number; to: number; kind: "ai" | "queue" | "person"; label: string }

function bands(d: CallRecordData, totalMs: number): Band[] {
  const t0 = Date.parse(d.call.started_at);
  const out: Band[] = [];
  const at = (iso: string) => Math.max(0, Date.parse(iso) - t0);
  const part = (p: Part): Band => ({
    from: p.offset_ms, to: p.ended_at ? at(p.ended_at) : totalMs, kind: p.kind,
    label: p.kind === "ai" ? `AI agent ${p.who ?? ""}`.trim() : p.who ?? "Agent",
  });
  for (const p of d.parts) out.push(part(p));
  for (const s of d.steps as Step[]) {
    if (s.kind === "queue" && s.seconds && s.seconds >= 2) out.push({ from: at(s.at), to: at(s.at) + s.seconds * 1000, kind: "queue", label: s.title });
  }
  return out.filter((b) => b.to > b.from).sort((a, b) => a.from - b.from);
}

/**
 * The player of a call record: play and pause, skip, speed, and a timeline of the whole call with who was
 * speaking when. Pressing anywhere on the timeline moves the clock there; the transcript follows. Calls with
 * no stored audio are replayed from the transcript at the pace they were spoken.
 */
export function CallPlayer({ d, pb, expectAudio }: { d: CallRecordData; pb: Playback; expectAudio: boolean }) {
  const track = useRef<HTMLDivElement>(null);
  const total = pb.totalMs;
  const pctOf = (ms: number) => `${Math.max(0, Math.min(100, (ms / total) * 100))}%`;
  const at = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    return ((clientX - r.left) / Math.max(1, r.width)) * total;
  };
  const bs = bands(d, total);
  const lines = d.parts.flatMap((p) => p.segments.map((s) => ({ s, p })));
  const silent = pb.mode === "replay";
  const note = silent
    ? (pb.audioError ? `${pb.audioError} The transcript is replayed without sound.` : null) ?? (expectAudio ? "Press play to hear the recording." : lines.length ? "No audio is stored for this call. Play replays the transcript at the pace it was spoken." : "No audio or transcript is stored for this call.")
    : "Playing the stored recording.";

  return (
    <div data-testid="ci-player">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={pb.toggle} disabled={!lines.length && silent && !expectAudio} aria-label={pb.playing ? "Pause" : "Play"} data-testid="ci-play"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-fg shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-50">
          {pb.playing ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
        </button>
        <button type="button" onClick={() => pb.seek(pb.posMs - 10_000)} aria-label="Back 10 seconds" title="Back 10 seconds"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-fg hover:bg-muted hover:text-fg"><RotateCcw className="h-4 w-4" /></button>
        <button type="button" onClick={() => pb.seek(pb.posMs + 10_000)} aria-label="Forward 10 seconds" title="Forward 10 seconds"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-fg hover:bg-muted hover:text-fg"><RotateCw className="h-4 w-4" /></button>
        <span className="tabular text-[13px] font-medium" data-testid="ci-clock">{clock(pb.posMs)}<span className="font-normal text-muted-fg"> / {clock(total)}</span></span>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[11.5px] text-muted-fg" data-testid="ci-player-mode">
          {silent ? <FileText className="h-3.5 w-3.5" aria-hidden /> : <Volume2 className="h-3.5 w-3.5" aria-hidden />}
          <span className="hidden sm:inline">{silent ? "Transcript replay" : "Recording"}</span>
        </span>
        <div role="radiogroup" aria-label="Playback speed" className="inline-flex rounded-lg bg-muted p-0.5">
          {SPEEDS.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={pb.rate === s} onClick={() => pb.setRate(s)}
              className={cn("rounded-md px-1.5 py-0.5 text-[11.5px] font-medium tabular", pb.rate === s ? "bg-card text-fg shadow-[var(--shadow-segment)]" : "text-muted-fg hover:text-fg")}>
              {s}×
            </button>
          ))}
        </div>
      </div>

      <div className="mt-3">
        <div ref={track} role="slider" tabIndex={0} aria-label="Position in the call" aria-valuemin={0} aria-valuemax={Math.round(total / 1000)}
          aria-valuenow={Math.round(pb.posMs / 1000)} aria-valuetext={`${clock(pb.posMs)} of ${clock(total)}`} data-testid="ci-timeline"
          className="relative h-[58px] cursor-pointer select-none rounded-lg bg-muted/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          onPointerDown={(e) => { (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId); pb.seek(at(e.clientX)); }}
          onPointerMove={(e) => { if (e.buttons & 1) pb.seek(at(e.clientX)); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") { e.preventDefault(); pb.seek(pb.posMs + 5000); }
            else if (e.key === "ArrowLeft") { e.preventDefault(); pb.seek(pb.posMs - 5000); }
            else if (e.key === "Home") { e.preventDefault(); pb.seek(0); }
            else if (e.key === "End") { e.preventDefault(); pb.seek(total); }
            else if (e.key === " " || e.key === "Enter") { e.preventDefault(); pb.toggle(); }
          }}>
          {bs.map((b, i) => (
            <span key={i} title={b.label} aria-hidden
              className={cn("absolute inset-y-0", b.kind === "ai" ? "bg-ai/10" : b.kind === "person" ? "bg-primary/[0.07]" : "")}
              style={{ left: pctOf(b.from), width: pctOf(b.to - b.from), ...(b.kind === "queue" ? HATCH : {}) }} />
          ))}
          {lines.map(({ s }, i) => (
            <span key={i} aria-hidden
              className={cn("absolute h-[14px] min-w-[2px] rounded-[3px]", (s.speaker === "customer" || s.speaker==="caller") ? "top-[9px]" : "top-[35px]",
                (s.speaker === "customer" || s.speaker==="caller") ? LANE.customer : s.speaker === "ai" ? LANE.ai : LANE.agent,
                pb.posMs >= s.at_ms && pb.posMs < s.at_ms + (s.end_ms - s.start_ms) ? "opacity-100" : "opacity-70")}
              style={{ left: pctOf(s.at_ms), width: pctOf(Math.max(300, s.end_ms - s.start_ms)) }} />
          ))}
          <span aria-hidden className="absolute inset-y-0 left-0 rounded-l-lg bg-fg/[0.06]" style={{ width: pctOf(pb.posMs) }} />
          <span aria-hidden className="absolute inset-y-[-3px] w-0.5 rounded bg-fg" style={{ left: pctOf(pb.posMs) }}>
            <span className="absolute -left-[4px] -top-[3px] h-2.5 w-2.5 rounded-full bg-fg" />
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted-fg">
          <span className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-3.5 rounded-sm", LANE.customer)} aria-hidden />{d.call.direction==="internal"?"Caller · "+(d.call.from.number??"A"):"Customer"}</span>
          {d.parts.some((p) => p.kind === "ai") && <span className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-3.5 rounded-sm", LANE.ai)} aria-hidden />AI agent</span>}
          {d.parts.some((p) => p.kind === "person") && <span className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-3.5 rounded-sm", LANE.agent)} aria-hidden />{d.call.direction==="internal"?"Recipient · "+(d.call.to.number??"B"):"Agent"}</span>}
          {bs.some((b) => b.kind === "queue") && <span className="inline-flex items-center gap-1.5"><span className="h-2 w-3.5 rounded-sm" style={HATCH} aria-hidden />Waiting in queue</span>}
          <span className="ml-auto min-w-0 text-right" data-testid="ci-player-note">{note}</span>
        </div>
      </div>
    </div>
  );
}
