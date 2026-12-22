import { api, del, patch, post } from "./api";
import { svc } from "./svc";
import { displayZone, parseYmd, partsOf, ymd } from "./zone";

/**
 * Workforce management in the console (ADR 0163): the shapes the API sends, its calls, and the arithmetic the
 * screens share. Days and clock times are the company's.
 */

export type ActivityKind = "break" | "lunch" | "meeting" | "training";
export interface Activity { kind: ActivityKind; /** Minutes from the start of the shift. */ offset: number; minutes: number }
export interface Shift { id: string; agent_id: string; starts_at: string; ends_at: string; activities: Activity[]; note: string | null }
export interface PlannedShift extends Shift { state: "new" | "changed" | "published" }
export interface WorkforceAgent { id: string; name: string; extension: string | null; enabled: boolean; queue_ids: string[] }
export type TimeOffKind = "vacation" | "sick" | "personal" | "other";
export interface TimeOff {
  id: string; agent_id: string; kind: TimeOffKind; starts_at: string; ends_at: string; all_day: boolean; note: string | null;
  status: "pending" | "approved" | "declined" | "cancelled"; decision_note: string | null; created_at: string; decided_at: string | null;
  /** Shifts in the plan at that time (planners' list only). */
  shifts?: number;
}
export interface Trade {
  id: string; kind: "give" | "swap"; from_agent: string; to_agent: string | null; shift_id: string; shift_starts_at: string; shift_ends_at: string;
  return_shift_id: string | null; return_starts_at: string | null; return_ends_at: string | null; note: string | null;
  status: "offered" | "accepted" | "approved" | "declined" | "cancelled"; created_at: string; accepted_at: string | null; closed_at: string | null; closed_note: string | null;
  can_decide?: boolean;
}
export interface Schedule {
  time_zone: string; from: string; days: number; week_start: number; agents: WorkforceAgent[]; queues: Array<{ id: string; name: string; number: string | null }>;
  shifts: PlannedShift[]; removed: Shift[]; time_off: TimeOff[]; unpublished: number;
}
export interface Template { id: string; name: string; start: string; minutes: number; activities: Activity[] }
export interface Settings { sla_target_pct: number; max_occupancy_pct: number; shrinkage_pct: number; adherence_grace_minutes: number; trades_need_approval: boolean }
export interface ShiftInput { start: string; minutes: number; activities: Activity[]; note?: string | null }

export interface Slot { start: string; calls: number; low: number; high: number; aht_seconds: number; agents_answering: number; agents_scheduled: number; actual: number | null }
export interface ForecastDay { date: string; adjustment_pct: number; adjustment_note?: string; calls: number; slots: Slot[] }
export interface QueueForecast {
  id: string; name: string; sla_seconds: number; available: boolean; reason?: string; weeks_used: number; aht_measured: boolean; days: ForecastDay[];
  accuracy: { days_tested: number; from: string; to: string; wape_pct: number; daily_error_pct: number; bias_pct: number } | null;
}
export interface Forecast { from: string; days: number; time_zone: string; settings: Pick<Settings, "sla_target_pct" | "max_occupancy_pct" | "shrinkage_pct">; queues: QueueForecast[] }

export type Expected = "work" | ActivityKind | "time_off" | "off";
export type Actual = "working" | "on_call" | "break" | "meeting" | "away" | "signed_out";
export interface Deviation { from: string; to: string; expected: Expected; actual: Actual; minutes: number }
export interface ShiftAdherence { planned_minutes: number; kept_minutes: number; adherence_pct: number | null; worked_minutes: number; work_planned_minutes: number; deviations: Deviation[] }
export type LiveStatus = "on_schedule" | "grace" | "off_schedule" | "time_off" | "not_scheduled";
export interface LiveRow {
  agent_id: string; name: string; extension: string | null; queue_ids: string[]; status: LiveStatus; expected: Expected; actual: Actual; off_since: string | null;
  next: { at: string; expected: Expected } | null; state: string; reason: string | null; state_since: string | null;
  shift: { starts_at: string; ends_at: string } | null; today: ShiftAdherence | null;
}
export interface HistoryRow {
  agent_id: string; name: string; extension: string | null; planned_minutes: number; kept_minutes: number; adherence_pct: number | null; conformance_pct: number | null;
  shifts: Array<ShiftAdherence & { shift_id: string; starts_at: string; ends_at: string }>;
}
export interface MyWeek {
  time_zone: string; week_start: number; from: string; days: number; agent: { id: string; name: string; extension: string | null } | null;
  shifts: Shift[]; time_off: TimeOff[]; trades: Trade[]; names: Record<string, string>; trades_need_approval: boolean;
  adherence: { adherence_pct: number | null; planned_minutes: number; kept_minutes: number; shifts: HistoryRow["shifts"] } | null;
}
export interface TradeOptions { colleagues: Array<{ id: string; name: string; free: boolean; shifts: Array<{ id: string; starts_at: string; ends_at: string }> }> }
export type TimeOffInput = { kind: TimeOffKind; from: string; to: string; start?: string; end?: string; note?: string | null };

export const ACTIVITY_LABEL: Record<ActivityKind, string> = { break: "Break", lunch: "Lunch", meeting: "Meeting", training: "Training" };
export const TIME_OFF_LABEL: Record<TimeOffKind, string> = { vacation: "Vacation", sick: "Sick leave", personal: "Personal", other: "Other" };
export const EXPECTED_LABEL: Record<Expected, string> = { work: "On queue", ...ACTIVITY_LABEL, time_off: "Time off", off: "Off shift" };
export const ACTUAL_LABEL: Record<Actual, string> = { working: "On queue", on_call: "On a call", break: "On a break", meeting: "In a meeting", away: "Away", signed_out: "Signed out" };

// ------------------------------------------------------------------------------------------------ API
const at = (tid: string, path: string, q: Record<string, string | number> = {}) => {
  const p = new URLSearchParams({ time_zone: displayZone() });
  for (const [k, v] of Object.entries(q)) p.set(k, String(v));
  return `/tenants/${tid}/workforce/${path}?${p}`;
};
const put = <T,>(path: string, body: unknown) => api<T>(path, { method: "PUT", body });

export const workforce = {
  settings: (tid: string) => api<Settings>(at(tid, "settings")),
  saveSettings: (tid: string, b: Settings) => put<Settings>(at(tid, "settings"), b),
  templates: (tid: string) => api<{ items: Template[] }>(at(tid, "templates")),
  saveTemplate: (tid: string, id: string | null, b: Omit<Template, "id">) => (id ? put<Template>(at(tid, `templates/${id}`), b) : post<Template>(at(tid, "templates"), b)),
  deleteTemplate: (tid: string, id: string) => del(at(tid, `templates/${id}`)),
  forecast: (tid: string, from: string, days: number) =>
    svc<Forecast>("reporting", `tenants/${tid}/reporting/forecast/workload?${new URLSearchParams({ from, days: String(days), time_zone: displayZone() })}`),
  adjust: (tid: string, b: { queue_id: string; day: string; percent: number; note: string | null }) => put(at(tid, "forecast-adjustments"), b),
  schedule: (tid: string, from: string, days: number) => api<Schedule>(at(tid, "schedule", { from, days })),
  addShifts: (tid: string, b: ShiftInput & { agent_ids: string[]; dates: string[] }) =>
    post<{ created: number; skipped: Array<{ agent_id: string; date: string; reason: "overlap" | "time_off" }> }>(at(tid, "shifts"), b),
  editShift: (tid: string, id: string, b: ShiftInput & { agent_id: string; date: string }) => patch<Shift>(at(tid, `shifts/${id}`), b),
  deleteShift: (tid: string, id: string) => del(at(tid, `shifts/${id}`)),
  copy: (tid: string, from: string, to: string, days: number) => post<{ created: number; skipped: unknown[] }>(at(tid, "schedule/copy"), { from, to, days }),
  publish: (tid: string, from: string, days: number) => post<{ published: number; removed: number; trades_cancelled: number }>(at(tid, "schedule/publish"), { from, days }),
  live: (tid: string) => api<{ at: string; time_zone: string; grace_minutes: number; items: LiveRow[] }>(at(tid, "adherence")),
  history: (tid: string, from: string, days: number) => api<{ items: HistoryRow[] }>(at(tid, "adherence/history", { from, days })),
  requests: (tid: string) => api<{ time_off: TimeOff[]; trades: Trade[]; names: Record<string, string>; waiting: number }>(at(tid, "requests")),
  addTimeOff: (tid: string, b: TimeOffInput & { agent_id: string }) => post<TimeOff>(at(tid, "time-off"), b),
  decideTimeOff: (tid: string, id: string, approve: boolean, note: string | null) => post<TimeOff>(at(tid, `time-off/${id}/decision`), { approve, note }),
  decideTrade: (tid: string, id: string, approve: boolean, note: string | null) => post<Trade>(at(tid, `trades/${id}/decision`), { approve, note }),
  me: (tid: string, from: string, days: number) => api<MyWeek>(at(tid, "me", { from, days })),
  askTimeOff: (tid: string, b: TimeOffInput) => post<TimeOff>(at(tid, "me/time-off"), b),
  cancelTimeOff: (tid: string, id: string) => post<TimeOff>(at(tid, `me/time-off/${id}/cancel`)),
  tradeOptions: (tid: string, shift: string) => api<TradeOptions>(at(tid, "me/trade-options", { shift_id: shift })),
  offerTrade: (tid: string, b: { shift_id: string; to_agent_id: string | null; return_shift_id: string | null; note: string | null }) => post<Trade>(at(tid, "me/trades"), b),
  acceptTrade: (tid: string, id: string) => post<Trade>(at(tid, `me/trades/${id}/accept`)),
  closeTrade: (tid: string, id: string) => post<Trade>(at(tid, `me/trades/${id}/close`)),
};

// ------------------------------------------------------------------------------------------------ days and times
const pad = (n: number) => String(n).padStart(2, "0");
/** A calendar date some days later, without any time zone. */
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
/** The first day of the week `day` is in; `start` is 0 for Sunday to 6 for Saturday. */
export const weekOf = (day: string, start: number) => addDays(day, -((weekday(day) - start + 7) % 7));
export const daysFrom = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
const fmt = (day: string, o: Intl.DateTimeFormatOptions) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { ...o, timeZone: "UTC" });
/** "Mon 21 Dec" */
export const dayLabel = (day: string) => fmt(day, { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
export const weekLabel = (from: string) => `${fmt(from, { day: "numeric", month: "short" })} – ${fmt(addDays(from, 6), { day: "numeric", month: "short", year: "numeric" })}`;
export const clock = (t: string | number) => { const p = partsOf(t); return `${pad(p.hour)}:${pad(p.minute)}`; };
export const span = (s: { starts_at: string; ends_at: string }) => `${clock(s.starts_at)}–${clock(s.ends_at)}`;
export const minutesOf = (s: { starts_at: string; ends_at: string }) => Math.round((Date.parse(s.ends_at) - Date.parse(s.starts_at)) / 60_000);
export const toMinutes = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h! * 60 + m!; };
/** Clock time `offset` minutes after `start`, both HH:MM (wraps at midnight). */
export const plusMinutes = (start: string, offset: number) => { const t = (((toMinutes(start) + offset) % 1440) + 1440) % 1440; return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; };
/** Minutes from one clock time to the next; an end at or before the start is on the next day. */
export const minutesBetween = (start: string, end: string) => (toMinutes(end) - toMinutes(start) + 1440) % 1440;
export const hoursText = (minutes: number) => { const h = Math.floor(Math.round(minutes) / 60), m = Math.round(minutes) % 60; return h && m ? `${h} h ${m} min` : h || !m ? `${h} h` : `${m} min`; };
/** The days a request for time off covers, in words. */
export function timeOffText(t: Pick<TimeOff, "starts_at" | "ends_at" | "all_day">): string {
  const first = ymd(t.starts_at);
  if (!t.all_day) return `${dayLabel(first)}, ${clock(t.starts_at)}–${clock(t.ends_at)}`;
  const last = ymd(Date.parse(t.ends_at) - 1);
  return first === last ? dayLabel(first) : `${dayLabel(first)} – ${dayLabel(last)}`;
}
export const overlaps = (a: { starts_at: string; ends_at: string }, from: number, to: number) => Date.parse(a.starts_at) < to && Date.parse(a.ends_at) > from;
export const dayWindow = (day: string): [number, number] => [parseYmd(day).getTime(), parseYmd(day, 1).getTime()];

// ------------------------------------------------------------------------------------------------ plan against need
export interface CoverageSlot { start: string; needed: number | null; scheduled: number }

/**
 * People on queue against people needed, per half hour of the forecast's slots. A person counts for the part of the
 * half hour they are planned to answer calls: not during breaks, meetings, training or approved time off.
 *
 * With one queue, everyone in that queue counts (somebody in several queues counts in full in each). With all
 * queues, the need is the sum over the queues and each person counts once.
 */
export function coverage(queues: QueueForecast[], day: string, people: { shifts: Shift[]; time_off: TimeOff[]; agents: WorkforceAgent[] }, queue: string | null): CoverageSlot[] {
  const list = queues.filter((q) => (queue === null || q.id === queue));
  const members = new Set(people.agents.filter((a) => (queue === null ? a.queue_ids.length > 0 : a.queue_ids.includes(queue))).map((a) => a.id));
  const known = list.filter((q) => q.available);
  const starts = known[0]?.days.find((d) => d.date === day)?.slots.map((s) => s.start) ?? halfHours(day);
  const need = new Map<string, number>();
  for (const q of known) for (const s of q.days.find((d) => d.date === day)?.slots ?? []) need.set(s.start, (need.get(s.start) ?? 0) + s.agents_scheduled);
  const first = Date.parse(starts[0] ?? ""), last = Date.parse(starts[starts.length - 1] ?? "") + HALF_HOUR;
  const off = people.time_off.filter((t) => t.status === "approved");
  const work = people.shifts.filter((s) => members.has(s.agent_id) && overlaps(s, first, last)).flatMap((s) => working(s, off.filter((t) => t.agent_id === s.agent_id)));
  return starts.map((start) => {
    const from = Date.parse(start);
    const ms = work.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, from + HALF_HOUR) - Math.max(a, from)), 0);
    return { start, needed: known.length ? need.get(start) ?? 0 : null, scheduled: Math.round((ms / HALF_HOUR) * 10) / 10 };
  });
}

const HALF_HOUR = 1_800_000;
function halfHours(day: string): string[] {
  const [from, to] = dayWindow(day);
  return Array.from({ length: Math.round((to - from) / HALF_HOUR) }, (_, i) => new Date(from + i * HALF_HOUR).toISOString());
}

/** The stretches of a shift in which the person answers calls. */
function working(s: Shift, off: TimeOff[]): Array<[number, number]> {
  const start = Date.parse(s.starts_at);
  const gaps: Array<[number, number]> = [
    ...s.activities.map((a): [number, number] => [start + a.offset * 60_000, start + (a.offset + a.minutes) * 60_000]),
    ...off.map((t): [number, number] => [Date.parse(t.starts_at), Date.parse(t.ends_at)]),
  ].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  let t = start;
  const end = Date.parse(s.ends_at);
  for (const [a, b] of gaps) {
    if (a > t) out.push([t, Math.min(a, end)]);
    t = Math.max(t, b);
  }
  if (t < end) out.push([t, end]);
  return out.filter(([a, b]) => b > a);
}

/** The half hour of a day that is shortest of people, or null when the plan covers the need (half a person is let go). */
export function worstGap(slots: CoverageSlot[]): { start: string; missing: number } | null {
  let worst: { start: string; missing: number } | null = null;
  for (const s of slots) {
    const missing = Math.ceil((s.needed ?? 0) - s.scheduled - 0.5);
    if (missing > 0 && (!worst || missing > worst.missing)) worst = { start: s.start, missing };
  }
  return worst;
}

/** The part of a day worth drawing: from the first to the last half hour with need or people, an hour either side. */
export function busyPart<T extends { needed?: number | null; scheduled?: number; calls?: number; actual?: number | null }>(slots: T[]): T[] {
  const has = (s: T) => (s.needed ?? 0) > 0 || (s.scheduled ?? 0) > 0 || (s.calls ?? 0) >= 0.05 || (s.actual ?? 0) > 0;
  const a = slots.findIndex(has);
  if (a < 0) return slots;
  return slots.slice(Math.max(0, a - 2), slots.findLastIndex(has) + 3);
}
