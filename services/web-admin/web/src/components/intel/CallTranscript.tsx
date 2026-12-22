import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Download, Languages, Search, UserRound, Headset, ArrowRightLeft } from "lucide-react";
import { cn } from "@/lib/cn";
import { voiceName, clock, languageName, transcriptText, type Answer, type CallRecordData, type Part, type Segment } from "@/lib/callIntel";
import { StatusPill } from "@/components/ds";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/misc";
import type { Playback } from "./usePlayback";

const RTL = new Set(["ar", "he", "fa", "ur"]);
/** A line's key across the call's parts: the quality evidence and the playhead both point at it. */
export const lineKey = (part: Part["kind"], seq: number) => `${part}:${seq}`;

function Marked({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark className="rounded bg-amber-200 px-0.5 text-inherit dark:bg-amber-500/40">{text.slice(i, i + q.length)}</mark><Marked text={text.slice(i + q.length)} q={q} /></>;
}

/**
 * The transcript of the whole call: the AI agent's part, then the person's, as one conversation. The line
 * being heard is highlighted and kept in view; pressing a line moves the player there. Lines the quality
 * score quotes carry the question they are evidence for. Arabic is set right to left with its translation.
 */
export function CallTranscript({ d, pb, evidence, focus, embedded }: {
  d: CallRecordData; pb: Playback; evidence: Map<string, Answer[]>; focus: string | null; embedded?: boolean;
}) {
  const [q, setQ] = useState("");
  const anyTranslation = d.parts.some((p) => p.segments.some((s) => s.translation));
  const [translate, setTranslate] = useState(true);
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<string, HTMLElement>());
  const lines = useMemo(() => d.parts.flatMap((p) => p.segments.map((s) => ({ s, p, key: lineKey(p.kind, s.seq) }))), [d.parts]);
  const needle = q.trim();
  const hits = needle ? lines.filter(({ s }) => `${s.text} ${s.translation ?? ""}`.toLowerCase().includes(needle.toLowerCase())).length : 0;

  // The line being spoken: the last one that has started.
  let active: string | null = null;
  for (const l of lines) { if (l.s.at_ms <= pb.posMs + 1) active = l.key; else break; }
  if (pb.posMs === 0 && !pb.playing) active = null;

  const scrollTo = (key: string) => {
    const el = refs.current.get(key), b = box.current;
    if (!el || !b) return;
    const top = el.offsetTop - b.offsetTop, bottom = top + el.offsetHeight;
    if (top < b.scrollTop + 8 || bottom > b.scrollTop + b.clientHeight - 8) b.scrollTo({ top: Math.max(0, top - b.clientHeight / 3), behavior: "smooth" });
  };
  useEffect(() => { if (follow && pb.playing && active) scrollTo(active); }, [active, follow, pb.playing]);
  useEffect(() => { if (focus) scrollTo(focus); }, [focus]);

  function download() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([transcriptText(d)], { type: "text/plain;charset=utf-8" }));
    a.download = `call-${d.call.started_at.slice(0, 10)}-${(d.call.customer.name ?? d.call.customer.number ?? "transcript").replace(/[^\p{L}\p{N}]+/gu, "-")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  if (d.call.placeholder) return <EmptyState icon={<Languages/>} title="No real transcript for this call" description="Speech-to-text was not set up when this call was processed, so its words were not written down. Once an administrator has set it up, the recording can be processed again."/>;
  if (lines.length === 0) {
    const why = d.call.processing==="failed"?"Transcription failed. An administrator can retry the recording.":d.call.processing==="done"?"No speech was detected in the recording.":d.call.handled_by === "none" ? "Nobody spoke to the customer on this call."
      : d.parts.some((p) => p.post_call_status !== "done" && p.post_call_status !== "none") ? "The transcript is still being written. It appears here when it is ready."
      : "No transcript is stored for this call. Transcripts are written when transcription is on for the queue or the AI agent.";
    return <EmptyState className="py-10" icon={<Languages />} title="No transcript for this call" description={why} />;
  }

  return (
    <div data-testid="ci-transcript">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="relative min-w-[160px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-fg" aria-hidden />
          <Input type="search" aria-label="Search in the transcript" placeholder="Search what was said" className="h-8 pl-8 text-[12.5px]" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {needle && <span className="text-[11.5px] text-muted-fg" aria-live="polite">{hits} {hits === 1 ? "line" : "lines"}</span>}
        {anyTranslation && (
          <label className="inline-flex items-center gap-1.5 text-[12px] text-muted-fg"><Switch id="ci-translate" checked={translate} onCheckedChange={setTranslate} />Translation</label>
        )}
        <label className="inline-flex items-center gap-1.5 text-[12px] text-muted-fg"><Switch id="ci-follow" checked={follow} onCheckedChange={setFollow} />Follow playback</label>
        <button type="button" onClick={download} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[12px] font-medium hover:bg-muted" data-testid="ci-download">
          <Download className="h-3.5 w-3.5" aria-hidden />Download
        </button>
      </div>

      <div ref={box} tabIndex={0} role="region" aria-label="Transcript"
        className={cn("scroll-thin relative mt-3 flex flex-col gap-2.5 overflow-y-auto rounded-lg pr-1", embedded ? "max-h-[420px]" : "max-h-[560px] xl:max-h-[calc(100vh-330px)] xl:min-h-[420px]")}>
        {d.parts.map((p, pi) => (
          <div key={p.conversation} className="flex flex-col gap-2.5">
            <PartDivider d={d} p={p} first={pi === 0} />
            {p.segments.map((s) => {
              const key = lineKey(p.kind, s.seq);
              const dim = !!needle && !`${s.text} ${s.translation ?? ""}`.toLowerCase().includes(needle.toLowerCase());
              return <Line key={key} s={s} p={p} d={d} q={needle} dim={dim} active={active === key} focused={focus === key} translate={translate}
                cites={evidence.get(key) ?? []} onSeek={() => pb.seek(s.at_ms, { play: pb.playing })}
                register={(el) => { if (el) refs.current.set(key, el); else refs.current.delete(key); }} />;
            })}
          </div>
        ))}
        <p className="py-1 text-center text-[11px] text-muted-fg">End of the call · {clock(d.call.duration_seconds * 1000)}</p>
      </div>
    </div>
  );
}

function PartDivider({ d, p, first }: { d: CallRecordData; p: Part; first: boolean }) {
  const lang = languageName(new Set(p.segments.map(s=>s.lang)).size>1?"mul":p.segments[0]?.lang);
  const text = p.kind === "ai"
    ? `AI agent ${p.who ?? ""} answered`.replace(/\s+/g, " ")
    : first ? `${p.who ?? "An agent"} answered` : `Handed to ${p.who ?? "an agent"}`;
  const queue = p.kind === "person" && d.call.queue?.name ? ` · ${d.call.queue.name}` : "";
  return (
    <div className="flex items-center gap-2 text-[11px] font-medium text-muted-fg">
      <span className="h-px flex-1 bg-border" aria-hidden />
      <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5">
        {p.kind === "ai" ? <Bot className="h-3 w-3 text-ai" aria-hidden /> : first ? <Headset className="h-3 w-3" aria-hidden /> : <ArrowRightLeft className="h-3 w-3" aria-hidden />}
        {text}{queue} · {clock(p.offset_ms)}{lang ? ` · ${lang}` : ""}
      </span>
      <span className="h-px flex-1 bg-border" aria-hidden />
    </div>
  );
}

/** One mark per scorecard section on a line, however many of its questions quote the line. */
function bySection(cites: Answer[]): Array<[string, Answer[]]> {
  const m = new Map<string, Answer[]>();
  for (const a of cites) m.set(a.section ?? a.label, [...(m.get(a.section ?? a.label) ?? []), a]);
  return [...m];
}

function Line({ s, p, d, q, dim, active, focused, translate, cites, onSeek, register }: {
  s: Segment; p: Part; d: CallRecordData; q: string; dim: boolean; active: boolean; focused: boolean; translate: boolean; cites: Answer[];
  onSeek: () => void; register: (el: HTMLElement | null) => void;
}) {
  const customer = s.speaker === "customer" || s.speaker==="caller";
  const rtl = RTL.has((s.lang ?? "en").split("-")[0]!);
  const who = voiceName(s,p,d.call);
  return (
    <div ref={register} data-testid="ci-line" data-active={active || undefined}
      className={cn("flex max-w-[88%] flex-col gap-0.5 transition-opacity", customer ? "items-start self-start" : "items-end self-end", dim && "opacity-35")}>
      <div className="flex items-center gap-1.5 px-1 text-[10.5px] font-semibold text-muted-fg">
        {s.speaker === "ai" ? <Bot className="h-3 w-3 text-ai" aria-hidden /> : customer ? <UserRound className="h-3 w-3" aria-hidden /> : <Headset className="h-3 w-3" aria-hidden />}
        <span>{who}{s.lang && <span className="ml-1.5 text-[10px] uppercase">{s.lang}</span>}{s.speaker === "ai" && <span className="sr-only"> (AI agent)</span>}</span>
        <button type="button" onClick={onSeek} className="rounded px-0.5 font-normal tabular text-muted-fg underline-offset-2 hover:text-primary hover:underline"
          aria-label={`Play from ${clock(s.at_ms)}`}>{clock(s.at_ms)}</button>
      </div>
      <div onClick={onSeek}
        className={cn("cursor-pointer rounded-2xl px-3 py-2 text-[13px] leading-relaxed ring-offset-1 ring-offset-card transition-shadow",
          customer ? "rounded-bl-md bg-muted text-fg" : s.speaker === "ai" ? "rounded-br-md bg-ai/10 text-fg" : "rounded-br-md bg-primary/10 text-fg",
          active && "ring-2 ring-primary", focused && !active && "ring-2 ring-warning")}>
        <p lang={s.lang ?? undefined} dir={rtl ? "rtl" : "ltr"} className={cn(rtl && "lang-ar text-right text-[14px]")}><Marked text={s.text} q={q} /></p>
        {translate && s.translation && (
          <p className="mt-1 flex items-start gap-1 border-t border-fg/10 pt-1 text-[12px] text-fg" lang="en" dir="ltr">
            <Languages className="mt-0.5 h-3 w-3 shrink-0 text-muted-fg" aria-hidden />
            <span><span className="sr-only">Translation: </span><Marked text={s.translation} q={q} /></span>
          </p>
        )}
      </div>
      {cites.length > 0 && (
        <div className={cn("flex flex-wrap gap-1 px-1", !customer && "justify-end")}>
          {bySection(cites).map(([section, list]) => (
            <StatusPill key={section} tone={list.some((a) => a.value === "no") ? "danger" : list.every((a) => a.value === "yes") ? "success" : "neutral"}
              title={list.map((a) => a.label).join(" · ")}>
              Evidence · {section}
            </StatusPill>
          ))}
        </div>
      )}
    </div>
  );
}
