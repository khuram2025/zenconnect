import { describe, expect, it } from "vitest";
import { DEFAULTS, DEFAULT_HOTKEYS, effectiveSettings, hotkeyConflicts, isValidAccelerator, lockedFields, policyPath, readPolicy } from "../../src/main/config";
import { testCa } from "../support/certs";

describe("settings and administrator policy", () => {
  it("starts from defaults and keeps the user's valid choices", () => {
    expect(effectiveSettings(null)).toEqual(DEFAULTS);
    const s = effectiveSettings({ serverUrl: "10.0.0.5", openAtLogin: false, hotkeys: { ...DEFAULT_HOTKEYS, answer: "Alt+F9" }, pinnedSha256: ["AB:CD", "a".repeat(64)] });
    expect(s.serverUrl).toBe("https://10.0.0.5:9443");
    expect(s.openAtLogin).toBe(false);
    expect(s.hotkeys.answer).toBe("Alt+F9");
    expect(s.pinnedSha256).toEqual(["a".repeat(64)]);
    expect(effectiveSettings({ serverUrl: "http://bad" }).serverUrl).toBeNull();
  });

  it("lets the policy file win and lock fields", () => {
    const { caPem } = testCa();
    const s = effectiveSettings({ serverUrl: "other.local", updateUrl: "https://x" }, { server: "zen.acme.local", caPem, updateUrl: "", lockServer: true, hotkeys: { mute: "Ctrl+Shift+F8" } });
    expect(s.serverUrl).toBe("https://zen.acme.local:9443");
    expect(s.caPems).toHaveLength(1);
    expect(s.updateUrl).toBe("");
    expect(s.hotkeys.mute).toBe("Ctrl+Shift+F8");
    const l = lockedFields({ server: "x", lockServer: true, updateUrl: "", hotkeys: { mute: "Ctrl+Shift+F8" } });
    expect([...l].sort()).toEqual(["hotkeys.mute", "serverUrl", "updateUrl"]);
  });

  it("reads the policy file and survives a broken one", () => {
    const files: Record<string, string> = { "/p.json": JSON.stringify({ server: "zen.local", caFile: "/ca.crt" }), "/ca.crt": "PEM", "/bad.json": "{oops" };
    const read = (p: string) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p]!;
    };
    expect(readPolicy("/p.json", read)).toEqual({ policy: { server: "zen.local", caFile: "/ca.crt", caPem: "PEM" }, error: null });
    expect(readPolicy("/missing.json", read)).toEqual({ policy: {}, error: null });
    expect(readPolicy("/bad.json", read).error).toMatch(/Ignoring/);
    expect(policyPath("win32", { ProgramData: "C:\\ProgramData" })).toMatch(/ZenConnect.desktop\.json$/);
    expect(policyPath("linux", {})).toBe("/etc/zenconnect/desktop.json");
    expect(policyPath("linux", { ZENCONNECT_POLICY: "/tmp/p.json" })).toBe("/tmp/p.json");
  });

  it("checks hotkeys before registering them", () => {
    for (const k of Object.values(DEFAULT_HOTKEYS)) expect(isValidAccelerator(k)).toBe(true);
    expect(isValidAccelerator("")).toBe(true);
    expect(isValidAccelerator("A")).toBe(false);
    expect(isValidAccelerator("Ctrl+")).toBe(false);
    expect(isValidAccelerator("Hyper+A")).toBe(false);
    expect(isValidAccelerator("Ctrl+Shift+F12")).toBe(true);
    expect(hotkeyConflicts(DEFAULT_HOTKEYS)).toEqual([]);
    expect(hotkeyConflicts({ ...DEFAULT_HOTKEYS, mute: DEFAULT_HOTKEYS.answer })).toHaveLength(1);
  });
});
