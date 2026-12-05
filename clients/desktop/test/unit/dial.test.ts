import { describe, expect, it } from "vitest";
import { cleanNumber, extractNumber, findDialArg, parseDialUri } from "../../src/main/dial";

describe("call links", () => {
  it("reads tel:, callto:, sip: and zenconnect: links", () => {
    expect(parseDialUri("tel:+1-201-555-0123")).toBe("+12015550123");
    expect(parseDialUri("tel:+971%2050%20123%204567;ext=22")).toBe("+971501234567");
    expect(parseDialUri("TEL:1002")).toBe("1002");
    expect(parseDialUri("callto://+44 20 7946 0958")).toBe("+442079460958");
    expect(parseDialUri("sip:1002@acme.local;transport=ws")).toBe("1002");
    expect(parseDialUri("sips:+97145559001@zen.acme.local")).toBe("+97145559001");
    expect(parseDialUri("zenconnect://dial?number=8001")).toBe("8001");
    expect(parseDialUri("zenconnect://dial/1003")).toBe("1003");
  });

  it("refuses anything that is not a number", () => {
    expect(parseDialUri("sip:alice@example.com")).toBeNull();
    expect(parseDialUri("tel:javascript:alert(1)")).toBeNull();
    expect(parseDialUri("https://example.com")).toBeNull();
    expect(parseDialUri("zenconnect://settings")).toBeNull();
    expect(parseDialUri("tel:")).toBeNull();
    expect(cleanNumber("1".repeat(40))).toBeNull();
  });

  it("finds the link Windows and Linux pass on the command line", () => {
    expect(findDialArg(["C:\\Program Files\\ZenConnect\\ZenConnect.exe", "--allow-file-access", "tel:+15550100"])).toBe("+15550100");
    expect(findDialArg(["/usr/bin/zenconnect", "--hidden"])).toBeNull();
  });

  it("picks a phone number out of copied text", () => {
    expect(extractNumber("Call Dana on +971 50 123 4567 today")).toBe("+971501234567");
    expect(extractNumber("(201) 555-0123")).toBe("2015550123");
    expect(extractNumber("ext 1002")).toBe("1002");
    expect(extractNumber("see tel:+15550100 in the CRM")).toBe("+15550100");
    expect(extractNumber("no number here")).toBeNull();
    expect(extractNumber("on 12")).toBeNull();
  });
});
