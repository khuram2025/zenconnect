import { z } from "./validate.js";

/**
 * Workforce planning rules without a database (ADR 0163): what a shift may look like, and how closely an agent kept
 * to one.
 */

export const ACTIVITY_KINDS = ["break", "lunch", "meeting", "training"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
/** Planned time inside a shift that is not answering calls: minutes from the shift's start, and how long. */
export interface Activity { kind: ActivityKind; offset: number; minutes: number }

export const MAX_SHIFT_MINUTES = 960;

export const ActivitiesSchema = z.array(z.object({
  kind: z.enum(ACTIVITY_KINDS),
  offset: z.number().int().min(0).max(MAX_SHIFT_MINUTES),
  minutes: z.number().int().min(5).max(480),
}).strict()).max(12);

/** Why the activities do not fit a shift of `minutes`, or null. */
export function activitiesProblem(list: Activity[], minutes: number): string | null {
  const sorted = [...list].sort((a, b) => a.offset - b.offset);
  for (const [i, a] of sorted.entries()) {
    if (a.offset + a.minutes > minutes) return "Breaks and meetings must be inside the shift";
    const next = sorted[i + 1];
    if (next && a.offset + a.minutes > next.offset) return "Two breaks or meetings overlap";
  }
  return null;
}

// ---------------------------------------------------------------------------------------------- adherence

/** What the plan says an agent should be doing. */
export type Expected = "work" | ActivityKind | "time_off" | "off";
/** What the agent is doing, from the queue service's state and reason. */
export type Actual = "working" | "on_call" | "break" | "meeting" | "away" | "signed_out";

export interface PlannedShift { starts_at: Date; ends_at: Date; activities: Activity[] }
export interface Interval { starts_at: Date; ends_at: Date }
/** One row of acd_agent_state_log. */
export interface StateRow { state: string; reason: string | null; started_at: Date; ended_at: Date | null }

const MIN = 60_000;

/** The queue service's state in the words of a plan. Reasons this does not know count as plain away. */
export function actualOf(state: string | null | undefined, reason: string | null | undefined): Actual {
  switch (state) {
    case "available": return "working";
    case "reserved": case "on_call": case "wrap_up": return "on_call";
    case "away":
      if (reason === "break" || reason === "lunch" || reason === "prayer") return "break";
      if (reason === "meeting" || reason === "training") return "meeting";
      if (reason === "outbound") return "working"; // making outgoing calls
      if (reason === "offline" || reason === "unregistered") return "signed_out"; // the phone is not connected
      return "away";
    default: return "signed_out";
  }
}

/**
 * Whether doing `actual` keeps to the plan. A call (with its wrap-up) always does: nobody hangs up on a customer
 * because a break began. During a break any time away does. Where nothing is planned nothing can be missed.
 */
export function keeps(expected: Expected, actual: Actual): boolean {
  if (expected === "off" || expected === "time_off" || actual === "on_call") return true;
  if (expected === "work") return actual === "working";
  if (expected === "break" || expected === "lunch") return actual !== "working";
  return actual === "meeting" || actual === "away"; // meeting, training
}

interface Block { from: number; to: number; expected: Expected }

/** A shift cut into what is expected when, with approved time off laid over it. */
export function planBlocks(s: PlannedShift, timeOff: Interval[] = []): Block[] {
  const start = s.starts_at.getTime(), end = s.ends_at.getTime();
  const acts = s.activities.map((a) => ({ from: start + a.offset * MIN, to: Math.min(end, start + (a.offset + a.minutes) * MIN), expected: a.kind as Expected }));
  const off = timeOff.map((t) => ({ from: t.starts_at.getTime(), to: t.ends_at.getTime() }));
  const cuts = [...new Set([start, end, ...acts.flatMap((a) => [a.from, a.to]), ...off.flatMap((o) => [o.from, o.to])])]
    .filter((t) => t >= start && t <= end).sort((a, b) => a - b);
  const out: Block[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const from = cuts[i]!, to = cuts[i + 1]!;
    const expected = off.some((o) => o.from <= from && o.to >= to) ? "time_off" : acts.find((a) => a.from <= from && a.to >= to)?.expected ?? "work";
    const last = out[out.length - 1];
    if (last && last.expected === expected) last.to = to;
    else out.push({ from, to, expected });
  }
  return out;
}

/** A stretch in which the agent did something else than planned, longer than the grace period. */
export interface Deviation { from: string; to: string; expected: Expected; actual: Actual; minutes: number }
export interface ShiftAdherence {
  /** Planned minutes that have passed, without approved time off. */
  planned_minutes: number;
  kept_minutes: number;
  /** null before the shift starts, or when time off covers it. */
  adherence_pct: number | null;
  /** Minutes on queue or on calls, and the minutes the plan asked for (without breaks and meetings). */
  worked_minutes: number;
  work_planned_minutes: number;
  deviations: Deviation[];
}

/**
 * How closely an agent kept to one shift up to `now`. Being off schedule for no longer than `graceMinutes` in one
 * go is forgiven; a longer stretch counts in full. No recorded state means signed out.
 */
export function shiftAdherence(shift: PlannedShift, timeOff: Interval[], states: StateRow[], graceMinutes: number, now: Date): ShiftAdherence {
  const nowMs = now.getTime();
  const rows = states.map((r) => ({ from: r.started_at.getTime(), to: r.ended_at?.getTime() ?? Infinity, actual: actualOf(r.state, r.reason) }))
    .sort((a, b) => a.from - b.from);
  type Piece = { from: number; to: number; expected: Expected; actual: Actual };
  const pieces: Piece[] = [];
  for (const b of planBlocks(shift, timeOff)) {
    const to = Math.min(b.to, nowMs);
    if (to <= b.from) break;
    if (b.expected === "time_off") continue;
    const cuts = [...new Set([b.from, to, ...rows.flatMap((r) => [r.from, r.to])])].filter((t) => t >= b.from && t <= to).sort((x, y) => x - y);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const from = cuts[i]!, end = cuts[i + 1]!;
      // The newest row that covers the moment (rows never overlap, unless a clock was set back).
      const actual = rows.findLast((r) => r.from <= from && r.to >= end)?.actual ?? "signed_out";
      pieces.push({ from, to: end, expected: b.expected, actual });
    }
  }
  let planned = 0, kept = 0, worked = 0, workPlanned = 0;
  const deviations: Deviation[] = [];
  let run: Piece[] = [];
  const close = () => {
    if (!run.length) return;
    const ms = run[run.length - 1]!.to - run[0]!.from;
    if (ms <= graceMinutes * MIN) kept += ms;
    else {
      // One entry per kind of deviation: "signed out", then "on a break".
      for (const p of run) {
        const last = deviations[deviations.length - 1];
        if (last && last.to === new Date(p.from).toISOString() && last.expected === p.expected && last.actual === p.actual) {
          last.to = new Date(p.to).toISOString();
        } else deviations.push({ from: new Date(p.from).toISOString(), to: new Date(p.to).toISOString(), expected: p.expected, actual: p.actual, minutes: 0 });
      }
    }
    run = [];
  };
  for (const p of pieces) {
    const ms = p.to - p.from;
    planned += ms;
    if (p.expected === "work") workPlanned += ms;
    if (p.actual === "working" || p.actual === "on_call") worked += ms;
    if (keeps(p.expected, p.actual)) {
      close();
      kept += ms;
    } else {
      if (run.length && run[run.length - 1]!.to !== p.from) close(); // time off in between
      run.push(p);
    }
  }
  close();
  for (const d of deviations) d.minutes = Math.round((Date.parse(d.to) - Date.parse(d.from)) / MIN);
  return {
    planned_minutes: Math.round(planned / MIN), kept_minutes: Math.round(kept / MIN),
    adherence_pct: planned > 0 ? Math.round((1000 * kept) / planned) / 10 : null,
    worked_minutes: Math.round(worked / MIN), work_planned_minutes: Math.round(workPlanned / MIN),
    deviations,
  };
}

export type LiveStatus = "on_schedule" | "grace" | "off_schedule" | "time_off" | "not_scheduled";
export interface LiveAdherence {
  status: LiveStatus;
  expected: Expected;
  actual: Actual;
  /** Since when the agent has been off schedule (status grace or off_schedule). */
  off_since: string | null;
  /** The next change in the plan. */
  next: { at: string; expected: Expected } | null;
}

/** Whether an agent keeps to the plan right now. `shifts` are the published ones around now. */
export function liveAdherence(shifts: PlannedShift[], timeOff: Interval[], states: StateRow[], graceMinutes: number, now: Date): LiveAdherence {
  const t = now.getTime();
  const current = states.reduce<StateRow | null>((a, r) => (r.started_at.getTime() <= t && (!r.ended_at || r.ended_at.getTime() > t) && (!a || r.started_at > a.started_at) ? r : a), null);
  const actual = actualOf(current?.state, current?.reason);
  const blocks = shifts.flatMap((s) => planBlocks(s, timeOff)).sort((a, b) => a.from - b.from);
  const i = blocks.findIndex((b) => b.from <= t && b.to > t);
  const block = blocks[i];
  const after = i >= 0 ? blocks[i + 1] : blocks.find((b) => b.from > t);
  const next = block && (!after || after.from !== block.to) ? { at: new Date(block.to).toISOString(), expected: "off" as Expected }
    : after ? { at: new Date(after.from).toISOString(), expected: after.expected } : null;
  if (!block) return { status: "not_scheduled", expected: "off", actual, off_since: null, next };
  if (block.expected === "time_off") return { status: "time_off", expected: "time_off", actual, off_since: null, next };
  if (keeps(block.expected, actual)) return { status: "on_schedule", expected: block.expected, actual, off_since: null, next };
  // How long: without grace, the last deviation of the shift reaches to now.
  const shift = shifts.find((s) => s.starts_at.getTime() <= t && s.ends_at.getTime() > t)!;
  const devs = shiftAdherence(shift, timeOff, states, 0, now).deviations;
  let since = t;
  for (let k = devs.length - 1; k >= 0 && Date.parse(devs[k]!.to) >= since; k--) since = Date.parse(devs[k]!.from);
  return { status: t - since > graceMinutes * MIN ? "off_schedule" : "grace", expected: block.expected, actual, off_since: new Date(since).toISOString(), next };
}
