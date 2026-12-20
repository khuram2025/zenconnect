import { useQuery } from "@tanstack/react-query";
import { svc } from "@/lib/svc";

/**
 * Analytics page plumbing: the time-period picker's values, how they map onto the reporting service's
 * presets (services/reporting, semantic.Presets), and one batched request per screen
 * (POST .../reporting/query/batch). Everything is resolved in the viewer's own time zone, so the charts
 * (reporting) and the call list (web-admin, /analytics/calls) cover exactly the same hours.
 */

export type TimePeriod = "today" | "yesterday" | "7d" | "30d" | "90d" | "wtd" | "mtd" | "lm" | "6m" | "12m" | "ytd" | "custom";
export type Grain = "hour" | "day" | "week" | "month";

export const PERIODS: Array<{ id: TimePeriod; label: string; short: string; preset?: string }> = [
  { id: "today", label: "Today", short: "Today", preset: "today" },
  { id: "yesterday", label: "Yesterday", short: "Yesterday", preset: "yesterday" },
  { id: "7d", label: "Last 7 days", short: "7D", preset: "last_7_days" },
  { id: "30d", label: "Last 30 days", short: "30D", preset: "last_30_days" },
  { id: "90d", label: "Last 90 days", short: "90D", preset: "last_90_days" },
  { id: "6m", label: "Last 6 months", short: "6M", preset: "last_6_months" },
  { id: "12m", label: "Last 12 months", short: "12M", preset: "last_12_months" },
  { id: "wtd", label: "This week", short: "Week", preset: "this_week" },
  { id: "mtd", label: "This month", short: "Month", preset: "this_month" },
  { id: "lm", label: "Last month", short: "Last month", preset: "last_month" },
  { id: "ytd", label: "This year", short: "Year", preset: "this_year" },
  { id: "custom", label: "Custom range", short: "Custom" },
];
export const QUICK: TimePeriod[] = ["today", "7d", "30d", "90d", "6m", "12m"];

export interface PeriodSel { tp: TimePeriod; from?: string; to?: string }

export const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const parseYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y!, m! - 1, d!); };

/** [from, to) in the viewer's zone, the same as the reporting service resolves the preset (week starts Monday). */
export function periodRange(p: PeriodSel, now = new Date()): { from: Date; to: Date } {
  const day = startOfDay(now);
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  const back = (day.getDay() + 6) % 7;
  switch (p.tp) {
    case "today": return { from: day, to: now };
    case "yesterday": return { from: addDays(day, -1), to: day };
    case "7d": return { from: addDays(day, -7), to: day };
    case "30d": return { from: addDays(day, -30), to: day };
    case "90d": return { from: addDays(day, -90), to: day };
    case "6m": return { from: new Date(now.getFullYear(), now.getMonth() - 5, 1), to: now };
    case "12m": return { from: new Date(now.getFullYear(), now.getMonth() - 11, 1), to: now };
    case "wtd": return { from: addDays(day, -back), to: now };
    case "mtd": return { from: month, to: now };
    case "lm": return { from: new Date(now.getFullYear(), now.getMonth() - 1, 1), to: month };
    case "ytd": return { from: new Date(now.getFullYear(), 0, 1), to: now };
    case "custom": {
      const f = p.from ? parseYmd(p.from) : addDays(day, -7);
      const t = p.to ? addDays(parseYmd(p.to), 1) : now;
      return { from: f, to: t };
    }
  }
}

/** The reporting period for a selection: a preset, or inclusive local dates. */
export function reportPeriod(p: PeriodSel): { preset?: string; from?: string; to?: string } {
  if (p.tp === "custom") {
    const { from, to } = periodRange(p);
    return { from: ymd(from), to: ymd(addDays(to, -1)) };
  }
  return { preset: PERIODS.find((x) => x.id === p.tp)!.preset };
}

/** Chart grain that gives a readable number of points (8 to 60). */
export function grainFor(p: PeriodSel): Grain {
  switch (p.tp) {
    case "today": case "yesterday": return "hour";
    case "7d": case "30d": case "wtd": case "mtd": case "lm": return "day";
    case "90d": case "6m": return "week";
    case "12m": case "ytd": return "month";
    case "custom": {
      const { from, to } = periodRange(p);
      const days = (to.getTime() - from.getTime()) / 86_400_000;
      return days <= 2 ? "hour" : days <= 62 ? "day" : days <= 200 ? "week" : "month";
    }
  }
}

export const GRAIN_WORD: Record<Grain, string> = { hour: "hour", day: "day", week: "week", month: "month" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Short axis label for a time bucket ("2026-11-02 09:00" -> "09:00", "2026-11" -> "Nov"). */
export function bucketLabel(v: string, g: Grain, long = false): string {
  if (g === "hour") { const t = v.slice(11, 16); return long ? `${fmtDay(v.slice(0, 10))}, ${t}` : t; }
  if (g === "month") { const [y, m] = v.split("-"); return long ? `${MONTHS[Number(m) - 1]} ${y}` : MONTHS[Number(m) - 1]!; }
  return g === "week" ? (long ? `Week of ${fmtDay(v)}` : fmtDay(v)) : fmtDay(v);
}
const fmtDay = (v: string) => { const [, m, d] = v.split("-"); return `${Number(d)} ${MONTHS[Number(m) - 1]}`; };

export function rangeText(p: PeriodSel): string {
  const { from, to } = periodRange(p);
  const o: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: from.getFullYear() !== to.getFullYear() ? "numeric" : undefined };
  const last = p.tp === "today" || p.tp === "wtd" || p.tp === "mtd" || p.tp === "ytd" || p.tp === "6m" || p.tp === "12m" ? to : addDays(to, -1);
  const a = from.toLocaleDateString("en-GB", o);
  const b = last.toLocaleDateString("en-GB", { ...o, year: "numeric" });
  return ymd(from) === ymd(last) ? b : `${a} – ${b}`;
}

// ---- reporting result shapes (services/reporting/openapi.yaml) ----

export interface RColumn { key: string; label: string; kind: "dimension" | "metric"; unit?: string; entity?: string }
export type Row = Record<string, string | number | null>;
export interface RResult {
  period: { from: string; to: string; time_zone: string; label: string };
  previous_period?: { from: string; to: string; label: string } | null;
  columns: RColumn[];
  rows: Row[];
  totals: Row;
  truncated?: boolean;
}

export interface Spec {
  metrics: string[];
  dimensions?: string[];
  filters?: Array<{ dimension: string; values: string[]; op?: "in" | "not_in" }>;
  compare?: "previous_period";
  sort?: Array<{ field: string; desc?: boolean }>;
  limit?: number;
  period?: { preset?: string; from?: string; to?: string };
}

interface BatchOut { results: Array<{ key: string; result?: RResult; error?: { status: number; detail: string } }> }
export type Batch = Record<string, { result?: RResult; error?: string }>;

const clean = (r: RResult): RResult => ({ ...r, columns: r.columns ?? [], rows: r.rows ?? [], totals: r.totals ?? {} });

/** Runs a screen's queries in one request; refreshes every minute when the period includes now. */
export function useBatch(tid: string, name: string, sel: PeriodSel, queries: Record<string, Spec>, enabled = true) {
  const period = reportPeriod(sel);
  const live = ["today", "wtd", "mtd", "ytd", "6m", "12m"].includes(sel.tp) || sel.tp === "custom";
  return useQuery({
    queryKey: ["analytics", tid, name, period, queries],
    enabled,
    placeholderData: (prev) => prev,
    refetchInterval: live ? 60_000 : false,
    queryFn: async (): Promise<Batch> => {
      const body = { period, time_zone: viewerZone(), queries: Object.entries(queries).map(([key, query]) => ({ key, query })) };
      const out = await svc<BatchOut>("reporting", `tenants/${tid}/reporting/query/batch`, { method: "POST", body });
      const b: Batch = {};
      for (const r of out.results ?? []) b[r.key] = { result: r.result ? clean(r.result) : undefined, error: r.error?.detail };
      return b;
    },
  });
}

/** A number from a row (null when absent). */
export const num = (row: Row | undefined, k: string): number | null => {
  const v = row?.[k];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** Values of one metric along a time-dimension result. */
export const seriesOf = (r: RResult | undefined, metric: string): Array<number | null> => (r?.rows ?? []).map((row) => num(row, metric));
export const labelsOf = (r: RResult | undefined, dim: string): string[] => (r?.rows ?? []).map((row) => String(row[dim] ?? ""));

/** Does higher mean better for this metric? Decides the colour of a change arrow. */
export const UP_IS_GOOD: Record<string, boolean> = {
  calls: true, calls_inbound: true, calls_outbound: true, calls_internal: true, calls_answered: true, calls_missed: false,
  call_answer_rate_pct: true, inbound_answer_rate_pct: true, avg_ring_seconds: false, avg_call_talk_seconds: true,
  total_call_talk_seconds: true, offered: true, answered: true, abandoned: false, service_level_pct: true, abandon_rate_pct: false,
  answer_rate_pct: true, asa_seconds: false, aht_seconds: false, avg_abandon_wait_seconds: false, max_wait_seconds: false,
  handled: true, offers_missed: false, offer_answer_rate_pct: true, occupancy_pct: true, utilization_pct: true,
  avg_talk_seconds: true, avg_acw_seconds: false, logged_in_seconds: true, away_seconds: false, overflowed: false,
  short_abandoned: false, max_call_talk_seconds: true,
  conversations: true, conversations_resolved: true, conversation_resolution_rate_pct: true, ai_resolution_rate_pct: true,
  resolved_by_ai: true, resolved_by_agent: true, csat_avg: true, conversations_rated: true, fcr_rate_pct: true,
  conversation_avg_handle_seconds: false,
  survey_csat_avg: true, survey_satisfied_pct: true, surveys_sent: true, survey_response_rate_pct: true, surveys_answered: true,
  surveys_declined: false,
};
