/**
 * The one time zone the console shows times and days in: the company's (reports setting or business hours, worked
 * out by the server and sent with the signed-in user), else the viewer's own. Day boundaries, hour buckets and labels
 * all come from here, so two people looking at "today" see the same calls. Meetings and team chat keep the viewer's
 * own zone.
 */
let company: string | null = null;

const known = (z: string | null | undefined): z is string => {
  if (!z) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; }
};

/** Called when a company's pages open; null (or a zone this browser does not know) means the viewer's own. */
export function setCompanyZone(z: string | null | undefined) { company = known(z) ? z : null; }

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const displayZone = () => company ?? browserZone();
/** "Riyadh time" for Asia/Riyadh, "UTC" for UTC. */
export const zoneName = (z = displayZone()) => (z === "UTC" || z === "Etc/UTC" ? "UTC" : `${z.split("/").pop()!.replace(/_/g, " ")} time`);

export interface DayParts { year: number; /** 0-11 */ month: number; day: number; hour: number; minute: number; second: number }

const formats = new Map<string, Intl.DateTimeFormat>();
/** The calendar date and clock time of an instant in the console's zone. */
export function partsOf(at: Date | number | string, zone = displayZone()): DayParts {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formats.set(zone, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(at))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { year: p.year!, month: p.month! - 1, day: p.day!, hour: p.hour!, minute: p.minute!, second: p.second! };
}

/** The instant of a calendar date (and hour) in the console's zone. Out-of-range days and months roll over, as in Date. */
export function dayStart(year: number, month: number, day: number, hour = 0, zone = displayZone()): Date {
  const wall = Date.UTC(year, month, day, hour);
  const offset = (t: number) => {
    const p = partsOf(t, zone);
    return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - t;
  };
  const first = wall - offset(wall);
  // The second look settles the hours around a clock change.
  return new Date(wall - offset(first));
}

/** Midnight in the console's zone, `days` days from the day of `at`. */
export function startOfDay(at: Date | number | string = new Date(), days = 0): Date {
  const p = partsOf(at);
  return dayStart(p.year, p.month, p.day + days);
}

/** YYYY-MM-DD in the console's zone. */
export function ymd(at: Date | number | string = new Date()): string {
  const p = partsOf(at);
  return `${p.year}-${String(p.month + 1).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Midnight in the console's zone of a YYYY-MM-DD date, `days` later. */
export function parseYmd(s: string, days = 0): Date {
  const [y, m, d] = s.split("-").map(Number);
  return dayStart(y!, m! - 1, d! + days);
}

/** Whole calendar days from `a` to `b` (0 = the same day). */
export function daysBetween(a: Date | number | string, b: Date | number | string): number {
  const x = partsOf(a), y = partsOf(b);
  return Math.round((Date.UTC(y.year, y.month, y.day) - Date.UTC(x.year, x.month, x.day)) / 86_400_000);
}
