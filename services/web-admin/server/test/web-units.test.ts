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

  it("reports skipped contacts and rejects ambiguous imports", () => {
    expect(csvToRecords(parseCsv("phone,name\n123,A\n,B")).missingPhones).toBe(1);
    expect(csvToRecords(parseCsv("phone,Phone\n123,456")).error).toMatch(/unique/);
    expect(csvToRecords(parseCsv('phone,name\n123,"Alice')).error).toMatch(/quote/);
    expect(csvToRecords(parseCsv("phone,name\n123,A,B")).error).toMatch(/row 2/);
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

describe("typed numbers to E.164 (server/src/lib/dialing.ts)", async () => {
  const { toE164 } = await import("../src/lib/dialing");
  const ae = { country_code: "971", national_prefix: "0", international_prefix: "00" };
  const ok = (v: string, d?: Parameters<typeof toE164>[1]) => toE164(v, d);

  it("reads international, local and older broken forms", () => {
    expect(ok("+971 4 234 5678")).toEqual({ ok: true, e164: "+97142345678" });
    expect(ok("00971 4 234 5678")).toEqual({ ok: true, e164: "+97142345678" });
    expect(ok("+00971 4 234 5678")).toEqual({ ok: true, e164: "+97142345678" });
    expect(ok("(04) 234-5678", ae)).toEqual({ ok: true, e164: "+97142345678" });
    expect(ok("+04 234 5678", ae)).toEqual({ ok: true, e164: "+97142345678" });
    expect(ok("050 123 4567", ae)).toEqual({ ok: true, e164: "+971501234567" });
    expect(ok("971501234567", ae)).toEqual({ ok: true, e164: "+971501234567" });
  });

  it("uses the country's own prefixes", () => {
    const us = { country_code: "1", national_prefix: "", international_prefix: "011" };
    expect(ok("(212) 555-0100", us)).toEqual({ ok: true, e164: "+12125550100" });
    expect(ok("1 212 555 0100", us)).toEqual({ ok: true, e164: "+12125550100" });
    expect(ok("011 44 20 7946 0000", us)).toEqual({ ok: true, e164: "+442079460000" });
    expect(ok("0044 20 7946 0000", us)).toEqual({ ok: true, e164: "+442079460000" });
    const qa = { country_code: "974", national_prefix: "", international_prefix: "00" };
    expect(ok("4412 3456", qa)).toEqual({ ok: true, e164: "+97444123456" });
  });

  it("says what is wrong", () => {
    expect(ok("04 234 5678")).toMatchObject({ ok: false, message: expect.stringMatching(/country/) });
    expect(ok("234 5678", ae)).toMatchObject({ ok: false, message: expect.stringMatching(/Start with 0/) });
    expect(ok("+971 4", ae)).toMatchObject({ ok: false, message: "This number is too short" });
    expect(ok("12+34")).toMatchObject({ ok: false });
    expect(ok("call me")).toMatchObject({ ok: false });
    expect(ok("")).toMatchObject({ ok: false, message: "Enter a number" });
  });
});

describe("Team directory line presence (web/src/lib/line-presence.ts)", () => {
  const line = (state: "idle" | "ringing" | "on_call" | "on_hold", registered: boolean | null) => ({ extension: "1100", state, user_id: null, since: "2026-12-06T01:00:00Z", registered });
  it("shows a phone-only extension's call and registration", async () => {
    const { linePresence } = await import("../../web/src/lib/line-presence");
    expect(linePresence("1100", line("idle", true), true)).toMatchObject({ availability: "available", label: "Phone online", phone_online: true });
    expect(linePresence("1100", line("idle", false), true)).toMatchObject({ availability: "offline", label: "Phone offline" });
    expect(linePresence("1100", null, true)).toMatchObject({ availability: "offline", label: "Phone offline", phone_online: false });
    expect(linePresence("1100", null, false)).toMatchObject({ availability: "offline", label: "Phone status unknown", phone_online: null });
    expect(linePresence("1100", line("ringing", true), true)).toMatchObject({ availability: "available", activity: "ringing" });
    expect(linePresence("1100", line("on_call", true), true)).toMatchObject({ availability: "busy", activity: "on_call", on_call_since: "2026-12-06T01:00:00Z" });
    expect(linePresence("1100", line("on_hold", null), false)).toMatchObject({ availability: "busy", label: "On hold" });
  });
});
