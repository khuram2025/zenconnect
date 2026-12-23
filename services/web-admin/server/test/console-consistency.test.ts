import { afterEach, describe, expect, it } from "vitest";
import { periodRange, rangeText, reportPeriod } from "@/lib/analytics";
import { dateTime, time } from "@/lib/format";
import { selectRecords, summarizeRecords } from "@/lib/insights";
import { agentStatus, awayReason, presenceStatus } from "@/lib/presence-status";
import { localDays } from "@/lib/workspaceData";
import { browserZone, dayStart, daysBetween, displayZone, parseYmd, setCompanyZone, startOfDay, ymd, zoneName } from "@/lib/zone";
import { answerRate } from "../src/lib/call-outcome.js";
import { judgeTrunk, type TrunkFacts } from "../src/lib/trunk-status.js";

// What several console screens show must agree: which calls count as answered, whose clock is used, an agent's
// status, and whether a trunk works.

describe("answered calls (bugs 19 and 20)", () => {
  const row = (o: Record<string, unknown>) => ({ start_stamp: "2026-12-01T10:00:00Z", answer_stamp: "2026-12-01T10:00:02Z", billsec: 30, talk_seconds: 30, recorded: false, route_tag: null, answered: true, menu_only: false, ...o }) as never;
  const rows = [row({}), row({ answered: false, menu_only: true, talk_seconds: 0 }), row({ answered: false, talk_seconds: 0 }), row({ answered: false, answer_stamp: null, billsec: 0, talk_seconds: 0 })];

  it("does not count a menu, a queue or voicemail picking up as answered", () => {
    expect(summarizeRecords(rows)).toMatchObject({ total: 4, answered: 1, menu_only: 1, seconds: 30, average: 30, rate: 33 });
    expect(selectRecords(rows, "answered", "", "", "")).toHaveLength(1);
    expect(selectRecords(rows, "menu_only", "", "", "")).toHaveLength(1);
    expect(selectRecords(rows, "unanswered", "", "", "")).toHaveLength(2);
  });

  it("leaves menu-only calls out of the rate", () => {
    expect(answerRate(10, 4, 2)).toBe(50);
    expect(answerRate(3, 0, 3)).toBeNull();
    expect(answerRate(0, 0, 0)).toBeNull();
  });
});

describe("one time zone (bug 21)", () => {
  afterEach(() => setCompanyZone(null));

  it("uses the company's zone, else the browser's", () => {
    expect(displayZone()).toBe(browserZone());
    setCompanyZone("Mars/Base");
    expect(displayZone()).toBe(browserZone());
    setCompanyZone("Asia/Kolkata");
    expect(displayZone()).toBe("Asia/Kolkata");
    expect(zoneName()).toBe("Kolkata time");
    expect(zoneName("UTC")).toBe("UTC");
  });

  it("starts days, months and periods at the company's midnight", () => {
    setCompanyZone("Asia/Kolkata"); // UTC+5:30, so neither the server's zone nor a likely browser's
    const now = new Date("2026-11-30T19:00:00Z"); // 1 December 00:30 there
    expect(ymd(now)).toBe("2026-12-01");
    expect(startOfDay(now).toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(periodRange({ tp: "today" }, now).from.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(periodRange({ tp: "mtd" }, now).from.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(periodRange({ tp: "wtd" }, now).from.toISOString()).toBe("2026-11-29T18:30:00.000Z"); // Monday 30 November
    expect(periodRange({ tp: "lm" }, now)).toEqual({ from: new Date("2026-10-31T18:30:00Z"), to: new Date("2026-11-30T18:30:00Z") });
    expect(localDays(now).map((d) => ymd(d))).toEqual(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]);
    const custom = { tp: "custom" as const, from: "2026-12-01", to: "2026-12-02" };
    expect(periodRange(custom)).toEqual({ from: new Date("2026-11-30T18:30:00Z"), to: new Date("2026-12-02T18:30:00Z") });
    expect(reportPeriod(custom)).toEqual({ from: "2026-12-01", to: "2026-12-02" });
    expect(rangeText(custom)).toBe("1 Dec – 2 Dec 2026");
  });

  it("filters call records by the company's days", () => {
    setCompanyZone("Asia/Kolkata");
    const at = (start_stamp: string) => ({ start_stamp, answered: true, menu_only: false, route_tag: null }) as never;
    const rows = [at("2026-11-30T18:29:59Z"), at("2026-11-30T18:30:00Z"), at("2026-12-01T18:29:59.999Z"), at("2026-12-01T18:30:00Z")];
    expect(selectRecords(rows, "all", "2026-12-01", "2026-12-01", "")).toEqual([rows[1], rows[2]]);
  });

  it("writes times in the same zone", () => {
    setCompanyZone("Asia/Kolkata");
    expect(dateTime("2026-11-30T19:00:00Z")).toBe("01 Dec, 00:30");
    expect(time("2026-11-30T19:00:05Z")).toBe("00:30:05");
  });

  it("follows clock changes", () => {
    setCompanyZone("Europe/London");
    expect(dayStart(2026, 2, 29).toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(dayStart(2026, 2, 30).toISOString()).toBe("2026-03-29T23:00:00.000Z");
    expect(parseYmd("2026-10-25", 1).toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(daysBetween("2026-03-28T12:00:00Z", "2026-03-30T12:00:00Z")).toBe(2);
  });
});

describe("agent status (bug 22)", () => {
  const presence = (o: Record<string, unknown>) => ({ label: "Available", availability: "available", activity: null, status: "auto", agent_state: null, agent_reason: null, ...o }) as never;

  it("never shows the raw reason, in English or Arabic", () => {
    const s = presenceStatus(presence({ label: "Away: no_answer", availability: "away", status: "available", agent_state: "away", agent_reason: "no_answer" }));
    expect(s).toMatchObject({ paused: true, en: "Away: missed a queue call" });
    expect(s.ar).toMatch(/[\u0600-\u06ff]/);
    for (const r of ["break", "lunch", "meeting", "training", "outbound", "other", "no_answer", "offline", "unregistered", "recovering", "something_new"]) {
      const t = awayReason(r);
      expect(`${t.en} ${t.ar}`, r).not.toMatch(/_/);
      expect(t.ar, r).toMatch(/[\u0600-\u06ff]/);
    }
  });

  it("keeps calls and a person's own pick, and is not paused when the queue is", () => {
    expect(presenceStatus(presence({}))).toMatchObject({ en: "Available", ar: "متاح", paused: false });
    expect(presenceStatus(presence({ label: "On a call", activity: "on_call", availability: "busy", agent_state: "busy" }))).toMatchObject({ en: "On a call", paused: false });
    expect(presenceStatus(presence({ label: "Do not disturb", availability: "dnd", status: "dnd" })).en).toBe("Do not disturb");
    // On a call while away: the call is what people see, and queue calls are still paused.
    expect(presenceStatus(presence({ label: "On a call", activity: "on_call", availability: "busy", agent_state: "away", agent_reason: "lunch" }))).toMatchObject({ en: "On a call", paused: true });
    expect(agentStatus("wrap_up", null).en).toBe("Wrap-up");
  });
});

describe("trunk status (bug 23)", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const trunk = (o: Partial<TrunkFacts>): TrunkFacts => ({ enabled: true, state: "unknown", detail: "", link: null, code: null, registration: null, last_call_at: null, last_up_at: null, ...o });

  it("counts a trunk that carried recent calls as working", () => {
    for (const state of ["down", "unknown", "degraded"] as const) {
      expect(judgeTrunk(trunk({ state, last_call_at: ago(90) }), now), state).toMatchObject({ state: "up", working: true, fault: false, by_calls: true });
    }
    expect(judgeTrunk(trunk({ state: "down", registration: "failed", last_call_at: ago(23 * 60) }), now).state).toBe("up");
  });

  it("does not hide a real fault", () => {
    expect(judgeTrunk(trunk({ state: "down" }), now)).toMatchObject({ state: "down", fault: true, working: false });
    expect(judgeTrunk(trunk({ state: "down", last_call_at: ago(25 * 60) }), now).state).toBe("down");
    // It answered checks after its last call, and no longer does.
    expect(judgeTrunk(trunk({ state: "down", last_call_at: ago(120), last_up_at: ago(10) }), now).state).toBe("down");
    expect(judgeTrunk(trunk({ state: "down", link: false, last_call_at: ago(5) }), now).state).toBe("down");
  });

  it("does not call a carrier faulty that never answers checks", () => {
    const silent = { state: "down" as const, detail: "No valid SIP reply on consecutive checks" };
    expect(judgeTrunk(trunk(silent), now)).toMatchObject({ state: "unknown", fault: false, working: false });
    expect(judgeTrunk(trunk({ ...silent, last_up_at: ago(60) }), now).state).toBe("down");
    expect(judgeTrunk(trunk({ ...silent, link: false }), now).state).toBe("down");
    expect(judgeTrunk(trunk({ ...silent, registration: "failed" }), now).state).toBe("down");
  });

  it("treats a trunk that answers without registering as limited, and an unknown one as no fault", () => {
    expect(judgeTrunk(trunk({ state: "down", registration: "failed", code: 200 }), now)).toMatchObject({ state: "degraded", working: true, fault: false });
    expect(judgeTrunk(trunk({ state: "unknown" }), now)).toMatchObject({ state: "unknown", fault: false, working: false });
    expect(judgeTrunk(trunk({ enabled: false, state: "down" }), now)).toMatchObject({ state: "off", fault: false });
    expect(judgeTrunk(trunk({ state: "up" }), now)).toMatchObject({ state: "up", working: true, by_calls: false });
  });
});
