// Call intelligence, the calls view: every call with what the AI found in it (reason, summary, mood, quality
// score) and one call's full record (transcript, summary, quality answers, the customer, what happened).
// The console's own API: GET /tenants/{tid}/call-intelligence/calls[/summary|/{call id}] and /filters.
import type { PillTone } from "@/components/ds";
import { daysBetween, displayZone, partsOf, startOfDay } from "@/lib/zone";

export type Direction = "inbound" | "outbound" | "internal";
export type Outcome = "answered" | "menu_only" | "resolved_by_ai" | "abandoned" | "missed" | "no_answer" | "busy" | "failed";
export type HandledBy = "person" | "ai" | "ai_then_person" | "none";
export type Mood = "positive" | "neutral" | "negative";

export interface CallScore { evaluation_id: string; pct: number; passed: boolean; needs_review: boolean; auto_fail: boolean }
export interface CallRow {
 processing?:string; attempts?:number; indexed?:boolean; placeholder?:boolean; qa_method?:string; summary_method?:string|null; follow_up?:boolean;
  id: string; call_id: string; started_at: string; answered_at: string | null; ended_at: string | null;
  direction: Direction; outcome: Outcome; handled_by: HandledBy;
  duration_seconds: number; talk_seconds: number; wait_seconds: number | null;
  customer: { id: string | null; name: string | null; number: string | null };
  from: { number: string | null; name: string | null };
  to: { number: string | null; name: string | null };
  agent: { extension: string; name: string | null } | null;
  ai_agent: { id: string | null; name: string | null; outcome: string | null } | null;
  queue: { id: string; name: string | null } | null;
  language: string | null; topic: string | null; summary: string | null; disposition: string | null;
  sentiment: number | null; mood: Mood | null; tone_estimated?: boolean; score: CallScore | null; csat: number | null;
  recorded: boolean; has_transcript: boolean;
}
export interface CallsPage { items: CallRow[]; next_cursor: string | null }
export interface CallsSummary {
 ai_summaries?:number;partial?:number;reviewed?:number;rules_only?:number;internal_avg?:number|null;internal_scored?:number;placeholders?:number;
  total: number; answered: number; resolved_by_ai: number; not_answered: number; menu_only?: number; conversations: number;
  with_transcript: number; with_summary: number; recorded: number; with_mood: number; positive: number; negative: number;
  scored: number; avg_score_pct: number | null; below_pass: number; needs_review: number; avg_talk_seconds: number | null;
  topics: Array<{ topic: string; calls: number }>;
}
export interface FilterOptions {
  queues: Array<{ id: string; name: string }>; agents: Array<{ extension: string; name: string }>; ai_agents: Array<{ id: string; name: string }>;
}

export type Speaker = "caller" | "recipient" | "customer" | "agent" | "ai" | "system" | "unknown";
export interface Segment { seq: number; speaker: Speaker; text: string; lang: string | null; translation: string | null; start_ms: number; end_ms: number; at_ms: number }
export interface Part {
  kind: "ai" | "person"; conversation: string; who: string | null; started_at: string; ended_at: string | null; offset_ms: number;
  source: string; post_call_status: string; sentiment: number | null;
  summary: { summary: string | null; disposition: string | null; note: string | null } | null;
  segments: Segment[];
}
export interface Step {
  kind: "start" | "ai" | "queue" | "ring" | "talk" | "survey" | "end"; at: string; seconds: number | null; title: string; detail: string | null;
  tone: "neutral" | "ai" | "info" | "success" | "warning" | "danger";
}
export interface Evidence { seq: number; at_ms: number; quote: string }
export interface Answer {
 weight?:number; scale_max?:number; na_allowed?:boolean;
  criterion_id: string; label: string; section: string | null; auto_fail: boolean; value: string; score: number | null;
  evidence?: Evidence[]; reason?: string; source: string; needs_review?: boolean;
}
export interface Evaluation {
 incomplete?:boolean; reviewer_note?:string|null;
  id: string; part: "ai" | "person"; scorecard_name: string; status: string; evaluator: string; score_pct: number; pass_pct: number | null;
  passed: boolean; auto_fail: boolean; needs_review: boolean; sections: Array<{ id: string; name: string; score_pct: number | null }>;
  answers: Answer[]; evaluated_at: string;
}
export interface ActionItem { owner: string; text: string; due?: string }
export interface Insights {
  customer_talk_ms: number; agent_talk_ms: number; silence_ms: number; overtalk_ms: number; longest_silence_ms: number;
  longest_agent_monologue_ms: number; agent_talk_ratio: number | null; interruptions: number | null; reason: string | null;
  topics: string[] | null; action_items: ActionItem[] | null;
  tracker_hits: Array<{ tracker_id: string; name: string; kind: string; count: number; first_ms: number }> | null;
  method: string | null; model: string | null; computed_at: string | null;
}
export interface Summary {
  summary: string | null; disposition: string | null; reason: string | null; fields: Record<string, unknown> | null; method: string | null;
  model: string | null; status: string | null; confirmed_by: string | null; confirmed_at: string | null; edited: boolean | null; generated_at: string | null;
}
export interface Customer {
  id: string | null; name: string | null; number: string; language: string | null; since: string | null;
  identities: Array<{ kind: string; value: string }>; calls: number; calls_90d: number; first_call_at: string | null;
  csat: { average: number | null; answers: number }; other_calls: CallRow[];
}
export interface CallRecordData {
 can_analyse?:boolean;
  call: CallRow; customer: Customer | null;
  ai_session: {
    agent_id: string | null; agent_name: string | null; intent: string | null; outcome: string | null; handoff_reason: string | null;
    handoff_queue: string | null; turns: number | null; tools_called: number | null; interruptions: number | null; languages: string[]; seconds: number | null;
  } | null;
  steps: Step[]; parts: Part[]; summary: Summary | null; insights: Insights | null; quality: Evaluation[];
  line: { trunk: string | null; codec: string | null; mos: number | null; jitter_ms: number | null; loss_pct: number | null; hangup_cause: string | null; call_class: string | null };
  recording: { available: boolean; cdr_id: string; offset_ms: number };
}

// ---------------------------------------------------------------------------------------------- words

export const OUTCOME: Record<Outcome, { label: string; tone: PillTone }> = {
  answered: { label: "Answered", tone: "success" },
  menu_only: { label: "Menu only", tone: "neutral" },
  resolved_by_ai: { label: "Resolved by AI", tone: "ai" },
  abandoned: { label: "Abandoned", tone: "danger" },
  missed: { label: "Missed", tone: "danger" },
  no_answer: { label: "No answer", tone: "warning" },
  busy: { label: "Busy", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
};
export const TONE_EMOJI = { positive: "🙂", neutral: "😐", negative: "🙁" } as const;
export function asMood(value: string): Mood | null {
  const tone = value.trim().toLowerCase();
  return tone === "positive" || tone === "neutral" || tone === "negative" ? tone : null;
}
export const MOOD: Record<Mood, { label: string; tone: PillTone }> = {
  positive: { label: "Positive", tone: "success" },
  neutral: { label: "Neutral", tone: "neutral" },
  negative: { label: "Negative", tone: "danger" },
};
export const DIRECTION: Record<Direction, string> = { inbound: "Incoming", outbound: "Outgoing", internal: "Internal" };
export const LANGUAGE: Record<string, string> = { mul: "English + Arabic", en: "English", ar: "Arabic", fr: "French", ur: "Urdu", hi: "Hindi" };
export const languageName = (code: string | null | undefined) => (code ? LANGUAGE[code.split("-")[0]!] ?? code.toUpperCase() : null);
export const DISPOSITION: Record<string, string> = {
  resolved: "Resolved", follow_up: "Needs follow-up", transferred: "Handed to a person", abandoned: "Customer left", escalated: "Escalated",
};
export const dispositionLabel = (d: string | null | undefined) => (d ? DISPOSITION[d] ?? d.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : null);

export const scoreTone = (s: Pick<CallScore, "pct" | "passed" | "auto_fail"> | null): PillTone =>
  !s ? "neutral" : s.auto_fail ? "danger" : s.passed ? (s.pct >= 90 ? "success" : "info") : s.pct >= 70 ? "warning" : "danger";

/** m:ss (h:mm:ss past an hour) from milliseconds. */
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/** "Today 10:53", "Yesterday 18:02", "12 Dec 09:14" in the console's time zone. */
export function when(iso: string, now = new Date()) {
  const d = new Date(iso);
  const diff = daysBetween(d, now);
  const timeZone = displayZone();
  const t = d.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  if (diff === 0) return `Today ${t}`;
  if (diff === 1) return `Yesterday ${t}`;
  return `${d.toLocaleDateString("en-GB", { timeZone, day: "numeric", month: "short", ...(partsOf(d).year === partsOf(now).year ? {} : { year: "numeric" }) })} ${t}`;
}

// ---------------------------------------------------------------------------------------------- filters

export const PERIODS = [
  { value: "today", label: "Today", title: "Since midnight" },
  { value: "7", label: "7D", title: "Last 7 days" },
  { value: "30", label: "30D", title: "Last 30 days" },
  { value: "90", label: "90D", title: "Last 90 days" },
] as const;
export type Period = (typeof PERIODS)[number]["value"];

/** The start of a period, on a whole minute so the same period asks the same question twice. */
export function periodStart(p: Period, now = new Date()): string {
  if (p === "today") return startOfDay(now).toISOString();
  const d = new Date(now.getTime() - Number(p) * 86_400_000);
  d.setSeconds(0, 0);
  d.setMinutes(Math.floor(d.getMinutes() / 5) * 5);
  return d.toISOString();
}

export interface CallFilters {
  period: Period; q: string; handled: "" | HandledBy; direction: "" | Direction; mood: "" | Mood | "unrated";
  quality: "" | "passed" | "below" | "review" | "auto_fail" | "unscored"; queue: string; extension: string; ai_agent: string;
  topic: string; language: string; has:string;
}
export const NO_FILTERS: CallFilters = {
  period: "7", q: "", handled: "", direction: "", mood: "", quality: "", queue: "", extension: "", ai_agent: "", topic: "", language: "", has: "",
};
const KEYS = ["q", "handled", "direction", "mood", "quality", "queue", "extension", "ai_agent", "topic", "language", "has"] as const;

/** Filters kept in the page address, so a link or the Back button restores the same list. */
export function filtersFromSearch(sp: URLSearchParams): CallFilters {
  const f: CallFilters = { ...NO_FILTERS };
  const p = sp.get("period");
  if (p && PERIODS.some((x) => x.value === p)) f.period = p as Period;
  for (const k of KEYS) {
    const v = sp.get(k);
    if (v) (f as unknown as Record<string, string>)[k] = v;
  }
  return f;
}
export function filtersToSearch(f: CallFilters, keep?: URLSearchParams): URLSearchParams {
  const sp = new URLSearchParams();
  const view = keep?.get("view");
  if (view) sp.set("view", view);
  if (f.period !== NO_FILTERS.period) sp.set("period", f.period);
  for (const k of KEYS) if (f[k]) sp.set(k, f[k]);
  return sp;
}
/** The API's query for these filters; `only` leaves the narrowing filters out (the period's own totals). */
export function apiQuery(f: CallFilters, opts: { periodOnly?: boolean } = {}): string {
  const sp = new URLSearchParams({ from: periodStart(f.period) });
  if (!opts.periodOnly) for (const k of KEYS) if (f[k]) sp.set(k, f[k].trim());
  return sp.toString();
}
export const activeCount = (f: CallFilters) => KEYS.filter((k) => f[k]).length;

/** One line per segment, for the transcript download. */
export const party=(p:CallRow["from"])=>p.name ? (p.number && !p.name.includes(p.number)? p.name+" ("+p.number+")":p.name):p.number||"Unknown";
export const parties=(c:CallRow)=>party(c.from)+" → "+party(c.to);
export function voiceName(s:Segment,p:Part,c:CallRow){
 switch(s.speaker){case "caller":return party(c.from);case "recipient":return party(c.to);case "unknown":return "Unknown speaker";case "system":return "System";case "customer":return c.customer.name??"Customer";case "ai":return (p.who??"AI agent")+" (AI agent)";default:return p.who??"Agent"}
}
export const phase=(c:CallRow)=>c.processing==="failed"?"Failed":c.processing==="pending"?(c.attempts?"Retrying":"Processing"):c.placeholder?"Legacy placeholder":c.processing==="done"&&!c.has_transcript?"No speech":c.has_transcript&&c.summary?"Ready":c.has_transcript?"Transcript only":c.recorded?"Unprocessed":"No recording";
export function transcriptText(d: CallRecordData): string {
  const who = (s: Segment, p: Part) => voiceName(s,p,d.call);
  const head = [
    `Call ${d.call.call_id}`,
    `${new Date(d.call.started_at).toLocaleString("en-GB", { timeZone: displayZone() })} · ${DIRECTION[d.call.direction]} · ${OUTCOME[d.call.outcome].label}`,
    d.call.direction==="internal"? parties(d.call): `Customer: ${d.call.customer.name ?? "Unknown"} ${d.call.customer.number ?? ""}`.trim(),
    "",
  ];
  const lines = d.parts.flatMap((p) => p.segments.map((s) => `[${clock(s.at_ms)}] ${who(s, p)}: ${s.text}${s.translation ? `\n        (${s.translation})` : ""}`));
  return [...head, ...lines, ""].join("\n");
}
