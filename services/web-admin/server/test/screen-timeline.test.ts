import { describe, expect, it } from "vitest";
import type { ScreenCall, ScreenPart } from "../../web/src/lib/quality";
import { gapReason, partAfter, partAt, people, personAt, spans, wallTime } from "../../web/src/lib/screen-timeline";

const T0 = Date.parse("2026-12-22T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const part = (id: string, user: string, from: number, to: number) =>
  ({ id, user_id: user, user_name: user, extension: "1001", mime: "video/webm", started_at: iso(from), ended_at: iso(to), size_bytes: 1 }) as ScreenPart;
const parts = [part("b", "Alice", 20, 35), part("a", "Alice", 2, 9), part("c", "Bilal", 40, 50)];
const call = { audio_started_at: iso(0), parts, legal_hold: false, delete_after: null,
  pauses: [{ kind: "payment", started_at: iso(10), ended_at: iso(18) }, { kind: "agent", started_at: iso(52), ended_at: null }] } as ScreenCall;

describe("lining up the screen with the sound", () => {
  it("finds the picture of a moment, and what comes next", () => {
    const [alice] = people(parts);
    expect(alice!.parts.map((p) => p.id)).toEqual(["a", "b"]);
    expect(partAt(alice!.parts, wallTime(call, 5000))?.id).toBe("a");
    expect(partAt(alice!.parts, wallTime(call, 9000))).toBeUndefined(); // the end belongs to no part
    expect(partAfter(alice!.parts, wallTime(call, 5000))?.id).toBe("b");
  });
  it("shows whoever was recorded, unless a person was chosen", () => {
    const list = people(parts);
    expect(personAt(list, wallTime(call, 45_000), null)?.name).toBe("Bilal");
    expect(personAt(list, wallTime(call, 37_000), null)?.name).toBe("Alice"); // nobody at that moment: the last one before
    expect(personAt(list, wallTime(call, 45_000), "Alice")?.name).toBe("Alice");
  });
  it("says why there is no picture", () => {
    const why = (s: number) => gapReason(call.pauses, wallTime(call, s * 1000));
    expect(why(9.2)).toMatch(/paying/); // cut a second before the pause
    expect(why(19)).toMatch(/paying/);
    expect(why(37)).toMatch(/not recorded at this moment/);
    expect(why(300)).toMatch(/paused/); // a pause that never ended
  });
  it("draws parts and pauses within the call", () => {
    expect(spans(call, parts, 60_000)).toContainEqual({ kind: "agent", from: 52_000, to: 60_000 });
    expect(spans(call, parts, 45_000)).toContainEqual({ kind: "screen", from: 40_000, to: 45_000 });
    expect(spans({ ...call, audio_started_at: iso(5) }, parts, 60_000)[1]).toEqual({ kind: "screen", from: 0, to: 4000 });
  });
});
