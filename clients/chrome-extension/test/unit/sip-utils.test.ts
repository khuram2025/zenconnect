import { describe, expect, it } from "vitest";
import { displayName, duration, estimateMos, initialsOf, findNumbers, formatNumber, gradeOf, isTestDevice, micProblem, normalizeNumber, normalizeServer, normalizeTenant, parseIdentity, sipSocketUrl } from "../../src/core/sip-utils";

describe("normalizeNumber", () => {
  it.each([
    ["1002", "1002"],
    ["+1 (415) 555-0100", "+14155550100"],
    ["tel:+44-20-7946-0958", "+442079460958"],
    ["tel:%2B971%204%20555%209001", "+97145559001"],
    ["callto://0041445556677", "+41445556677"],
    ["sip:1003@acme.local", "1003"],
    ["sip:1003@acme.local;transport=ws", "1003"],
    ["+1 415 555 0100 x123", "+14155550100"],
    ["tel:+14155550100;ext=12", "+14155550100"],
    ["*97", "*97"],
    ["  020 7946 0958 ", "02079460958"],
  ])("%s -> %s", (input, out) => expect(normalizeNumber(input)).toBe(out));

  it.each(["", "hello", "tel:", "+*12", "1".repeat(21)])("rejects %j", (input) => expect(normalizeNumber(input)).toBeNull());
});

describe("findNumbers", () => {
  const nums = (t: string) => findNumbers(t).map((f) => f.number);
  it("finds the usual ways people write phone numbers", () => {
    expect(nums("Call +1 (415) 555-0100 or 020 7946 0958, fax 0044 20 7946 0959.")).toEqual(["+14155550100", "02079460958", "+442079460959"]);
    expect(nums("Mobile: +971-50-555-1234")).toEqual(["+971505551234"]);
    expect(nums("Ref +99900 1234567")).toEqual(["+999001234567"]);
  });
  it("gives the position and text so the page can be marked without editing it", () => {
    const t = "Phone: 415.555.0100 now";
    const [f] = findNumbers(t);
    expect(f).toMatchObject({ index: 7, text: "415.555.0100", number: "4155550100" });
  });
  it("skips things that only look like numbers", () => {
    expect(nums("on 2026-12-05 at 10.30, server 192.168.10.20, total 1234.56")).toEqual([]);
    expect(nums("order 123456789012345678 and id 1234567890123")).toEqual([]);
    expect(nums("ext 1002 is short")).toEqual([]);
    expect(nums("https://example.com/item/4155550100")).toEqual([]);
    expect(nums("05/12/2026")).toEqual([]);
  });
});

describe("display helpers", () => {
  it("formats numbers for reading", () => {
    expect(formatNumber("1002")).toBe("1002");
    expect(formatNumber("+14155550100")).toBe("+1 415 555 0100");
    expect(formatNumber("+97145559001")).toBe("+97145559001");
  });
  it("formats durations", () => {
    expect(duration(0)).toBe("0:00");
    expect(duration(75)).toBe("1:15");
    expect(duration(3725)).toBe("1:02:05");
  });
});

describe("server address", () => {
  it("accepts what agents type", () => {
    expect(normalizeServer("pbx.acme.com:9443")).toBe("https://pbx.acme.com:9443");
    expect(normalizeServer(" https://10.0.0.5:9443/agent ")).toBe("https://10.0.0.5:9443");
    expect(normalizeServer("http://localhost:8090")).toBe("http://localhost:8090");
    expect(normalizeServer("ftp://x")).toBeNull();
    expect(normalizeServer("")).toBeNull();
  });
  it("uses the server's SIP WebSocket, or the console's /sip/ws", () => {
    expect(sipSocketUrl("https://10.0.0.5:9443", null)).toBe("wss://10.0.0.5:9443/sip/ws");
    expect(sipSocketUrl("http://localhost:8090", null)).toBe("ws://localhost:8090/sip/ws");
    expect(sipSocketUrl("https://x", "wss://edge.example:8443")).toBe("wss://edge.example:8443");
  });
});

describe("call quality and identity (same as the console)", () => {
  it("grades MOS", () => {
    expect(estimateMos(20, 2, 0)).toBeGreaterThanOrEqual(4.3);
    expect(gradeOf(estimateMos(400, 60, 8))).toBe("poor");
  });
  it("reads the new party after a transfer", () => {
    expect(parseIdentity('"Bob Smith" <sip:1003@acme.local>')).toEqual({ peer: "1003", peerName: "Bob Smith" });
    expect(parseIdentity("<tel:+441632960010>")).toEqual({ peer: "+441632960010", peerName: null });
    expect(parseIdentity("garbage")).toBeNull();
  });
});

describe("names", () => {
  it("drops a caller name that is only the number again", () => {
    expect(displayName("+441632960100", "+441632960100")).toBeNull();
    expect(displayName("+44 1632 960100", "+441632960100")).toBeNull();
    expect(displayName("Bob", "1002")).toBe("Bob");
    expect(displayName("", "1002")).toBeNull();
  });
  it("makes avatar initials from words only", () => {
    expect(initialsOf("Alice (1001)")).toBe("A");
    expect(initialsOf("Bob Smith")).toBe("BS");
    expect(initialsOf("محمد علي")).toBe("مع");
    expect(initialsOf("1001")).toBe("?");
  });
});

describe("sign-in by extension and microphone diagnostics", () => {
  it("normalizes the company a person types", () => {
    expect(normalizeTenant("  ACME ")).toBe("acme");
    expect(normalizeTenant("https://Acme.Example.com/")).toBe("acme.example.com");
  });
  it("labels Chromium's fake capture device as test audio, not a microphone", () => {
    expect(isTestDevice("Fake Default Audio Input")).toBe(true);
    expect(isTestDevice("Headset Microphone (Jabra)")).toBe(false);
    expect(isTestDevice(undefined)).toBe(false);
  });
  it("names the microphone problem from the getUserMedia error", () => {
    expect(micProblem("NotFoundError")).toMatch(/No microphone found.*Remote Desktop/);
    expect(micProblem("NotAllowedError")).toMatch(/blocked/);
    expect(micProblem("NotReadableError")).toMatch(/Another app/);
  });
});

describe("microphone problems are told apart", () => {
  it("classifies getUserMedia errors as no device, blocked or busy", async () => {
    const { micIssue } = await import("../../src/core/sip-utils");
    expect(micIssue("NotFoundError")).toBe("missing");
    expect(micIssue("OverconstrainedError")).toBe("missing");
    expect(micIssue("NotAllowedError")).toBe("blocked");
    expect(micIssue("SecurityError")).toBe("blocked");
    expect(micIssue("NotReadableError")).toBe("busy");
    expect(micIssue("TypeError")).toBe("other");
  });
  it("gives a different, actionable message for each", () => {
    const texts = ["missing", "blocked", "busy"].map((k) => micProblem(k));
    expect(new Set(texts).size).toBe(3);
    expect(micProblem("missing")).toMatch(/No microphone found.*Remote Desktop.*Record from this computer/);
    expect(micProblem("blocked")).toMatch(/blocked/);
    expect(micProblem("missing")).not.toMatch(/blocked/i);
    expect(micProblem("NotFoundError")).toBe(micProblem("missing"));
  });
});
