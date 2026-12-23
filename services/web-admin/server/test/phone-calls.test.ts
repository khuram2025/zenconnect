import { describe, expect, it } from "vitest";
import { answeredElsewhere, DIALABLE_TARGET, isLive, isRinging, MAX_CALLS, nextInFront, readSaved, RESUME_WITHIN_MS, ringMode, waitingCalls, type CallLike, type SavedPhone } from "../../web/src/lib/phone-calls";

const call = (id: string, startedAt: number, p: Partial<CallLike> = {}): CallLike => ({ id, direction: "incoming", state: "ringing", held: false, startedAt, ...p });
const talk = (id: string, at: number, p: Partial<CallLike> = {}) => call(id, at, { state: "talking", ...p });

describe("several calls on the browser phone (web/src/lib/phone-calls.ts)", () => {
  it("knows which calls ring and which are heard", () => {
    expect(isRinging(call("a", 1))).toBe(true);
    expect(isRinging(call("a", 1, { answering: true }))).toBe(false);
    expect(isRinging(call("a", 1, { direction: "outgoing", state: "dialing" }))).toBe(false);
    expect(isLive(call("a", 1))).toBe(false);
    expect(isLive(talk("a", 1))).toBe(true);
    expect(isLive(talk("a", 1, { held: true }))).toBe(false);
    expect(isLive(call("a", 1, { direction: "outgoing", state: "dialing" }))).toBe(true);
  });

  it("rings when idle, beeps during a call, and rings in full again when the others are on hold", () => {
    expect(ringMode([])).toBeNull();
    expect(ringMode([call("a", 1)])).toBe("ring");
    expect(ringMode([talk("a", 1), call("b", 2)])).toBe("waiting");
    expect(ringMode([talk("a", 1, { held: true }), call("b", 2)])).toBe("ring");
    expect(ringMode([talk("a", 1)])).toBeNull();
  });

  it("shows the right call when the one in front ends", () => {
    expect(nextInFront([])).toBeNull();
    // A live call first, then the caller who has waited longest, then the call put on hold last.
    expect(nextInFront([call("ring", 1), talk("held", 3, { held: true }), talk("live", 2)])).toBe("live");
    expect(nextInFront([call("second", 5), call("first", 4), talk("held", 9, { held: true })])).toBe("first");
    expect(nextInFront([talk("old", 1, { held: true }), talk("new", 2, { held: true })])).toBe("new");
  });

  it("lists waiting callers oldest first, without the one in front", () => {
    const calls = [call("c", 3), call("b", 2), talk("a", 1), talk("h", 0, { held: true })];
    expect(waitingCalls(calls, "a").map((c) => c.id)).toEqual(["b", "c"]);
    expect(waitingCalls(calls, "b").map((c) => c.id)).toEqual(["c"]);
  });

  it("tells a call a colleague answered from a missed one", () => {
    expect(answeredElsewhere('SIP;cause=200;text="Call completed elsewhere"')).toBe(true);
    expect(answeredElsewhere('Q.850;cause=16;text="NORMAL_CLEARING"')).toBe(false);
    expect(answeredElsewhere("SIP;cause=2001")).toBe(false);
    expect(answeredElsewhere(undefined)).toBe(false);
  });

  it("accepts extensions, numbers and feature codes as targets", () => {
    for (const ok of ["1002", "+971501234567", "*10", "7001"]) expect(DIALABLE_TARGET.test(ok), ok).toBe(true);
    for (const bad of ["1", "omar", "+", "1002;x=1", ""]) expect(DIALABLE_TARGET.test(bad), bad).toBe(false);
  });

  it("picks up saved calls only for the same line and only a moment later", () => {
    const one = { id: "a", call_id: "x", local_tag: "l", remote_tag: "r", remote_target: "sip:1002@h", route_set: [] } as unknown as SavedPhone["calls"][number];
    const saved: SavedPhone = { v: 1, extension: "1001", domain: "acme.test", savedAt: 1000, front: "a", calls: [one] };
    const read = (s: unknown, ext = "1001", dom = "acme.test", now = 2000) => readSaved(JSON.stringify(s), ext, dom, now);
    expect(read(saved)?.calls).toEqual([one]);
    expect(read(saved, "1002")).toBeNull();
    expect(read(saved, "1001", "globex.test")).toBeNull();
    expect(read(saved, "1001", "acme.test", 1000 + RESUME_WITHIN_MS)).toBeNull();
    expect(read(saved, "1001", "acme.test", 500)).toBeNull();
    expect(read({ ...saved, v: 2 })).toBeNull();
    // A call without its SIP dialog cannot be continued.
    expect(read({ ...saved, calls: [{ ...one, remote_tag: "" }] })).toBeNull();
    expect(read({ ...saved, calls: Array.from({ length: 9 }, () => one) })?.calls).toHaveLength(MAX_CALLS);
    expect(readSaved("{broken", "1001", "acme.test", 2000)).toBeNull();
    expect(readSaved(null, "1001", "acme.test", 2000)).toBeNull();
  });
});
