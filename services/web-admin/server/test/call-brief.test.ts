import { expect, it } from "vitest";
import { transcriptBrief } from "../src/lib/call-brief.js";

it("prioritizes the problem over greetings and excludes questions as outcomes", () => {
  const brief = transcriptBrief([
    {speaker:"customer",text:"Hello! Can you help with my invoice?"},
    {speaker:"customer",text:"The amount is wrong."},
    {speaker:"agent",text:"Please check the billing page."},
    {speaker:"agent",text:"Can you try again?"}
  ], false);
  expect(brief).toContain("amount is wrong");
  expect(brief).toContain("billing page");
  expect(brief).not.toMatch(/Hello|try again/);
});
it("supports Arabic internal calls and skips missing speech", () => {
  expect(transcriptBrief([{speaker:"caller",text:"مرحبا. لم يصل الطلب."}],true)).toContain("المتصل قال «لم يصل الطلب.»");
  expect(transcriptBrief([{speaker:"caller",text:"(speech, 5s)"},{speaker:"agent",text:"I will help."}],true)).toBeNull();
});

it("summarizes a failure and a request without reporting success", () => {
  const text = transcriptBrief([{speaker:"customer",text:"I couldn't download my receipt. Can I get a copy?"}],false);
  expect(text).toBe("The customer could not download their receipt. They asked if they could get a copy.");
});
