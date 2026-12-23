import { describe, expect, it } from "vitest";
import { draftFeedback } from "../../web/src/lib/coachingDraft.js";

/** The supervisor's first draft (ADR 0060): from the moments picked, praise first, no customer words in the text. */
describe("feedback draft", () => {
  const improve = { kind: "improve", title: "Sent the customer elsewhere", detail: "They were told to write.", suggestion: "Next time, open the case yourself" };
  const praise = { kind: "praise", title: "Clear next step.", detail: null, suggestion: "Keep giving an exact time." };
  const missed = { kind: "missed", title: "Verified the caller", detail: "The balance was read out first", suggestion: null };

  it("says what went well before what to try", () => {
    expect(draftFeedback("Alice Haddad", [improve, praise])).toBe(
      "Hi Alice,\n\nThis went well:\n- Clear next step: Keep giving an exact time.\n\nSomething to try next time:\n- Sent the customer elsewhere: Next time, open the case yourself.\n\nTell me if you see it differently.");
  });
  it("works for scored moments, without a name and with nothing picked", () => {
    expect(draftFeedback(null, [missed])).toContain("Hi,\n\nHere is something to try next time:\n- Verified the caller: The balance was read out first.");
    expect(draftFeedback("Alice", [])).toBe("");
  });
});
