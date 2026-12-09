// Business-hours evaluation shared by the simulator, the schedules API and
// (by contract, docs/flow-format.md) the call runtime. In the schedule's own
// time zone, first match wins:
//   1. an active override (from <= now < until; either may be absent) -> its mode
//   2. a holiday covering today -> "open" inside one of its hours, else "holiday"
//   3. today in closed_dates    -> "holiday"
//   4. a weekly window holds now -> "open", else "closed"

import type { Holiday, Schedule, ScheduleOverride, ScheduleState } from "./types.js";

export const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export interface LocalTime {
  /** YYYY-MM-DD */
  date: string;
  /** MM-DD */
  monthDay: string;
  /** sun..sat */
  day: string;
  /** HH:MM */
  hm: string;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function localTime(tz: string, now: Date): LocalTime {
  const parts = Object.fromEntries(fmt(tz).formatToParts(now).map((p) => [p.type, p.value]));
  const day = DAY_KEYS[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday!)]!;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, monthDay: `${parts.month}-${parts.day}`, day, hm: `${parts.hour}:${parts.minute}` };
}

/** Does this holiday cover the local date? Yearly holidays compare month-day (ranges may wrap the new year). */
export function holidayCovers(h: Holiday, lt: LocalTime): boolean {
  const end = h.end_date ?? h.date;
  if (h.recurring === "yearly") {
    const a = h.date.slice(5);
    const b = end.slice(5);
    return a <= b ? lt.monthDay >= a && lt.monthDay <= b : lt.monthDay >= a || lt.monthDay <= b;
  }
  return lt.date >= h.date && lt.date <= end;
}

export interface StateDetail {
  state: ScheduleState;
  /** Why: "override", "holiday", "closed_date", "weekly". */
  source: "override" | "holiday" | "closed_date" | "weekly";
  holiday?: string;
  override_reason?: string;
  local: LocalTime;
}

export function overrideActive(s: Schedule, now: Date): boolean {
  return overrideOn(s.override, now);
}

/** An override is on in [from, until); either end may be absent. A time that does not parse switches it off. */
export function overrideOn(o: ScheduleOverride | undefined | null, now: Date): boolean {
  if (!o) return false;
  if (o.from !== undefined) {
    const f = Date.parse(o.from);
    if (!Number.isFinite(f) || now.getTime() < f) return false;
  }
  if (!o.until) return true;
  const t = Date.parse(o.until);
  return Number.isFinite(t) && now.getTime() < t;
}

export function scheduleDetail(s: Schedule, now: Date): StateDetail {
  const lt = localTime(s.timezone, now);
  if (s.override && overrideActive(s, now)) return { state: s.override.mode, source: "override", override_reason: s.override.reason, local: lt };
  const h = (s.holidays ?? []).find((x) => holidayCovers(x, lt));
  if (h) {
    const open = (h.hours ?? []).some((r) => lt.hm >= r.open && lt.hm < r.close);
    return { state: open ? "open" : "holiday", source: "holiday", holiday: h.name, local: lt };
  }
  if (s.closed_dates?.includes(lt.date)) return { state: "holiday", source: "closed_date", local: lt };
  const open = s.weekly.some((w) => w.days.includes(lt.day) && lt.hm >= w.open && lt.hm < w.close);
  return { state: open ? "open" : "closed", source: "weekly", local: lt };
}

export const scheduleState = (s: Schedule, now: Date): ScheduleState => scheduleDetail(s, now).state;

/** `{schedule, is}`: "closed" matches holidays too. */
export function stateMatches(state: ScheduleState, is: "open" | "closed" | "holiday"): boolean {
  if (is === "open") return state === "open";
  if (is === "closed") return state !== "open";
  return state === "holiday";
}

export function isOpen(s: Schedule, now: Date): boolean {
  return scheduleState(s, now) === "open";
}

/**
 * When the state next changes, looking up to `days` ahead in 1-minute steps
 * aligned to the quarter hour after the first hour (hours are HH:MM, so a
 * change always lands on a minute boundary; scanning per minute for the first
 * day and per 5 minutes after keeps this cheap and exact for usual hours).
 */
export function nextChange(s: Schedule, now: Date, days = 8): { at: string; state: ScheduleState } | null {
  const start = scheduleState(s, now);
  const t0 = Math.floor(now.getTime() / 60_000) * 60_000;
  const limit = t0 + days * 86_400_000;
  let prev = t0;
  for (let t = t0 + 60_000; t <= limit; t += t - t0 < 86_400_000 ? 60_000 : 300_000) {
    const st = scheduleState(s, new Date(t));
    if (st !== start) {
      // Coarse step: walk back to the exact minute.
      let lo = prev;
      while (lo + 60_000 < t && scheduleState(s, new Date(lo + 60_000)) === start) lo += 60_000;
      const at = lo + 60_000;
      return { at: new Date(at).toISOString(), state: scheduleState(s, new Date(at)) };
    }
    prev = t;
  }
  // An override that ends beyond the window still ends.
  if (s.override?.until && overrideActive(s, now)) {
    const end = new Date(Date.parse(s.override.until));
    return { at: end.toISOString(), state: scheduleState({ ...s, override: undefined }, end) };
  }
  return null;
}
