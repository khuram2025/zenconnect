import { expect, it } from "vitest";
import { nextHolidayRange } from "@/lib/holiday-dates";

const annual = { name: "Closure", date: "2026-05-26", end_date: "2026-05-31", recurring: "yearly" } as const;
it.each(["2026-12-09", "2027-05-26", "2027-05-27", "2027-05-31"])("keeps the full range visible on %s", (today) => {
  expect(nextHolidayRange(annual, today)).toEqual({ start: "2027-05-26", end: "2027-05-31" });
});
it("rolls forward after the last day only", () => {
  expect(nextHolidayRange(annual, "2027-06-01")?.start).toBe("2028-05-26");
});
it("shows the previous December while the closure continues", () => {
  const h = { ...annual, date: "2025-12-30", end_date: "2026-01-03" };
  expect(nextHolidayRange(h, "2027-01-02")).toEqual({ start: "2026-12-30", end: "2027-01-03" });
});
it("keeps a one-time holiday until its last day", () => {
  const h = { ...annual, recurring: undefined };
  expect(nextHolidayRange(h, "2026-05-31")?.start).toBe(h.date);
  expect(nextHolidayRange(h, "2026-06-01")).toBeNull();
});
it("skips nonexistent leap days", () => {
  const h = { ...annual, date: "2024-02-29", end_date: undefined };
  expect(nextHolidayRange(h, "2096-03-01")).toEqual({ start: "2104-02-29", end: "2104-02-29" });
});
