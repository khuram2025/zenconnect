import { describe, expect, it } from "vitest";
import {
  activeFilters, DEFAULT_FILTERS, hoursMinutes, laneTotals, libraryQuery, peaksUrl, range, readFilters, retentionLeft, writeFilters,
} from "@/lib/recordingLibrary";
import { findLines, timelineMarkers, transcriptText } from "@/lib/transcriptTools";
import type { CallInsights, TranscriptLine } from "@/lib/quality";

// Calls > Recordings page helpers (web/src/lib/recordingLibrary.ts, transcriptTools.ts).
describe("recordings library filters", () => {
  it("round-trips filters through the address bar and leaves defaults and other parameters alone", () => {
    const p = new URLSearchParams("view=recordings&call=42");
    const f = { ...DEFAULT_FILTERS, period: "7d" as const, mood: "negative", flags: ["needs_review", "legal_hold"], text: "refund" };
    const w = writeFilters(p, f);
    expect(w.get("view")).toBe("recordings");
    expect(w.get("call")).toBe("42");
    expect(w.get("status")).toBeNull();
    expect(w.get("sort")).toBeNull();
    expect(readFilters(w)).toEqual(f);
    expect(writeFilters(w, DEFAULT_FILTERS).toString()).toBe("view=recordings&call=42");
  });

  it("counts active filters, not period or sort", () => {
    expect(activeFilters(DEFAULT_FILTERS)).toBe(0);
    expect(activeFilters({ ...DEFAULT_FILTERS, period: "90d", sort: "longest" })).toBe(0);
    expect(activeFilters({ ...DEFAULT_FILTERS, agent: "2001", flags: ["follow_up"], status: "deleted" })).toBe(3);
  });

  it("turns the period into whole local days", () => {
    const now = new Date(2026, 11, 17, 10, 30);
    const r = range({ ...DEFAULT_FILTERS, period: "7d" }, now);
    expect(new Date(r.to).getTime()).toBe(new Date(2026, 11, 18).getTime());
    expect(new Date(r.from).getTime()).toBe(new Date(2026, 11, 11).getTime());
    const c = range({ ...DEFAULT_FILTERS, period: "custom", from: "2026-12-01", to: "2026-12-02" }, now);
    expect([new Date(c.from).getTime(), new Date(c.to).getTime()]).toEqual([new Date(2026, 11, 1).getTime(), new Date(2026, 11, 3).getTime()]);
    // A custom period without a start falls back to 30 days.
    expect(new Date(range({ ...DEFAULT_FILTERS, period: "custom" }, now).from).getTime()).toBe(new Date(2026, 10, 18).getTime());
  });

  it("asks the API only for what is set", () => {
    const q = new URLSearchParams(libraryQuery({ ...DEFAULT_FILTERS, mood: "negative", flags: ["needs_review", "follow_up"], q: "  +9715 ", sort: "score_low" }));
    expect(q.get("sentiment")).toBe("negative");
    expect(q.get("flag")).toBe("needs_review,follow_up");
    expect(q.get("q")).toBe("+9715");
    expect(q.get("sort")).toBe("score_low");
    expect(q.has("status")).toBe(false);
    expect(q.has("text")).toBe(false);
    expect(q.has("from") && q.has("to")).toBe(true);
  });
});

describe("recordings library formatting", () => {
  it("finds the waveform of console recordings only", () => {
    expect(peaksUrl("/api/v1/tenants/t1/cdrs/123/recording")).toBe("/api/v1/tenants/t1/cdrs/123/recording/peaks?n=600");
    expect(peaksUrl("/api/v1/tenants/t1/calls/abc/recording")).toBeUndefined();
    expect(peaksUrl("https://elsewhere.example/x.wav")).toBeUndefined();
  });
  it("adds up talk time per side", () => {
    expect(laneTotals([
      { speaker: "customer", start_ms: 0, end_ms: 4000 }, { speaker: "agent", start_ms: 4000, end_ms: 6500 },
      { speaker: "ai", start_ms: 7000, end_ms: 8000 }, { speaker: "unknown", start_ms: 9000, end_ms: 9900 },
    ])).toEqual({ customer: 4000, agent: 3500 });
  });
  it("says totals and retention in words", () => {
    expect(hoursMinutes(45 * 60)).toBe("45 min");
    expect(hoursMinutes(3 * 3600 + 5 * 60 + 20)).toBe("3 h 05 min");
    const now = new Date("2026-12-17T10:00:00Z");
    expect(retentionLeft(null, now)).toBeNull();
    expect(retentionLeft("2026-12-17T09:00:00Z", now)).toBe("today");
    expect(retentionLeft("2026-12-18T09:00:00Z", now)).toBe("in 1 day");
    expect(retentionLeft("2027-01-16T10:00:00Z", now)).toBe("in 30 days");
  });
});

describe("transcript tools", () => {
  const lines: TranscriptLine[] = [
    { seq: 1, speaker: "system", text: "Call started", start_ms: 0, end_ms: 0 },
    { seq: 2, speaker: "customer", text: "Where is my Refund?", start_ms: 2000, end_ms: 4000 },
    { seq: 3, speaker: "agent", text: "The refund was issued yesterday.", start_ms: 65000, end_ms: 68000 },
    { seq: 4, speaker: "customer", text: "شكراً على الاسترداد", start_ms: 70000, end_ms: 72000 },
  ];
  it("finds lines case-insensitively, Arabic too, skipping system lines", () => {
    expect(findLines(lines, "refund")).toEqual([1, 2]);
    expect(findLines(lines, "الاسترداد")).toEqual([3]);
    expect(findLines(lines, "call")).toEqual([]);
    expect(findLines(lines, "  ")).toEqual([]);
  });
  it("copies the transcript as plain text", () => {
    expect(transcriptText(lines)).toBe("[Call started]\n0:02 Customer: Where is my Refund?\n1:05 Agent: The refund was issued yesterday.\n1:10 Customer: شكراً على الاسترداد");
  });
  it("pins tracker hits on the timeline in time order", () => {
    const ins = { tracker_hits: [
      { tracker_id: "b", name: "Cancel threat", kind: "risk", count: 2, first_ms: 50000, speakers: [], seqs: [] },
      { tracker_id: "a", name: "Identity check", kind: "compliance", count: 1, first_ms: 12000, speakers: [], seqs: [] },
      { tracker_id: "c", name: "Odd", kind: "custom", count: 1, first_ms: -1, speakers: [], seqs: [] },
    ] } as unknown as CallInsights;
    expect(timelineMarkers(ins)).toEqual([
      { at_ms: 12000, label: "Identity check", tone: "success" },
      { at_ms: 50000, label: "Cancel threat (2×)", tone: "danger" },
    ]);
    expect(timelineMarkers(null)).toEqual([]);
  });
});
