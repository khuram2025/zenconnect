// Shapes from services/conv-intel/openapi.yaml and services/recordings/openapi.yaml,
// as the console reads them through the service proxy (/api/v1/svc/<service>/...).

export type Speaker = "customer" | "agent" | "system" | "unknown";

export interface TranscriptLine { seq: number; speaker: Speaker; text: string; lang?: string; start_ms: number; end_ms: number; confidence?: number }

export interface Conversation {
  id: string; call_id: string; channel: string; status: "live" | "ended"; agent_extension: string | null; queue_id: string | null;
  direction: string | null; language: string | null; source: "live" | "recording" | "api"; started_at: string; ended_at: string | null;
  customer_sentiment: number | null; redactions?: Record<string, number>; post_call_status: "none" | "pending" | "done" | "failed";
}

export interface CallSummary { summary: string; disposition: string | null; fields: Record<string, string>; method: string; status: "draft" | "confirmed" }

export interface ActionItem { owner: "agent" | "customer" | "company"; text: string; due?: string }
export interface TrackerHit { tracker_id: string; name: string; kind: string; count: number; first_ms: number; speakers: string[]; seqs: number[] }

export interface CallInsights {
  customer_talk_ms: number; agent_talk_ms: number; silence_ms: number; overtalk_ms: number; longest_silence_ms: number;
  longest_agent_monologue_ms: number; agent_talk_ratio: number | null; interruptions: number; reason: string; topics: string[];
  action_items: ActionItem[]; tracker_hits: TrackerHit[]; method: "model" | "rules"; model: string | null; computed_at: string;
}

export interface EvaluationBrief { id: string; scorecard_name: string; score_pct: number; passed: boolean; status: string; needs_review: boolean }

export interface ConversationView {
  conversation: Conversation; segments: TranscriptLine[] | null; summary: CallSummary | null; insights: CallInsights | null;
  evaluations: EvaluationBrief[] | null;
}

export interface Answer {
  criterion_id: string; value: string; score: number | null; reason?: string; source: "rule" | "ai" | "human" | "missing"; needs_review: boolean;
  evidence?: Array<{ seq?: number; at_ms?: number; quote: string }>;
}

export interface Evaluation {
  id: string; conversation_id: string; call_id: string; scorecard_id: string; scorecard_name: string; scorecard_version: number;
  agent_extension: string | null; ai_agent_id?: string | null; status: "auto" | "reviewed" | "disputed" | "resolved"; evaluator: "ai" | "human"; score_pct: number;
  passed: boolean; auto_fail: boolean; needs_review: boolean; answers?: Answer[] | null; overrides?: Answer[] | null;
  sections?: Array<{ id: string; name: string; score_pct: number | null }> | null; evaluated_at: string;
  history?: Array<{ kind: string; by_user: string | null; by_role: string | null; comment: string | null; score_pct: number | null; created_at: string }> | null;
}

export interface Criterion { id: string; label: string; method: string; type?: "yes_no" | "scale"; scale_max?: number; na_allowed?: boolean; auto_fail?: boolean; question?: string }
export interface Scorecard { id: string; name: string; current_version: number; definition: { name: string; pass_pct?: number; sections: Array<{ id: string; name: string; criteria: Criterion[] }> } }

export interface AgentScore {
  agent_extension: string; evaluations: number; avg_score_pct: number; pass_rate: number; auto_fails: number; needs_review: number; disputed: number;
  avg_customer_sentiment: number | null; avg_agent_talk_ratio: number | null; sections: Record<string, number> | null; prev_avg_score_pct: number | null;
}

/** One AI agent's quality over a period (conv-intel quality/ai-agents: AI-handled conversations, migration 100). */
export interface AIAgentScore {
  ai_agent_id: string; evaluations: number; conversations: number; avg_score_pct: number; pass_rate: number; auto_fails: number;
  needs_review: number; contained: number; handed_over: number; abandoned: number; avg_customer_sentiment: number | null;
  sections: Record<string, number> | null; prev_avg_score_pct: number | null;
}

export interface Count { label: string; count: number }
export interface Overview {
  calls: number; with_transcript: number; avg_agent_talk_ratio: number | null; avg_silence_pct: number | null; avg_customer_sentiment: number | null;
  negative_calls: number; avg_score_pct: number | null; evaluations: number; needs_review: number;
  topics: Count[]; reasons: Count[]; trackers: Count[]; dispositions: Count[];
}

export interface TranscriptHit {
  conversation_id: string; call_id: string; channel: string; agent_extension: string | null; queue_id: string | null; direction: string | null;
  started_at: string; matches: number; snippets: Array<{ seq: number; speaker: Speaker; start_ms: number; text: string }>;
}

export interface Tracker { id: string; name: string; kind: string; speaker?: "any" | "customer" | "agent"; phrases: string[] }

/** conv-intel tenant settings: only the fields these screens edit are typed; the rest is sent back unchanged. */
export interface InsightSettings { mode: "live" | "post_call" | "off"; recording_transcripts?: "replace_mono" | "always" | "never"; trackers?: Tracker[]; [k: string]: unknown }

export interface RecordingPolicy {
  mode: "always" | "selected" | "on_demand" | "off";
  directions: { inbound: boolean; outbound: boolean; internal: boolean };
  queue_ids: string[]; extensions: string[]; internal_extensions?: string[] | null; exclude_extensions: string[];
  agent_controls: { start: boolean; pause: boolean; stop: boolean };
  retention_days: number;
}

export interface RecordingRow {
  id: string; call_id: string; status: "recording" | "paused" | "ready" | "missing" | "deleted"; reason: string; direction: string | null;
  channel_roles: string[] | null; channels: number | null; duration_sec: number | null; size_bytes: number | null; sha256: string | null;
  queue_id: string | null; agent_extension: string | null; extensions: string[] | null; started_at: string; ready_at: string | null;
  legal_hold: boolean; legal_hold_reason: string | null; legal_hold_by: string | null; legal_hold_at: string | null;
  deleted_at: string | null; deleted_reason: string | null; delete_after: string | null;
}

export interface CallRecordingState {
  live: boolean; state: "none" | "recording" | "paused" | "stopped"; recording: RecordingRow | null;
  /** A payment holds the recording; it goes on by itself when the payment is done. */
  payment?: boolean;
  controls: { start: boolean; pause: boolean; resume: boolean; stop: boolean };
}

/** Encryption at rest of the company's call and screen recordings (docs/adr/0167). */
export interface RecordingEncryption {
  mode: "off" | "on" | "decrypt"; ready: boolean; total: number; encrypted: number; failed: number; last_error: string | null;
}

/** Screen recording (docs/adr/0169). Times are the recordings service's clock. */
export interface ScreenPolicy {
  mode: "off" | "selected" | "always"; queue_ids: string[]; extensions: string[]; retention_days: number; max_height: number; fps: number; notice: string;
}
export interface ScreenConsent { user_id: string; name?: string | null; decision: "accepted" | "declined" | "withdrawn"; notice_hash: string; at: string }
export interface ScreenPart { id: string; user_id: string; user_name: string | null; extension: string | null; mime: string; started_at: string; ended_at: string; size_bytes: number }
export interface ScreenPause { kind: "payment" | "agent" | "stopped"; started_at: string; ended_at: string | null }
export interface ScreenCall { audio_started_at: string; parts: ScreenPart[]; pauses: ScreenPause[]; legal_hold: boolean; delete_after: string | null }

export const SPEAKER_LABEL: Record<Speaker, string> = { customer: "Customer", agent: "Agent", system: "System", unknown: "Speaker" };

/** Lines that were never transcribed come back as null from the service: make every list a list. */
export const list = <T,>(v: T[] | null | undefined): T[] => v ?? [];

/** "«word»" marks from the search API, split into plain and highlighted parts. */
export function marks(text: string): Array<{ t: string; hit: boolean }> {
  const out: Array<{ t: string; hit: boolean }> = [];
  const re = /«([^»]*)»/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ t: text.slice(last, m.index), hit: false });
    out.push({ t: m[1]!, hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ t: text.slice(last), hit: false });
  return out;
}

/** Index of the line being heard at `ms`, or -1. */
export function lineAt(lines: TranscriptLine[], ms: number): number {
  let hit = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.speaker === "system") continue;
    if (l.start_ms <= ms) hit = i;
    else break;
  }
  if (hit >= 0 && ms > lines[hit]!.end_ms + 1500) return -1;
  return hit;
}

/** A 0..1 ratio as a percentage. */
export const ratioPct = (r: number | null | undefined) => (r === null || r === undefined ? "–" : `${Math.round(r * 100)}%`);
/** A score already in percent (0..100). */
export const scorePct = (p: number | null | undefined) => (p === null || p === undefined ? "–" : `${Math.round(p)}%`);
export const scoreTone = (p: number | null | undefined): "neutral" | "success" | "warning" | "danger" =>
  p === null || p === undefined ? "neutral" : p >= 85 ? "success" : p >= 70 ? "warning" : "danger";
