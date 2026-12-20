import { duration } from "./format";
import { SPEAKER_LABEL, type CallInsights, type TranscriptLine } from "./quality";
import type { Marker } from "./recordingLibrary";

/** Indexes of the lines that contain `find` (case-insensitive), system lines left out. */
export function findLines(lines: TranscriptLine[], find: string): number[] {
  const f = find.trim().toLocaleLowerCase();
  if (!f) return [];
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (l.speaker !== "system" && l.text.toLocaleLowerCase().includes(f)) out.push(i);
  });
  return out;
}

/** The transcript as plain text, one line per turn: "0:12 Customer: ...". */
export function transcriptText(lines: TranscriptLine[]): string {
  return lines
    .map((l) => (l.speaker === "system" ? `[${l.text}]` : `${duration(l.start_ms / 1000)} ${SPEAKER_LABEL[l.speaker]}: ${l.text}`))
    .join("\n");
}

const TRACKER_TONE: Record<string, Marker["tone"]> = { risk: "danger", compliance: "success", competitor: "warning", product: "info" };

/** Pins for the player: the first mention of each tracker, coloured by kind. */
export function timelineMarkers(ins: CallInsights | null): Marker[] {
  if (!ins) return [];
  return (ins.tracker_hits ?? [])
    .filter((h) => Number.isFinite(h.first_ms) && h.first_ms >= 0)
    .map((h) => ({ at_ms: h.first_ms, label: `${h.name}${h.count > 1 ? ` (${h.count}×)` : ""}`, tone: TRACKER_TONE[h.kind] ?? "neutral" }))
    .sort((a, b) => a.at_ms - b.at_ms);
}
