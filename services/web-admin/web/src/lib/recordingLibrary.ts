// Calls > Recordings: shapes of web-admin's /tenants/:tid/recordings/library API and the player's timeline,
// and the pure helpers the page uses (kept here so they are unit-tested in web-units).

export type Mood = "positive" | "neutral" | "negative";

export interface LibraryItem {
  cdr_id: string;
  call_id: string;
  started_at: string;
  seconds: number | null;
  direction: "inbound" | "outbound" | "internal" | string;
  customer: { number: string | null; name: string | null };
  dialled: string | null;
  agent: { extension: string; name: string | null } | null;
  queue: { id: string; name: string | null } | null;
  route: string | null;
  language: string | null;
  mood: Mood | null;
  sentiment: number | null;
  score_pct: number | null;
  scored_by: string | null;
  needs_review: boolean;
  reason: string | null;
  topics: string[];
  disposition: string | null;
  follow_ups: number;
  agent_talk_ratio: number | null;
  summary: string | null;
  transcript: "ready" | "pending" | "none";
  match: { seq: number; speaker: string; start_ms: number; text: string } | null;
  recording: {
    playable: boolean; id: string | null; status: string | null; stereo: boolean; reason: string | null;
    legal_hold: boolean; delete_after: string | null; deleted_reason: string | null;
  };
}

export interface LibraryPage { items: LibraryItem[]; next_cursor: string | null; can_play: boolean }

export interface LibrarySummary {
  recordings: number; seconds: number; transcribed: number; scored: number; avg_score_pct: number | null;
  with_mood: number; positive: number; negative: number; needs_review: number; legal_hold: number; follow_up: number;
  agents: Array<{ extension: string; name: string | null; calls: number }>;
  queues: Array<{ id: string; name: string | null; calls: number }>;
  topics: Array<{ label: string; calls: number }>;
  from: string; to: string;
}

/** Who spoke when, for the player's timeline. */
export interface Lane { speaker: "customer" | "agent" | "ai" | "unknown" | "system"; start_ms: number; end_ms: number }
/** A moment to jump to on the player's timeline. */
export interface Marker { at_ms: number; label: string; tone?: "info" | "success" | "warning" | "danger" | "ai" | "neutral" }

export interface WaveformPeaks {
  channels: number; sample_rate: number; duration_sec: number; buckets: number; peaks: number[][]; channel_roles: string[] | null;
}

/** The waveform of a console recording URL (…/cdrs/{id}/recording or …/calls/{uuid}/recording by CDR only). */
export function peaksUrl(src: string): string | undefined {
  const m = /^(\/api\/v1\/tenants\/[^/]+\/cdrs\/\d+\/recording)(\?.*)?$/.exec(src);
  return m ? `${m[1]}/peaks?n=600` : undefined;
}

/** Milliseconds each side spoke (overlaps count for both). */
export function laneTotals(lanes: Lane[]): { customer: number; agent: number } {
  let customer = 0;
  let agent = 0;
  for (const l of lanes) {
    const d = Math.max(0, l.end_ms - l.start_ms);
    if (l.speaker === "customer") customer += d;
    else if (l.speaker === "agent" || l.speaker === "ai") agent += d;
  }
  return { customer, agent };
}

// ---- filters, kept in the address bar so a filtered list or an open call can be shared ----

export type Period = "today" | "7d" | "30d" | "90d" | "custom";
export interface Filters {
  period: Period; from: string; to: string; q: string; text: string; agent: string; queue: string; direction: string;
  mood: string; score: string; topic: string; flags: string[]; status: string; sort: string;
}
export const FILTER_KEYS = ["period", "from", "to", "q", "text", "agent", "queue", "direction", "mood", "score", "topic", "flags", "status", "sort"] as const;
export const DEFAULT_FILTERS: Filters = {
  period: "30d", from: "", to: "", q: "", text: "", agent: "", queue: "", direction: "", mood: "", score: "", topic: "", flags: [], status: "available", sort: "newest",
};

export function readFilters(p: URLSearchParams): Filters {
  const period = (["today", "7d", "30d", "90d", "custom"] as const).find((x) => x === p.get("period")) ?? DEFAULT_FILTERS.period;
  const s = (k: string, d = "") => p.get(k) ?? d;
  return {
    period, from: s("from"), to: s("to"), q: s("q"), text: s("text"), agent: s("agent"), queue: s("queue"), direction: s("direction"),
    mood: s("mood"), score: s("score"), topic: s("topic"), flags: s("flags").split(",").filter(Boolean),
    status: s("status", DEFAULT_FILTERS.status), sort: s("sort", DEFAULT_FILTERS.sort),
  };
}

/** Writes the filters into the address bar's parameters, leaving defaults out and other parameters alone. */
export function writeFilters(p: URLSearchParams, f: Filters): URLSearchParams {
  const out = new URLSearchParams(p);
  for (const k of FILTER_KEYS) {
    const v = k === "flags" ? f.flags.join(",") : (f[k] as string);
    const d = k === "flags" ? "" : (DEFAULT_FILTERS[k] as string);
    if (v && v !== d) out.set(k, v);
    else out.delete(k);
  }
  return out;
}

/** How many filters differ from the defaults (period and sort are not filters). */
export const activeFilters = (f: Filters) =>
  [f.q, f.text, f.agent, f.queue, f.direction, f.mood, f.score, f.topic, f.status !== "available" ? f.status : ""].filter(Boolean).length + f.flags.length;

/** The period as an ISO range, in the viewer's local days. */
export function range(f: Filters, now = new Date()): { from: string; to: string } {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const to = new Date(day(now).getTime() + 86_400_000);
  if (f.period === "custom" && f.from) {
    const a = new Date(`${f.from}T00:00:00`);
    const b = f.to ? new Date(new Date(`${f.to}T00:00:00`).getTime() + 86_400_000) : to;
    if (!Number.isNaN(a.getTime()) && !Number.isNaN(b.getTime()) && a < b) return { from: a.toISOString(), to: b.toISOString() };
  }
  const days = f.period === "today" ? 1 : f.period === "7d" ? 7 : f.period === "90d" ? 90 : 30;
  return { from: new Date(to.getTime() - days * 86_400_000).toISOString(), to: to.toISOString() };
}

/** The API query string for the filters. */
export function libraryQuery(f: Filters, now = new Date()): string {
  const r = range(f, now);
  const q = new URLSearchParams({ from: r.from, to: r.to });
  const set = (k: string, v: string) => { if (v) q.set(k, v); };
  set("q", f.q.trim());
  set("text", f.text.trim());
  set("agent", f.agent);
  set("queue", f.queue);
  set("direction", f.direction);
  set("sentiment", f.mood);
  set("score", f.score);
  set("topic", f.topic);
  set("flag", f.flags.join(","));
  if (f.status !== "available") q.set("status", f.status);
  if (f.sort !== "newest") q.set("sort", f.sort);
  return q.toString();
}

/** Hours and minutes for a total ("12 h 05 min", "45 min"). */
export function hoursMinutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  const h = Math.floor(m / 60);
  return h ? `${h.toLocaleString()} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`;
}

export const MOOD_LABEL: Record<Mood, string> = { positive: "Positive", neutral: "Neutral", negative: "Negative" };

/** Who the customer was, for a row title. */
export const customerLabel = (i: LibraryItem) => i.customer.name ?? i.customer.number ?? "Unknown caller";

/** When retention will delete the file, as words ("in 12 days", "today"), or null. */
export function retentionLeft(deleteAfter: string | null, now = new Date()): string | null {
  if (!deleteAfter) return null;
  const days = Math.ceil((Date.parse(deleteAfter) - now.getTime()) / 86_400_000);
  if (days <= 0) return "today";
  return days === 1 ? "in 1 day" : `in ${days} days`;
}
