// Shapes and helpers for the IVR studio service (services/ivr-studio/openapi.yaml):
// digital receptionist chat, shared business hours, holidays and recorded prompts.
// All calls go through the console's service proxy, /api/v1/svc/ivr-studio/...
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { svc, useServiceAvailable } from "@/lib/svc";
import type { Extension, Page } from "@/lib/types";

export const ivr = <T,>(tid: string, path: string, init: { method?: string; body?: unknown } = {}) =>
  svc<T>("ivr-studio", `tenants/${tid}/ivr/${path.replace(/^\//, "")}`, init);

// ---- flows ----
export interface IvrFlowRecord {
  id: string; name: string; description: string | null; latest_version: number; published_version: number | null;
  published_at: string | null; created_at: string; updated_at: string;
}
export interface Validation { ok: boolean; errors: number; warnings: number; issues: Array<{ severity: "error" | "warning"; code: string; path: string; message: string }> }

/** Receptionist flows are saved with this description prefix, so the console can list them apart from canvas flows. */
export const RECEPTIONIST_PREFIX = "Digital receptionist";
export const isReceptionist = (f: Pick<IvrFlowRecord, "description">) => !!f.description?.startsWith(RECEPTIONIST_PREFIX);

// ---- receptionist chat (POST /assistant) ----
export type Target =
  | { type: "queue"; queue: string }
  | { type: "extension"; extension: string }
  | { type: "voicemail"; extension: string }
  | { type: "ai_agent"; agent: string }
  | { type: "external"; number: string }
  | { type: "menu" }
  | { type: "hangup" };

export interface ReceptionistSpec {
  kind: "receptionist"; version: 1; name: string; company?: string; languages: string[];
  hours: { mode: "always" } | { mode: "shared"; schedule_id: string; schedule_name?: string } | { mode: "own"; timezone: string; weekly: ScheduleWindow[]; holidays: Holiday[] };
  numbers: string[];
  [k: string]: unknown;
}

export type AssistantAction =
  | { type: "assign_number"; e164: string; did_id?: string; previous?: string }
  | { type: "add_holidays"; schedule_id: string; schedule_name?: string; holidays: Holiday[] }
  | { type: "publish" }
  | { type: "set_override"; schedule_id: string; mode: "open" | "closed" | "holiday"; until?: string; reason?: string }
  | { type: "clear_override"; schedule_id: string };

export interface TestResult { name: string; ok: boolean; failures: string[]; outcome: string; target: string | null }
export interface AssistantReply {
  reply: string;
  spec: ReceptionistSpec;
  actions: AssistantAction[];
  suggestions: string[];
  summary: string[];
  understood_by: string;
  notes: string[];
  flow_id: string | null;
  flow: { name: string; schedules?: Record<string, unknown>; [k: string]: unknown };
  validation: Validation;
  test_run: { passed: number; failed: number; coverage: number; results: TestResult[] } | null;
}

export interface SimStep { node_id: string; type: string; say?: string; input?: string; port?: string; note?: string }
export interface SimResult { outcome: string; end_node: string | null; target?: string; language?: string; steps: SimStep[]; error?: string }

// ---- business hours ----
export interface ScheduleWindow { days: string[]; open: string; close: string }
export interface TimeRange { open: string; close: string }
export interface Holiday { name: string; date: string; end_date?: string; recurring?: "yearly"; hours?: TimeRange[]; estimated?: boolean }
export type ScheduleStateName = "open" | "closed" | "holiday";
export interface ScheduleOverride { mode: ScheduleStateName; until?: string; reason?: string; set_by?: string; set_at?: string }
export interface ScheduleState {
  at: string; state: ScheduleStateName; source: string; holiday?: string; override_reason?: string;
  local_date: string; local_time: string; next_change: { at: string; state: ScheduleStateName } | null;
}
export interface ScheduleRecord {
  id: string; name: string; description: string | null; timezone: string; weekly: ScheduleWindow[]; holidays: Holiday[];
  override: ScheduleOverride | null; updated_at: string; current: ScheduleState; used_by?: Array<{ flow_id: string; name: string }>;
}
export interface HolidayPack { country: string; name: string; timezone: string; weekend: string[] }

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const DAY_LABEL: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };

export const STATE_LOOK: Record<ScheduleStateName, { label: string; tone: "success" | "neutral" | "warning"; dot: string }> = {
  open: { label: "Open", tone: "success", dot: "bg-success" },
  closed: { label: "Closed", tone: "neutral", dot: "bg-muted-fg" },
  holiday: { label: "Holiday", tone: "warning", dot: "bg-warning" },
};

/** "Closes at 18:00 today" style line, in the schedule's own time zone. */
export function nextChangeText(s: ScheduleState, timezone: string): string | null {
  if (!s.next_change) return null;
  const at = new Date(s.next_change.at);
  const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { timeZone: timezone, ...o }).format(at);
  const day = fmt({ year: "numeric", month: "2-digit", day: "2-digit" });
  const today = new Intl.DateTimeFormat(undefined, { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const when = day === today ? `${fmt({ hour: "2-digit", minute: "2-digit", hour12: false })} today` : `${fmt({ weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}`;
  const verb = s.next_change.state === "open" ? "Opens" : s.next_change.state === "holiday" ? "Holiday from" : "Closes";
  return `${verb} ${when}`;
}

export function sourceText(s: ScheduleState): string {
  if (s.source === "override") return s.override_reason ? `Switched by hand: ${s.override_reason}` : "Switched by hand";
  if (s.holiday) return s.holiday;
  if (s.source === "holiday" || s.source === "closed_date") return "Day off";
  return "Normal hours";
}

export const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC", "Asia/Dubai", "Asia/Riyadh", "Asia/Karachi", "Europe/London", "America/New_York"];
  }
}

// ---- recorded prompts ----
export interface PromptMeta { id: string; name: string; language: string; description: string | null; sample_rate: number; duration_ms: number; size_bytes: number; sha256: string; updated_at: string }
export const promptAudioUrl = (tid: string, p: Pick<PromptMeta, "name" | "language" | "sha256">) =>
  `/api/v1/svc/ivr-studio/tenants/${tid}/ivr/prompts/${encodeURIComponent(p.name)}/${encodeURIComponent(p.language)}/audio?v=${p.sha256.slice(0, 12)}`;

// ---- what the receptionist can send calls to ----
interface AcdQueue { id: string; name: string; display_name: string; number: string | null }
export interface Did { id: string; e164: string; trunk_id: string | null; target_type: string; target_value: string; description: string | null; enabled: boolean }

// PBX control interprets 80xx as an ACD number. A numeric name alone cannot
// make an unassigned number valid, even if it happens to look like a queue.
export const isQueueNumber = (value: string) => /^80[0-9]{2}$/.test(value);
export function queueTargets(queues: Array<{ name: string; number: string | null }>) {
  const keys = new Set<string>();
  for (const q of queues) {
    if (!isQueueNumber(q.name)) keys.add(q.name);
    if (q.number && isQueueNumber(q.number)) keys.add(q.number);
  }
  return [...keys];
}

/** Queues, extensions and phone numbers of the tenant, for the assistant's context and number assignment. */
export function useRoutingContext(tid: string) {
  const acd = useServiceAvailable("acd");
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], enabled: acd, queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
  const dids = useQuery({ queryKey: ["dids", tid], queryFn: () => api<Page<Did>>(`/tenants/${tid}/dids`) });
  return {
    ready: !exts.isLoading && !dids.isLoading && (!acd || !queues.isLoading),
    queues: (queues.data?.items ?? []).map((q) => ({ name: q.name, number: q.number, label: q.display_name || q.name })),
    extensions: (exts.data?.items ?? []).map((e) => ({ number: e.extension, name: e.display_name ?? e.user_name ?? null })),
    dids: dids.data?.items ?? [],
  };
}
