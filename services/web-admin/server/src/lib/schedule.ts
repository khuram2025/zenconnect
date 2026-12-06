/**
 * Business-hours evaluation, the same rules as services/ivr-studio/docs/flow-format.md ("Schedules"):
 * in the schedule's time zone, first match wins: an active override, a holiday covering today
 * (open only inside its hours), closed_dates, then a weekly window.
 */

export type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export interface Window { days: Day[]; open: string; close: string }
export interface Holiday { name?: string; date: string; end_date?: string; recurring?: "yearly"; hours?: Array<{ open: string; close: string }> }
export interface ScheduleDoc {
  timezone: string;
  weekly: Window[];
  holidays?: Holiday[];
  closed_dates?: string[];
  override?: { mode: "open" | "closed" | "holiday"; until?: string | null } | null;
}
export type ScheduleState = "open" | "closed" | "holiday";

/** Local date (YYYY-MM-DD), weekday and minutes after midnight of `at` in `tz`. */
export function localParts(at: Date, tz: string): { date: string; day: Day; minutes: number } {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    day: String(p.weekday).toLowerCase().slice(0, 3) as Day,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

const mins = (hhmm: string) => {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
/** close "24:00" or "00:00" after open means end of day. */
const inside = (minutes: number, open: string, close: string) => {
  const o = mins(open);
  let c = mins(close);
  if (c === 0 || c <= o) c = c === 0 ? 1440 : c;
  return minutes >= o && minutes < c;
};

function holidayCovers(h: Holiday, date: string): boolean {
  const end = h.end_date ?? h.date;
  if (h.recurring === "yearly") {
    const md = date.slice(5);
    const s = h.date.slice(5);
    const e = end.slice(5);
    return s <= e ? md >= s && md <= e : md >= s || md <= e; // a range may cross the new year
  }
  return date >= h.date && date <= end;
}

export function evaluate(doc: ScheduleDoc, at: Date = new Date()): ScheduleState {
  const o = doc.override;
  if (o && (!o.until || at < new Date(o.until))) return o.mode;
  const { date, day, minutes } = localParts(at, doc.timezone);
  for (const h of doc.holidays ?? []) {
    if (!holidayCovers(h, date)) continue;
    return (h.hours ?? []).some((w) => inside(minutes, w.open, w.close)) ? "open" : "holiday";
  }
  if ((doc.closed_dates ?? []).includes(date)) return "holiday";
  return doc.weekly.some((w) => w.days.includes(day) && inside(minutes, w.open, w.close)) ? "open" : "closed";
}
