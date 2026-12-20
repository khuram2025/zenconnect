import { describe, expect, it } from "vitest";
import { checkRecording } from "@/lib/deleteRecording";
import type { RecordingRow } from "@/lib/quality";

const call = "d71278a1-2c04-4405-8278-95b5e5db7185";
const ready = { id: "70e8bb7e-bb82-499d-ab5b-bc1800cdd615", status: "ready", call_id: call, legal_hold: false } as RecordingRow;

describe("recording deletion", () => {
  it("selects a unique ready file for this call", () => {
    expect(checkRecording(call, [ready])).toEqual({id: ready.id});
    expect(checkRecording(call, [{ ...ready, status: "deleted" }, ready])).toEqual({id: ready.id});
  });
  it("rejects ambiguous, mismatched or invalid targets", () => {
    for (const rows of [null, [], [ready, ready], [{ ...ready, call_id: "another" }], [{ ...ready, id: "../" }]]) {
      expect(checkRecording(call, rows).id).toBeUndefined();
    }
  });
  it("blocks legal holds and unknown protection states", () => {
    expect(checkRecording(call, [{...ready, legal_hold: true}]).error).toMatch(/legal hold/);
    expect(checkRecording(call, [{...ready, legal_hold: undefined} as unknown as RecordingRow]).id).toBeUndefined();
  });
  it.each(["missing", "deleted", "paused", "recording"] as const)("rejects %s", status => {
    expect(checkRecording(call, [{ ...ready, status }]).id).toBeUndefined();
  });
});
