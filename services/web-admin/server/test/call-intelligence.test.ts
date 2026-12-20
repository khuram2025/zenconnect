import { describe, expect, it } from "vitest";
import { belowPass, coaching, dayIn, exportCsv, moodShare, periods, section, weighted } from "@/lib/callIntelligence";
import type { AgentScore } from "@/lib/quality";

const agent = (ext: string, evaluations: number, avg: number, pass: number, sections: Record<string, number> | null = null, needs = 0): AgentScore => ({
  agent_extension: ext, evaluations, avg_score_pct: avg, pass_rate: pass, auto_fails: 0, needs_review: needs, disputed: 0,
  avg_customer_sentiment: null, avg_agent_talk_ratio: null, sections, prev_avg_score_pct: null,
});

describe("call intelligence figures (P2-15)", () => {
  it("weights per-agent figures by evaluations, like the Quality page", () => {
    const rows = [agent("1001", 300, 90, 0.9, { Compliance: 100 }), agent("1002", 100, 70, 0.5, { "Empathy and tone": 60 })];
    expect(weighted(rows, (r) => r.avg_score_pct)).toBe(85);
    expect(weighted(rows, (r) => section(r, "compliance"))).toBe(100); // agents without the section are left out
    expect(weighted([], (r) => r.avg_score_pct)).toBeNull();
    expect(section(rows[1]!, "empathy")).toBe(60);
    expect(section(agent("1", 1, 1, 1), "empathy")).toBeNull();
  });
  it("counts coaching moments below the pass mark and says what to do", () => {
    expect(belowPass(agent("1", 412, 96, 0.99))).toBe(4);
    expect(coaching(agent("1", 412, 96, 0.99))).toEqual({ text: "None needed", tone: "neutral" });
    expect(coaching(agent("1", 100, 86, 0.8))).toEqual({ text: "20 calls to review", tone: "warning" });
    expect(coaching(agent("1", 100, 76, 0.4)).tone).toBe("danger");
  });
  it("weights mood by conversations with a mood", () => {
    const m = moodShare([
      { day: "2026-12-01", conversations: 100, with_mood: 100, positive_pct: 60, negative_pct: 10 },
      { day: "2026-12-02", conversations: 300, with_mood: 300, positive_pct: 40, negative_pct: 20 },
      { day: "2026-12-03", conversations: 5, with_mood: 0, positive_pct: null, negative_pct: null },
    ]);
    expect(m).toEqual({ positive: 45, negative: 17.5, conversations: 400 });
    expect(moodShare([]).positive).toBeNull();
  });
  it("builds the period and its predecessor, and days in a zone", () => {
    const p = periods(7, Date.parse("2026-12-16T07:00:00Z"));
    expect(p).toEqual({ from: "2026-12-09T07:00:00.000Z", to: "2026-12-16T07:00:00.000Z", prevFrom: "2026-12-02T07:00:00.000Z" });
    expect(dayIn("2026-12-15T21:30:00Z", "Asia/Dubai")).toBe("2026-12-16");
    expect(dayIn("2026-12-15T21:30:00Z", "UTC")).toBe("2026-12-15");
  });
  it("exports CSV without formula injection", () => {
    const csv = exportCsv({
      period: "Last 7 days", language: "Arabic", tiles: [["Conversations analysed", "1,234"]],
      topics: [{ key: "=cmd", label: "=cmd()", kind: "normal", count: 3, share_pct: 50, previous: 1, change_pct: 200, signal: "new_spike", merged_from: [], surge_at: null }],
      agents: [{ name: "Aisha, R", extension: "2001", row: agent("2001", 10, 91.25, 1, { Compliance: 100, "Empathy and tone": 88 }) }],
    });
    expect(csv).toContain(`"'=cmd()",3,50,1,200,New spike`);
    expect(csv).toContain(`"Aisha, R",2001,10,91.3,100,88,100,None needed`);
    expect(csv).toContain(`Conversations analysed,"1,234"`);
    expect(csv.startsWith("Call intelligence,Last 7 days,Arabic\r\n")).toBe(true);
  });
});
