import { describe, expect, it } from "vitest";
import { activitiesProblem, actualOf, keeps, liveAdherence, planBlocks, shiftAdherence, type PlannedShift, type StateRow } from "../src/lib/workforce.js";

const at = (hhmm: string) => new Date(`2026-12-22T${hhmm}:00Z`);
/** 09:00 to 17:00 with a break at 11:00 and lunch at 13:00. */
const shift: PlannedShift = { starts_at: at("09:00"), ends_at: at("17:00"), activities: [{ kind: "break", offset: 120, minutes: 15 }, { kind: "lunch", offset: 240, minutes: 60 }] };
const log = (...rows: Array<[string, string | null, string, string | null]>): StateRow[] =>
  rows.map(([state, reason, from, to]) => ({ state, reason, started_at: at(from), ended_at: to ? at(to) : null }));

describe("breaks inside a shift", () => {
  it("must fit and not overlap", () => {
    expect(activitiesProblem(shift.activities, 480)).toBeNull();
    expect(activitiesProblem(shift.activities, 240)).toMatch(/inside the shift/);
    expect(activitiesProblem([{ kind: "lunch", offset: 100, minutes: 60 }, { kind: "break", offset: 90, minutes: 15 }], 480)).toMatch(/overlap/);
  });
});

describe("what counts as keeping to the plan", () => {
  it("reads the queue service's states", () => {
    expect(actualOf("available", null)).toBe("working");
    expect(actualOf("wrap_up", null)).toBe("on_call");
    expect(actualOf("away", "lunch")).toBe("break");
    expect(actualOf("away", "prayer")).toBe("break");
    expect(actualOf("away", "training")).toBe("meeting");
    expect(actualOf("away", "outbound")).toBe("working");
    expect(actualOf("away", "no_answer")).toBe("away");
    expect(actualOf("away", "a_new_reason")).toBe("away");
    expect(actualOf("away", "unregistered")).toBe("signed_out");
    expect(actualOf(undefined, null)).toBe("signed_out");
  });
  it("never blames a call, and lets a break be taken in any way", () => {
    for (const e of ["work", "break", "lunch", "meeting", "training", "off"] as const) expect(keeps(e, "on_call"), e).toBe(true);
    expect(keeps("work", "break")).toBe(false);
    expect(keeps("break", "signed_out")).toBe(true);
    expect(keeps("break", "working")).toBe(false);
    expect(keeps("meeting", "break")).toBe(false);
    expect(keeps("off", "working")).toBe(true);
  });
  it("lays time off over the shift", () => {
    const blocks = planBlocks(shift, [{ starts_at: at("12:30"), ends_at: at("18:00") }]);
    expect(blocks.map((b) => [new Date(b.from).toISOString().slice(11, 16), b.expected])).toEqual([["09:00", "work"], ["11:00", "break"], ["11:15", "work"], ["12:30", "time_off"]]);
  });
});

describe("adherence to a shift", () => {
  it("is 100% for a day kept to the plan", () => {
    const r = shiftAdherence(shift, [], log(["available", null, "08:55", "11:00"], ["away", "break", "11:00", "11:15"], ["on_call", null, "11:15", "13:00"], ["away", "lunch", "13:00", "14:00"], ["available", null, "14:00", "17:05"]), 5, at("18:00"));
    expect(r).toMatchObject({ planned_minutes: 480, kept_minutes: 480, adherence_pct: 100, worked_minutes: 405, work_planned_minutes: 405, deviations: [] });
  });
  it("forgives up to the grace period and counts a longer stretch in full", () => {
    const states = (first: string) => log(["available", null, first, "11:00"], ["away", "break", "11:00", "11:15"], ["available", null, "11:15", "13:00"], ["away", "lunch", "13:00", "14:00"], ["available", null, "14:00", null]);
    expect(shiftAdherence(shift, [], states("09:05"), 5, at("18:00")).adherence_pct).toBe(100);
    const late = shiftAdherence(shift, [], states("09:48"), 5, at("18:00"));
    expect(late).toMatchObject({ kept_minutes: 432, adherence_pct: 90 });
    expect(late.deviations).toEqual([{ from: at("09:00").toISOString(), to: at("09:48").toISOString(), expected: "work", actual: "signed_out", minutes: 48 }]);
  });
  it("adds up a stretch made of short ones", () => {
    // 4 minutes signed out, then 4 minutes away: 8 in one go.
    const r = shiftAdherence(shift, [], log(["away", "other", "09:04", "09:08"], ["available", null, "09:08", null]), 5, at("10:00"));
    expect(r.deviations.map((d) => [d.actual, d.minutes])).toEqual([["signed_out", 4], ["away", 4]]);
    expect(r).toMatchObject({ planned_minutes: 60, kept_minutes: 52 });
  });
  it("does not count a call that runs into the break, but does count skipping it", () => {
    const call = shiftAdherence(shift, [], log(["available", null, "09:00", "10:50"], ["on_call", null, "10:50", "11:15"], ["available", null, "11:15", null]), 5, at("12:00"));
    expect(call.adherence_pct).toBe(100);
    const skipped = shiftAdherence(shift, [], log(["available", null, "09:00", null]), 5, at("12:00"));
    expect(skipped.deviations).toMatchObject([{ expected: "break", actual: "working", minutes: 15 }]);
  });
  it("counts only what has passed, and no approved time off", () => {
    expect(shiftAdherence(shift, [], [], 5, at("08:00"))).toMatchObject({ planned_minutes: 0, adherence_pct: null });
    expect(shiftAdherence(shift, [{ starts_at: at("00:00"), ends_at: at("23:59") }], [], 5, at("18:00")).adherence_pct).toBeNull();
    const half = shiftAdherence(shift, [{ starts_at: at("12:00"), ends_at: at("23:59") }], log(["available", null, "09:00", "11:00"], ["away", "break", "11:00", "11:15"], ["available", null, "11:15", "12:00"]), 5, at("18:00"));
    expect(half).toMatchObject({ planned_minutes: 180, adherence_pct: 100 });
  });
});

describe("adherence right now", () => {
  const live = (states: StateRow[], now: string, timeOff: Array<{ starts_at: Date; ends_at: Date }> = []) => liveAdherence([shift], timeOff, states, 5, at(now));
  it("names what is expected, and what comes next", () => {
    expect(live(log(["available", null, "09:00", null]), "10:00")).toEqual({ status: "on_schedule", expected: "work", actual: "working", off_since: null, next: { at: at("11:00").toISOString(), expected: "break" } });
    expect(live([], "08:00")).toMatchObject({ status: "not_scheduled", next: { at: at("09:00").toISOString(), expected: "work" } });
    expect(live(log(["available", null, "09:00", null]), "16:30").next).toEqual({ at: at("17:00").toISOString(), expected: "off" });
    expect(live([], "10:00", [{ starts_at: at("00:00"), ends_at: at("23:00") }]).status).toBe("time_off");
  });
  it("waits for the grace period before it says off schedule, and knows since when", () => {
    expect(live([], "09:04")).toMatchObject({ status: "grace", off_since: at("09:00").toISOString() });
    expect(live([], "09:20")).toMatchObject({ status: "off_schedule", actual: "signed_out", off_since: at("09:00").toISOString() });
    // Back from lunch late, first signed out and then away: since the end of lunch.
    const s = log(["available", null, "09:00", "13:00"], ["away", "lunch", "13:00", "14:10"], ["away", "other", "14:10", null]);
    expect(live(s, "14:20")).toMatchObject({ status: "off_schedule", actual: "away", off_since: at("14:00").toISOString() });
    expect(live(log(["logged_out", null, "09:00", "10:00"], ["available", null, "10:00", null]), "10:30").status).toBe("on_schedule");
  });
});
