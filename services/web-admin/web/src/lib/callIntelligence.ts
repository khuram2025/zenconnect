// Call intelligence (build plan P2-15): figures for the page from conv-intel's topics, mood, agent scores
// and coverage. The agent scores are the same endpoint as the Quality page, so the figures match it.
import type { AgentScore } from "./quality";

export type Signal = "new_spike" | "rising" | "falling" | "steady" | "opportunity";
export interface TopicRow {
  key: string; label: string; kind: "normal" | "opportunity"; count: number; share_pct: number;
  previous: number; change_pct: number | null; signal: Signal; merged_from: string[]; surge_at: string | null;
}
export interface TopicsResponse { from: string; to: string; previous_from: string; previous_complete: boolean; conversations: number; items: TopicRow[]; hidden: string[] }
export interface MoodDay { day: string; conversations: number; with_mood: number; positive_pct: number | null; negative_pct: number | null }
export interface CoverageRow { language: string; ended: number; scorable: number; scored: number; scored_pct: number | null; within_target_pct: number | null }
export interface CoverageResponse {
  overall: CoverageRow; languages: CoverageRow[]; target_seconds: number;
  /** Conversations an AI agent handled alone (no person), part of overall. */
  ai_handled?: { ended: number; scored: number; scored_pct: number | null; within_target: number; within_target_pct: number | null };
}

export const SIGNAL: Record<Signal, { label: string; tone: "danger" | "success" | "info" | "neutral" }> = {
  new_spike: { label: "New spike", tone: "danger" },
  rising: { label: "Rising", tone: "danger" },
  falling: { label: "Falling", tone: "success" },
  opportunity: { label: "Opportunity", tone: "info" },
  steady: { label: "Steady", tone: "neutral" },
};

export const LANGUAGES = [
  { value: "all", label: "All languages" },
  { value: "en", label: "English" },
  { value: "ar", label: "Arabic" },
] as const;

export const PERIOD_DAYS = [7, 30, 90] as const;

/** The period ending now and the one of the same length before it. */
export function periods(days: number, now = Date.now()) {
  const to = new Date(now), from = new Date(now - days * 86_400_000), prevFrom = new Date(now - 2 * days * 86_400_000);
  return { from: from.toISOString(), to: to.toISOString(), prevFrom: prevFrom.toISOString() };
}

/** Evaluation-weighted average of a per-agent figure; null when nobody has it. */
export function weighted(rows: AgentScore[], value: (r: AgentScore) => number | null | undefined): number | null {
  let sum = 0, n = 0;
  for (const r of rows) {
    const v = value(r);
    if (v === null || v === undefined || Number.isNaN(v)) continue;
    sum += v * r.evaluations;
    n += r.evaluations;
  }
  return n ? sum / n : null;
}

/** A scorecard section's average for one agent, by a case-insensitive part of its name ("compliance"). */
export function section(r: AgentScore, part: string): number | null {
  const k = Object.keys(r.sections ?? {}).find((s) => s.toLowerCase().includes(part));
  return k === undefined ? null : r.sections?.[k] ?? null;
}

/** Evaluations below the pass mark: the coaching moments. */
export const belowPass = (r: AgentScore) => Math.round(r.evaluations * (1 - r.pass_rate));

/** The coaching column: what a team lead should do with this agent's scores. */
export function coaching(r: AgentScore): { text: string; tone: "neutral" | "warning" | "danger" } {
  const n = belowPass(r);
  if (r.avg_score_pct < 80) return { text: `Coaching plan · ${n} to review`, tone: "danger" };
  if (n === 0 || r.pass_rate >= 0.95) return { text: "None needed", tone: "neutral" };
  return { text: `${n} ${n === 1 ? "call" : "calls"} to review`, tone: "warning" };
}

export const scoreTone = (v: number | null): "success" | "warning" | "danger" | "neutral" =>
  v === null ? "neutral" : v >= 90 ? "success" : v >= 80 ? "warning" : "danger";

/** Positive (and negative) share over days, weighted by conversations with a mood. */
export function moodShare(days: MoodDay[]) {
  let w = 0, pos = 0, neg = 0;
  for (const d of days) {
    if (!d.with_mood || d.positive_pct === null || d.negative_pct === null) continue;
    w += d.with_mood;
    pos += d.positive_pct * d.with_mood;
    neg += d.negative_pct * d.with_mood;
  }
  return w ? { positive: pos / w, negative: neg / w, conversations: w } : { positive: null, negative: null, conversations: 0 };
}

/** The day (YYYY-MM-DD) of an instant in a time zone. */
export function dayIn(iso: string, timeZone: string): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"` : s;
};

/** The page's figures as CSV: the tiles, why customers call, and the quality scorecard per agent. */
export function exportCsv(p: {
  period: string; language: string; tiles: Array<[string, string]>; topics: TopicRow[];
  agents: Array<{ name: string; extension: string; row: AgentScore }>;
}): string {
  const lines: unknown[][] = [["Call intelligence", p.period, p.language === "all" || !p.language ? "All languages" : p.language], [], ["Figure", "Value"], ...p.tiles, [],
    ["Topic", "Conversations", "Share %", "Previous period", "Change %", "Signal"],
    ...p.topics.map((t) => [t.label, t.count, t.share_pct, t.previous, t.change_pct, SIGNAL[t.signal].label]),
    [], ["Agent", "Extension", "Evaluations", "Overall %", "Compliance %", "Empathy %", "Passed %", "Coaching"],
    ...p.agents.map(({ name, extension, row }) => [name, extension, row.evaluations, round1(row.avg_score_pct), round1(section(row, "compliance")),
      round1(section(row, "empathy")), round1(row.pass_rate * 100), coaching(row).text])];
  return lines.map((l) => l.map(cell).join(",")).join("\r\n") + "\r\n";
}

const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
