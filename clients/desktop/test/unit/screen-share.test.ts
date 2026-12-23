import { describe, expect, it } from "vitest";
import { mayAskForScreen, shareQuestion } from "../../src/main/screen-share";

const server = "https://192.168.1.50:9443";
const ok = { frame: { parent: null }, securityOrigin: `${server}/`, videoRequested: true, userGesture: true };

describe("screen sharing", () => {
  it("is for the console's own page, after a click", () => {
    expect(mayAskForScreen(ok, server)).toBe(true);
    expect(mayAskForScreen({ ...ok, securityOrigin: "https://example.com/" }, server)).toBe(false);
    expect(mayAskForScreen({ ...ok, userGesture: false }, server)).toBe(false);
    expect(mayAskForScreen({ ...ok, videoRequested: false }, server)).toBe(false);
    expect(mayAskForScreen({ ...ok, frame: null }, server)).toBe(false);
    expect(mayAskForScreen({ ...ok, frame: { parent: {} } }, server)).toBe(false);
    expect(mayAskForScreen(ok, null)).toBe(false);
  });
  it("asks which screen when there is more than one", () => {
    expect(shareQuestion([{ id: "screen:1:0", name: "Entire screen" }], "192.168.1.50").buttons).toEqual(["Share my screen", "Don't share"]);
    expect(shareQuestion([{ id: "screen:1:0", name: "Screen 1" }, { id: "screen:2:0", name: "" }], "192.168.1.50").buttons)
      .toEqual(["Screen 1", "Screen 2", "Don't share"]);
  });
});
