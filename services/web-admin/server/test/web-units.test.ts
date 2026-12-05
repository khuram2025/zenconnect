import { describe, expect, it } from "vitest";
import { csvToRecords, parseCsv } from "../../web/src/lib/csv";

describe("dialer CSV import (web/src/lib/csv.ts)", () => {
  it("reads quoted fields, doubled quotes, CRLF and blank lines", () => {
    const rows = parseCsv('phone,name,note\r\n+971501234567,"Haddad, Dana","said ""call later"""\r\n\r\n0501234568,Omar,\n');
    expect(rows).toEqual([["phone", "name", "note"], ["+971501234567", "Haddad, Dana", 'said "call later"'], ["0501234568", "Omar", ""]]);
  });

  it("maps known columns and puts the rest into fields", () => {
    const { records, error } = csvToRecords(parseCsv("Phone Number,Timezone,external_ref,priority,consent_autodialer,Customer Name\n050 123 4567,Asia/Dubai,CRM-1,3,yes,Dana\n,,,,,No phone\n"));
    expect(error).toBeUndefined();
    expect(records).toEqual([{ phone: "050 123 4567", timezone: "Asia/Dubai", external_ref: "CRM-1", priority: 3, consent: { autodialer: true }, fields: { "Customer Name": "Dana" } }]);
  });

  it("says what is wrong with a file it can't use", () => {
    expect(csvToRecords(parseCsv("name,email\nDana,d@example.com\n")).error).toMatch(/phone/);
    expect(csvToRecords(parseCsv("")).error).toMatch(/empty/);
  });
});

describe("browser phone helpers (web/src/lib/softphone.ts)", () => {
  it("reads the new party from P-Asserted-Identity or Remote-Party-ID after a transfer", async () => {
    const { parseIdentity } = await import("../../web/src/lib/sip-utils");
    expect(parseIdentity('"Carol (Support)" <sip:1003@acme.zen>')).toEqual({ peer: "1003", peerName: "Carol (Support)" });
    expect(parseIdentity("<sip:+441632960010@carrier.example;user=phone>")).toEqual({ peer: "+441632960010", peerName: null });
    expect(parseIdentity("Bob <sip:1002@acme.zen>;party=calling;privacy=off")).toEqual({ peer: "1002", peerName: "Bob" });
    expect(parseIdentity("<tel:+97145550000>")).toEqual({ peer: "+97145550000", peerName: null });
    expect(parseIdentity(undefined)).toBeNull();
    expect(parseIdentity("garbage")).toBeNull();
  });

  it("grades call quality from round trip, jitter and loss", async () => {
    const { estimateMos, gradeOf } = await import("../../web/src/lib/sip-utils");
    expect(estimateMos(20, 2, 0)).toBeGreaterThanOrEqual(4.3);
    expect(gradeOf(estimateMos(20, 2, 0))).toBe("excellent");
    expect(estimateMos(300, 40, 5)).toBeLessThan(estimateMos(20, 2, 0));
    expect(gradeOf(estimateMos(600, 80, 15))).toBe("poor");
  });
});

describe("microphone diagnostics (web/src/lib/audio.ts)", () => {
  it("tells Chromium's fake capture devices from real microphones", async () => {
    const { isTestDevice } = await import("../../web/src/lib/audio");
    expect(isTestDevice("Fake Default Audio Input")).toBe(true);
    expect(isTestDevice("fake audio input 1")).toBe(true);
    expect(isTestDevice("Microphone (Realtek(R) Audio)")).toBe(false);
    expect(isTestDevice("Remote Audio")).toBe(false);
    expect(isTestDevice("")).toBe(false);
    expect(isTestDevice(null)).toBe(false);
  });
  it("explains each getUserMedia failure in words a person can act on", async () => {
    const { micProblem } = await import("../../web/src/lib/audio");
    expect(micProblem("NotFoundError")).toMatch(/No microphone found.*Remote Desktop/);
    expect(micProblem("NotAllowedError")).toMatch(/blocked/);
    expect(micProblem("NotReadableError")).toMatch(/Another app/);
    expect(micProblem(undefined)).toBe("The microphone could not be used.");
  });
  it("tells no microphone apart from a blocked one", async () => {
    const { micIssue, micProblem } = await import("../../web/src/lib/audio");
    expect(micIssue("NotFoundError")).toBe("missing");
    expect(micIssue("DevicesNotFoundError")).toBe("missing");
    expect(micIssue("NotAllowedError")).toBe("blocked");
    expect(micIssue("PermissionDeniedError")).toBe("blocked");
    expect(micIssue("NotReadableError")).toBe("busy");
    expect(micIssue("Weird")).toBe("other");
    expect(micProblem("missing")).not.toMatch(/blocked/i);
    expect(micProblem("missing")).toMatch(/Record from this computer/);
    expect(new Set(["missing", "blocked", "busy"].map((k) => micProblem(k))).size).toBe(3);
  });
});
