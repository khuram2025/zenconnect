import type { ScreenCall, ScreenPart, ScreenPause } from "./quality";

/** Lining up a call's screen recording with its sound. `audioMs` is the position in the call recording's file. */
export const wallTime = (c: Pick<ScreenCall, "audio_started_at">, audioMs: number) => Date.parse(c.audio_started_at) + audioMs;

export interface Person { userId: string; name: string; parts: ScreenPart[] }

/** One entry per person whose screen was recorded, in the order they appear on the call. */
export function people(parts: ScreenPart[]): Person[] {
  const m = new Map<string, Person>();
  for (const p of [...parts].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))) {
    const x = m.get(p.user_id) ?? { userId: p.user_id, name: p.user_name || (p.extension ? `Extension ${p.extension}` : "Agent"), parts: [] };
    x.parts.push(p);
    m.set(p.user_id, x);
  }
  return [...m.values()];
}

/** Who to show at a moment: the chosen person, else whoever's screen was recorded then, else the last one before. */
export function personAt(list: Person[], wall: number, chosen: string | null): Person | undefined {
  return list.find((p) => p.userId === chosen)
    ?? list.find((p) => partAt(p.parts, wall))
    ?? [...list].reverse().find((p) => Date.parse(p.parts[0]!.started_at) <= wall)
    ?? list[0];
}

export const partAt = (parts: ScreenPart[], wall: number) =>
  parts.find((p) => wall >= Date.parse(p.started_at) && wall < Date.parse(p.ended_at));

/** The next part to have ready, so playback does not stop between two parts. */
export const partAfter = (parts: ScreenPart[], wall: number) => parts.find((p) => Date.parse(p.started_at) > wall);

/** Why there is no picture at a moment, in words. */
export function gapReason(pauses: ScreenPause[], wall: number): string {
  // The part around a pause is thrown away from a second before it, and a new one starts a moment after it.
  const near = pauses.filter((p) => wall >= Date.parse(p.started_at) - 1500 && wall <= (p.ended_at ? Date.parse(p.ended_at) + 3000 : Infinity));
  if (near.some((p) => p.kind === "payment")) return "Not recorded: the caller was paying.";
  if (near.some((p) => p.kind === "stopped")) return "Not recorded: the recording was stopped.";
  if (near.some((p) => p.kind === "agent")) return "Not recorded: the recording was paused.";
  return "The screen was not recorded at this moment.";
}

export interface Span { from: number; to: number; kind: "screen" | ScreenPause["kind"] }

/** What the strip under the picture shows, in milliseconds of the call recording. */
export function spans(c: ScreenCall, parts: ScreenPart[], totalMs: number): Span[] {
  const t0 = Date.parse(c.audio_started_at);
  const clip = (kind: Span["kind"], from: string, to: string | null): Span => ({
    kind, from: Math.max(0, Date.parse(from) - t0), to: Math.min(totalMs, to ? Date.parse(to) - t0 : totalMs),
  });
  return [...parts.map((p) => clip("screen", p.started_at, p.ended_at)), ...c.pauses.map((p) => clip(p.kind, p.started_at, p.ended_at))]
    .filter((s) => s.to > s.from);
}
