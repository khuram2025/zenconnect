import { describe, expect, it } from "vitest";
import { NO_PHONE, canRestartForUpdate, ringingCall, sanitizeState, trayView, wantsRingAlert, type HostPhoneState } from "../../src/main/phone-state";

const ready: HostPhoneState = { bridge: 1, status: "ready", error: null, extension: "1001", call: null, missed: 0 };
const ringing: HostPhoneState = { ...ready, call: { id: "a", direction: "incoming", peer: "1002", peerName: "Omar", state: "ringing", startedAt: 1, answeredAt: null, muted: false, held: false } };

describe("tray and alerts from the console's phone state", () => {
  it("shows status, calls and missed calls", () => {
    expect(trayView(NO_PHONE, false)).toMatchObject({ icon: "off", statusLine: "Signed out" });
    expect(trayView(ready, true)).toMatchObject({ icon: "ready", statusLine: "Extension 1001 · Ready", badge: 0 });
    expect(trayView({ ...ready, missed: 3 }, true)).toMatchObject({ badge: 3, statusLine: "Extension 1001 · Ready · 3 missed" });
    expect(trayView(ringing, true)).toMatchObject({ icon: "ringing", statusLine: "Incoming call: Omar (1002)" });
    expect(trayView({ ...ringing, call: { ...ringing.call!, state: "talking", muted: true } }, true).statusLine).toBe("On a call with Omar (1002) (muted)");
    expect(trayView({ ...ready, status: "failed", error: "Can't reach the phone system" }, true)).toMatchObject({ icon: "failed", tooltip: "ZenConnect: Can't reach the phone system" });
  });

  it("rings only for incoming calls while the console is not in front", () => {
    expect(wantsRingAlert(ringing, false)).toBe(true);
    expect(wantsRingAlert(ringing, true)).toBe(false);
    expect(wantsRingAlert({ ...ringing, call: { ...ringing.call!, direction: "outgoing", state: "dialing" } }, false)).toBe(false);
    expect(wantsRingAlert(ready, false)).toBe(false);
  });

  it("alerts for a caller who waits while another call goes on", () => {
    const busy: HostPhoneState = { ...ringing, call: { ...ringing.call!, id: "c0", peer: "1005", peerName: null, state: "talking" }, waiting: ringing.call! };
    expect(ringingCall(busy)).toBe(busy.waiting);
    expect(ringingCall(ringing)).toBe(ringing.call);
    expect(ringingCall({ ...busy, waiting: undefined })).toBeNull();
    expect(wantsRingAlert(busy, false)).toBe(true);
    expect(wantsRingAlert(busy, true)).toBe(false);
    expect(trayView(busy, true)).toMatchObject({ icon: "ringing", statusLine: "Waiting: Omar (1002)" });
    expect(sanitizeState(busy)).toEqual(busy);
    expect(sanitizeState({ ...busy, waiting: { ...busy.waiting, state: "x" } })).toBeNull();
    expect(sanitizeState(ringing)).not.toHaveProperty("waiting");
  });

  it("never restarts for an update during a call", () => {
    expect(canRestartForUpdate(ready)).toBe(true);
    expect(canRestartForUpdate(ringing)).toBe(false);
  });

  it("checks what the page sends", () => {
    expect(sanitizeState(null)).toBeNull();
    expect(sanitizeState({ status: "hacked" })).toBeNull();
    expect(sanitizeState({ ...ringing, call: { ...ringing.call, state: "x" } })).toBeNull();
    const s = sanitizeState({ ...ringing, missed: -5, extension: "1".repeat(500), extra: "x" })!;
    expect(s.missed).toBe(0);
    expect(s.extension!.length).toBe(200);
    expect(s).not.toHaveProperty("extra");
    expect(s.call).toMatchObject({ peer: "1002", state: "ringing" });
  });
});
