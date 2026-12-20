import type { Holiday } from "./ivr";

// Compare ISO calendar dates in the schedule's time zone, independent of the browser.
export function nextHolidayRange(h: Holiday, today: string) {
  const last = h.end_date || h.date;
  if (h.recurring !== "yearly") return last < today ? null : { start: h.date, end: last };

  const firstDay = h.date.slice(5);
  const lastDay = last.slice(5);
  const year = Number(today.slice(0, 4));
  // Include ranges already in progress over New Year. A leap day can be eight
  // years away across a century. Match the scheduler's inclusive month/day test.
  for (let y = year - 1; y <= year + 8; y++) {
    const endYear = y + Number(lastDay < firstDay);
    let start = `${y}-${firstDay}`;
    let end = `${endYear}-${lastDay}`;
    if (firstDay === "02-29" && !leap(y)) start = `${y}-03-01`;
    if (lastDay === "02-29" && !leap(endYear)) end = `${endYear}-02-28`;
    if (end >= today && start <= end) return { start, end };
  }
  return null;
}

function leap(y: number) {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}
