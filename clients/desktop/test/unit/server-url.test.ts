import { describe, expect, it } from "vitest";
import { hostnameOf, isServerOrigin, normalizeServerUrl } from "../../src/main/server-url";

describe("server address", () => {
  it("adds https and the console port when left out", () => {
    expect(normalizeServerUrl("192.168.1.50")).toBe("https://192.168.1.50:9443");
    expect(normalizeServerUrl(" zen.acme.local ")).toBe("https://zen.acme.local:9443");
    expect(normalizeServerUrl("zen.acme.local:8443")).toBe("https://zen.acme.local:8443");
    expect(normalizeServerUrl("https://zen.example.com:443/agent?x=1")).toBe("https://zen.example.com");
    expect(normalizeServerUrl("https://zen.example.com/")).toBe("https://zen.example.com:9443");
    expect(normalizeServerUrl("[fd00::5]")).toBe("https://[fd00::5]:9443");
  });

  it("refuses plain http, credentials and junk", () => {
    expect(() => normalizeServerUrl("http://zen.acme.local")).toThrow(/https/);
    expect(() => normalizeServerUrl("https://u:p@zen.acme.local")).toThrow(/password/);
    expect(() => normalizeServerUrl("")).toThrow(/Enter/);
    expect(() => normalizeServerUrl("ftp://x")).toThrow();
  });

  it("matches the console origin exactly", () => {
    const o = "https://192.168.1.50:9443";
    expect(isServerOrigin("https://192.168.1.50:9443/t/1/agent", o)).toBe(true);
    expect(isServerOrigin("https://192.168.1.50:8443/", o)).toBe(false);
    expect(isServerOrigin("https://evil.example/https://192.168.1.50:9443", o)).toBe(false);
    expect(isServerOrigin("file:///x", null)).toBe(false);
    expect(hostnameOf("https://[fd00::5]:9443")).toBe("fd00::5");
  });
});
