// Public-holiday suggestions for shared schedules. Admins pick from these and
// can edit every date. Fixed and rule-based holidays are computed exactly;
// Islamic holidays use the tabular Islamic calendar and are marked
// `estimated`, because the real dates follow the moon sighting or the Umm
// al-Qura calendar announced in each country and can move by a day or two.

import type { Holiday } from "../flow/types.js";

export interface SuggestedHoliday extends Holiday {
  /** True when the date is computed, not announced (lunar holidays). */
  estimated?: boolean;
}

export interface HolidayPack {
  country: string;
  name: string;
  timezone: string;
  /** Typical working week, for the "new schedule" default. */
  weekend: string[];
  holidays: (year: number) => SuggestedHoliday[];
}

// ---------- calendar arithmetic ----------

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

/** nth (1-based) weekday (0 = Sunday) of a month; n = -1 is the last. */
function nthWeekday(y: number, m: number, weekday: number, n: number): Date {
  if (n > 0) {
    const first = utc(y, m, 1);
    return addDays(first, ((weekday - first.getUTCDay() + 7) % 7) + (n - 1) * 7);
  }
  const last = utc(y, m + 1, 0);
  return addDays(last, -((last.getUTCDay() - weekday + 7) % 7));
}

/** Western Easter Sunday (anonymous Gregorian algorithm). */
export function easter(y: number): Date {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(y, month, day);
}

// Tabular Islamic calendar (civil epoch, 16 July 622 Julian).
const ISLAMIC_EPOCH = 1948439.5;
function islamicToJd(y: number, m: number, d: number): number {
  return d + Math.ceil(29.5 * (m - 1)) + (y - 1) * 354 + Math.floor((3 + 11 * y) / 30) + ISLAMIC_EPOCH - 1;
}
function jdToDate(jd: number): Date {
  return new Date(Math.round((jd - 2440587.5) * 86_400_000));
}
function dateToJd(d: Date): number {
  return d.getTime() / 86_400_000 + 2440587.5;
}
function islamicYearOf(d: Date): number {
  return Math.floor((30 * (dateToJd(d) - ISLAMIC_EPOCH) + 10646) / 10631);
}

/** Gregorian date of an Islamic date, for every Islamic year that lands it inside `year`. */
function islamic(year: number, month: number, day: number): Date[] {
  const out: Date[] = [];
  const first = islamicYearOf(utc(year, 1, 1));
  for (let iy = first - 1; iy <= first + 1; iy++) {
    const d = jdToDate(islamicToJd(iy, month, day) + 0.5);
    if (d.getUTCFullYear() === year) out.push(utc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()));
  }
  return out;
}

const day = (name: string, d: Date, extra: Partial<SuggestedHoliday> = {}): SuggestedHoliday => ({ name, date: ymd(d), ...extra });
const span = (name: string, d: Date, days: number, extra: Partial<SuggestedHoliday> = {}): SuggestedHoliday =>
  days > 1 ? { name, date: ymd(d), end_date: ymd(addDays(d, days - 1)), ...extra } : day(name, d, extra);
const fixed = (name: string, y: number, m: number, d: number, days = 1) => span(name, utc(y, m, d), days);
const lunar = (name: string, y: number, m: number, d: number, days = 1): SuggestedHoliday[] =>
  islamic(y, m, d).map((x) => span(name, x, days, { estimated: true }));

/** US/UK rule: a holiday on Saturday is observed Friday (US) / Monday (UK), Sunday on Monday. */
function observedUs(name: string, d: Date): SuggestedHoliday {
  const wd = d.getUTCDay();
  if (wd === 6) return day(`${name} (observed)`, addDays(d, -1));
  if (wd === 0) return day(`${name} (observed)`, addDays(d, 1));
  return day(name, d);
}

const eidFitr = (y: number, days = 3) => lunar("Eid al-Fitr", y, 10, 1, days);
const arafat = (y: number) => lunar("Arafat Day", y, 12, 9);
const eidAdha = (y: number, days = 3) => lunar("Eid al-Adha", y, 12, 10, days);
const hijriNewYear = (y: number) => lunar("Islamic New Year", y, 1, 1);
const mawlid = (y: number) => lunar("Prophet's Birthday", y, 3, 12);

const sortByDate = (h: SuggestedHoliday[]) => h.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));

export const HOLIDAY_PACKS: Record<string, HolidayPack> = {
  ae: {
    country: "ae",
    name: "United Arab Emirates",
    timezone: "Asia/Dubai",
    weekend: ["sat", "sun"],
    holidays: (y) =>
      sortByDate([
        fixed("New Year's Day", y, 1, 1),
        ...eidFitr(y),
        ...arafat(y),
        ...eidAdha(y),
        ...hijriNewYear(y),
        ...mawlid(y),
        fixed("Commemoration Day", y, 12, 1),
        fixed("National Day", y, 12, 2, 2),
      ]),
  },
  sa: {
    country: "sa",
    name: "Saudi Arabia",
    timezone: "Asia/Riyadh",
    weekend: ["fri", "sat"],
    holidays: (y) => sortByDate([fixed("Founding Day", y, 2, 22), ...eidFitr(y, 4), ...arafat(y), ...eidAdha(y, 3), fixed("National Day", y, 9, 23)]),
  },
  qa: {
    country: "qa",
    name: "Qatar",
    timezone: "Asia/Qatar",
    weekend: ["fri", "sat"],
    holidays: (y) =>
      sortByDate([
        day("National Sports Day", nthWeekday(y, 2, 2, 2)),
        ...eidFitr(y),
        ...arafat(y),
        ...eidAdha(y),
        fixed("National Day", y, 12, 18),
      ]),
  },
  kw: {
    country: "kw",
    name: "Kuwait",
    timezone: "Asia/Kuwait",
    weekend: ["fri", "sat"],
    holidays: (y) =>
      sortByDate([
        fixed("New Year's Day", y, 1, 1),
        fixed("National Day", y, 2, 25),
        fixed("Liberation Day", y, 2, 26),
        ...eidFitr(y),
        ...arafat(y),
        ...eidAdha(y),
        ...hijriNewYear(y),
        ...mawlid(y),
      ]),
  },
  bh: {
    country: "bh",
    name: "Bahrain",
    timezone: "Asia/Bahrain",
    weekend: ["fri", "sat"],
    holidays: (y) =>
      sortByDate([
        fixed("New Year's Day", y, 1, 1),
        fixed("Labour Day", y, 5, 1),
        ...eidFitr(y),
        ...arafat(y),
        ...eidAdha(y),
        ...hijriNewYear(y),
        ...lunar("Ashura", y, 1, 9, 2),
        ...mawlid(y),
        fixed("National Day", y, 12, 16, 2),
      ]),
  },
  om: {
    country: "om",
    name: "Oman",
    timezone: "Asia/Muscat",
    weekend: ["fri", "sat"],
    holidays: (y) => sortByDate([...eidFitr(y), ...arafat(y), ...eidAdha(y), ...hijriNewYear(y), ...mawlid(y), fixed("National Day", y, 11, 20, 2)]),
  },
  pk: {
    country: "pk",
    name: "Pakistan",
    timezone: "Asia/Karachi",
    weekend: ["sat", "sun"],
    holidays: (y) =>
      sortByDate([
        fixed("Kashmir Solidarity Day", y, 2, 5),
        fixed("Pakistan Day", y, 3, 23),
        fixed("Labour Day", y, 5, 1),
        fixed("Youm-e-Takbeer", y, 5, 28),
        fixed("Independence Day", y, 8, 14),
        fixed("Iqbal Day", y, 11, 9),
        fixed("Quaid-e-Azam Day", y, 12, 25),
        ...eidFitr(y),
        ...eidAdha(y),
        ...lunar("Ashura", y, 1, 9, 2),
        ...lunar("Eid Milad-un-Nabi", y, 3, 12),
      ]),
  },
  eg: {
    country: "eg",
    name: "Egypt",
    timezone: "Africa/Cairo",
    weekend: ["fri", "sat"],
    holidays: (y) =>
      sortByDate([
        fixed("Coptic Christmas", y, 1, 7),
        fixed("Revolution Day (25 January)", y, 1, 25),
        fixed("Sinai Liberation Day", y, 4, 25),
        fixed("Labour Day", y, 5, 1),
        fixed("June 30 Revolution", y, 6, 30),
        fixed("Revolution Day (23 July)", y, 7, 23),
        fixed("Armed Forces Day", y, 10, 6),
        ...eidFitr(y),
        ...arafat(y),
        ...eidAdha(y),
        ...hijriNewYear(y),
        ...mawlid(y),
      ]),
  },
  us: {
    country: "us",
    name: "United States (federal)",
    timezone: "America/New_York",
    weekend: ["sat", "sun"],
    holidays: (y) =>
      sortByDate([
        observedUs("New Year's Day", utc(y, 1, 1)),
        day("Martin Luther King Jr. Day", nthWeekday(y, 1, 1, 3)),
        day("Washington's Birthday", nthWeekday(y, 2, 1, 3)),
        day("Memorial Day", nthWeekday(y, 5, 1, -1)),
        observedUs("Juneteenth", utc(y, 6, 19)),
        observedUs("Independence Day", utc(y, 7, 4)),
        day("Labor Day", nthWeekday(y, 9, 1, 1)),
        day("Columbus Day", nthWeekday(y, 10, 1, 2)),
        observedUs("Veterans Day", utc(y, 11, 11)),
        day("Thanksgiving Day", nthWeekday(y, 11, 4, 4)),
        observedUs("Christmas Day", utc(y, 12, 25)),
      ]),
  },
  gb: {
    country: "gb",
    name: "United Kingdom (England and Wales)",
    timezone: "Europe/London",
    weekend: ["sat", "sun"],
    holidays: (y) => {
      const e = easter(y);
      const sub = (name: string, d: Date, taken: Set<string>): SuggestedHoliday => {
        let x = d;
        while (x.getUTCDay() === 0 || x.getUTCDay() === 6 || taken.has(ymd(x))) x = addDays(x, 1);
        taken.add(ymd(x));
        return day(x.getTime() === d.getTime() ? name : `${name} (substitute day)`, x);
      };
      const taken = new Set<string>();
      const xmas = sub("Christmas Day", utc(y, 12, 25), taken);
      const boxing = sub("Boxing Day", utc(y, 12, 26), taken);
      return sortByDate([
        sub("New Year's Day", utc(y, 1, 1), new Set()),
        day("Good Friday", addDays(e, -2)),
        day("Easter Monday", addDays(e, 1)),
        day("Early May bank holiday", nthWeekday(y, 5, 1, 1)),
        day("Spring bank holiday", nthWeekday(y, 5, 1, -1)),
        day("Summer bank holiday", nthWeekday(y, 8, 1, -1)),
        xmas,
        boxing,
      ]);
    },
  },
};

export function holidayPackList() {
  return Object.values(HOLIDAY_PACKS).map((p) => ({ country: p.country, name: p.name, timezone: p.timezone, weekend: p.weekend }));
}

export function suggestHolidays(country: string, year: number): SuggestedHoliday[] | null {
  const p = HOLIDAY_PACKS[country.toLowerCase()];
  return p ? p.holidays(year) : null;
}
