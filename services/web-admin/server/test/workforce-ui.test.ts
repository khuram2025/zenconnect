import { afterEach, describe, expect, it } from "vitest";
import {
  busyPart, coverage, dayLabel, hoursText, minutesBetween, plusMinutes, timeOffText, weekOf, worstGap,
  type QueueForecast, type Shift, type TimeOff, type WorkforceAgent,
} from "@/lib/workforce";
import { setCompanyZone } from "@/lib/zone";

// The arithmetic behind the Workforce screens (ADR 0036).

const DAY = "2027-01-04"; // a Monday
const slot = (i: number) => new Date(Date.UTC(2027, 0, 4, 0, i * 30)).toISOString();
const queue = (id: string, need: Record<number, number>, available = true): QueueForecast => ({
  id, name: id, sla_seconds: 20, available, weeks_used: 8, aht_measured: true, accuracy: null,
  days: available ? [{ date: DAY, adjustment_pct: 0, calls: 1, slots: Array.from({ length: 48 }, (_, i) => ({ start: slot(i), calls: need[i] ? 1 : 0, low: 0, high: 0, aht_seconds: 180, agents_answering: need[i] ?? 0, agents_scheduled: need[i] ?? 0, actual: null })) }] : [],
});
const agent = (id: string, ...queue_ids: string[]): WorkforceAgent => ({ id, name: id, extension: null, enabled: true, queue_ids });
const shift = (agent_id: string, from: string, to: string, activities: Shift["activities"] = []): Shift => ({ id: agent_id + from, agent_id, starts_at: `${DAY}T${from}:00Z`, ends_at: `${DAY}T${to}:00Z`, activities, note: null });
const off = (agent_id: string, from: string, to: string, status: TimeOff["status"]): TimeOff => ({ id: "o", agent_id, kind: "sick", starts_at: `${DAY}T${from}:00Z`, ends_at: `${DAY}T${to}:00Z`, all_day: false, note: null, status, decision_note: null, created_at: "", decided_at: null });

describe("plan against need", () => {
  afterEach(() => setCompanyZone(null));

  it("counts people for the part of a half hour they answer calls", () => {
    const people = { agents: [agent("a", "q1"), agent("b", "q1")], shifts: [shift("a", "09:00", "11:00", [{ kind: "break", offset: 60, minutes: 15 }]), shift("b", "09:15", "10:00")], time_off: [] };
    const c = coverage([queue("q1", { 18: 2, 19: 2, 20: 1 })], DAY, people, "q1");
    expect(c.slice(17, 23).map((s) => s.scheduled)).toEqual([0, 1.5, 2, 0.5, 1, 0]);
    expect(c[18]).toMatchObject({ start: slot(18), needed: 2 });
  });

  it("leaves out approved time off, not requests", () => {
    const people = (status: TimeOff["status"]) => ({ agents: [agent("a", "q1")], shifts: [shift("a", "09:00", "11:00")], time_off: [off("a", "09:30", "10:30", status)] });
    expect(coverage([queue("q1", {})], DAY, people("approved"), "q1").slice(18, 22).map((s) => s.scheduled)).toEqual([1, 0, 0, 1]);
    expect(coverage([queue("q1", {})], DAY, people("pending"), "q1").slice(18, 22).map((s) => s.scheduled)).toEqual([1, 1, 1, 1]);
  });

  it("adds up the queues' need but counts each person once", () => {
    const people = { agents: [agent("a", "q1", "q2"), agent("b", "q2"), agent("c")], shifts: [shift("a", "09:00", "10:00"), shift("b", "09:00", "10:00"), shift("c", "09:00", "10:00")], time_off: [] };
    const queues = [queue("q1", { 18: 2 }), queue("q2", { 18: 3 }), queue("q3", {}, false)];
    expect(coverage(queues, DAY, people, null)[18]).toMatchObject({ needed: 5, scheduled: 2 });
    expect(coverage(queues, DAY, people, "q1")[18]).toMatchObject({ needed: 2, scheduled: 1 });
    expect(coverage(queues, DAY, people, "q2")[18]).toMatchObject({ needed: 3, scheduled: 2 });
  });

  it("shows the people without a forecast, in the company's day", () => {
    setCompanyZone("Asia/Riyadh");
    const c = coverage([queue("q3", {}, false)], DAY, { agents: [agent("a", "q3")], shifts: [shift("a", "06:00", "07:00")], time_off: [] }, "q3");
    expect(c).toHaveLength(48);
    expect(c[0]!.start).toBe("2027-01-03T21:00:00.000Z");
    expect(c[18]).toEqual({ start: "2027-01-04T06:00:00.000Z", needed: null, scheduled: 1 }); // 09:00 there
    expect(worstGap(c)).toBeNull();
  });

  it("finds the shortest half hour and forgives half a person", () => {
    const s = (start: string, needed: number, scheduled: number) => ({ start, needed, scheduled });
    expect(worstGap([s("a", 3, 2.5), s("b", 4, 2), s("c", 5, 3)])).toEqual({ start: "b", missing: 2 });
    expect(worstGap([s("a", 3, 2.5), s("b", 2, 6)])).toBeNull();
  });

  it("draws only the busy part of a day", () => {
    const slots = coverage([queue("q1", { 18: 1, 30: 1 })], DAY, { agents: [], shifts: [], time_off: [] }, "q1");
    expect(busyPart(slots)).toHaveLength(17); // 08:00 to 16:30
    expect(busyPart(slots)[0]!.start).toBe(slot(16));
  });
});

describe("weeks and times", () => {
  afterEach(() => setCompanyZone(null));

  it("starts weeks on the company's first day", () => {
    expect(weekOf("2026-12-22", 1)).toBe("2026-12-21");
    expect(weekOf("2026-12-22", 0)).toBe("2026-12-20");
    expect(weekOf("2026-12-22", 6)).toBe("2026-12-19");
    expect(weekOf("2027-01-02", 1)).toBe("2026-12-28");
  });

  it("works out shift times over midnight", () => {
    expect(minutesBetween("22:00", "06:00")).toBe(480);
    expect(plusMinutes("22:00", 480)).toBe("06:00");
    expect(hoursText(480)).toBe("8 h");
    expect(hoursText(45)).toBe("45 min");
    expect(hoursText(495)).toBe("8 h 15 min");
    expect(hoursText(0)).toBe("0 h");
  });

  it("says which days time off covers", () => {
    setCompanyZone("Asia/Riyadh");
    const t = (starts_at: string, ends_at: string, all_day: boolean) => timeOffText({ starts_at, ends_at, all_day });
    expect(dayLabel(DAY)).toBe("Mon 4 Jan");
    expect(t("2027-01-03T21:00:00Z", "2027-01-04T21:00:00Z", true)).toBe("Mon 4 Jan");
    expect(t("2027-01-03T21:00:00Z", "2027-01-06T21:00:00Z", true)).toBe("Mon 4 Jan – Wed 6 Jan");
    expect(t("2027-01-04T06:00:00Z", "2027-01-04T09:00:00Z", false)).toBe("Mon 4 Jan, 09:00–12:00");
  });
});
