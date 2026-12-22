import { describe, expect, it, vi } from "vitest";
import { runHostCommand, sameHostState, toHostState, type BridgePhone, type HostCall } from "../../web/src/lib/host-bridge";

const ringing: HostCall = { id: "c1", direction: "incoming", peer: "1002", peerName: "Omar", state: "ringing", startedAt: 1, answeredAt: null, muted: false, held: false };
const talking: HostCall = { ...ringing, state: "talking", answeredAt: 2 };

function fakePhone(p: Partial<BridgePhone> = {}): BridgePhone {
  return {
    enabled: true, status: "ready", error: null, extension: "1001", call: null, missed: 0,
    dial: vi.fn(), answer: vi.fn(), decline: vi.fn(), hangup: vi.fn(), toggleMute: vi.fn(), toggleHold: vi.fn(), dtmf: vi.fn(), markMissedSeen: vi.fn(),
    ...p,
  };
}

describe("desktop host bridge (web/src/lib/host-bridge.ts)", () => {
  it("reports no phone, a turned-off phone and a live call", () => {
    expect(toHostState(null)).toMatchObject({ bridge: 1, status: "none", call: null, missed: 0 });
    expect(toHostState(fakePhone({ enabled: false })).status).toBe("off");
    const s = toHostState(fakePhone({ call: ringing, missed: 2 }));
    expect(s).toMatchObject({ status: "ready", extension: "1001", missed: 2, call: { id: "c1", peer: "1002", peerName: "Omar", state: "ringing" } });
    expect(sameHostState(s, toHostState(fakePhone({ call: ringing, missed: 2 })))).toBe(true);
    expect(sameHostState(s, toHostState(fakePhone({ call: { ...ringing, muted: true }, missed: 2 })))).toBe(false);
  });

  it("answers, declines and hangs up only when that makes sense", () => {
    const idle = fakePhone();
    expect(runHostCommand(idle, { type: "answer" })).toEqual({ ok: false, error: "No call is ringing" });
    expect(runHostCommand(idle, { type: "hangup" }).ok).toBe(false);

    const r = fakePhone({ call: ringing });
    expect(runHostCommand(r, { type: "answer" })).toEqual({ ok: true });
    expect(r.answer).toHaveBeenCalledOnce();
    // Hanging up a ringing call declines it (logged as declined, not missed).
    expect(runHostCommand(r, { type: "hangup" })).toEqual({ ok: true });
    expect(r.decline).toHaveBeenCalledOnce();
    expect(r.hangup).not.toHaveBeenCalled();

    const t = fakePhone({ call: talking });
    expect(runHostCommand(t, { type: "hangup" }).ok).toBe(true);
    expect(t.hangup).toHaveBeenCalledOnce();
    expect(runHostCommand(t, { type: "toggleMute" }).ok).toBe(true);
    expect(runHostCommand(t, { type: "toggleHold" }).ok).toBe(true);
    expect(runHostCommand(t, { type: "dtmf", tone: "5" }).ok).toBe(true);
    expect(t.dtmf).toHaveBeenCalledWith("5");
    expect(runHostCommand(t, { type: "dtmf", tone: "55" }).ok).toBe(false);
  });

  it("dials clean numbers only when the phone is ready", () => {
    const p = fakePhone();
    expect(runHostCommand(p, { type: "dial", number: "+971 (50) 123-4567" })).toEqual({ ok: true });
    expect(p.dial).toHaveBeenCalledWith("+971501234567");
    expect(runHostCommand(p, { type: "dial", number: "javascript:alert(1)" }).ok).toBe(false);
    expect(runHostCommand(fakePhone({ status: "connecting" }), { type: "dial", number: "1002" }).error).toMatch(/not connected/);
    expect(runHostCommand(fakePhone({ enabled: false }), { type: "dial", number: "1002" }).error).toMatch(/turned off/);
    expect(runHostCommand(null, { type: "dial", number: "1002" }).ok).toBe(false);
  });

  it("answers and declines the caller who waits, and leaves the call in front alone", () => {
    const next: HostCall = { ...ringing, id: "c2", peer: "1003", peerName: null };
    const p = fakePhone({ call: talking, waiting: [next], answerCall: vi.fn(), declineCall: vi.fn() });
    expect(toHostState(p).waiting).toMatchObject({ id: "c2", peer: "1003", state: "ringing" });
    expect(toHostState(fakePhone({ call: talking, waiting: [] }))).not.toHaveProperty("waiting");
    expect(runHostCommand(p, { type: "answer" }).ok).toBe(true);
    expect(p.answerCall).toHaveBeenCalledWith("c2");
    expect(runHostCommand(p, { type: "decline" }).ok).toBe(true);
    expect(p.declineCall).toHaveBeenCalledWith("c2");
    // Hanging up is for the call in front, also while somebody waits.
    expect(runHostCommand(p, { type: "hangup" }).ok).toBe(true);
    expect(p.hangup).toHaveBeenCalledOnce();
    expect(p.answer).not.toHaveBeenCalled();
    expect(p.decline).not.toHaveBeenCalled();
    // The call in front still rings: answer is for that one.
    const both = fakePhone({ call: ringing, waiting: [next], answerCall: vi.fn() });
    runHostCommand(both, { type: "answer" });
    expect(both.answer).toHaveBeenCalledOnce();
    expect(both.answerCall).not.toHaveBeenCalled();
  });

  it("turns phone errors into a result instead of throwing", () => {
    const p = fakePhone({ dial: () => { throw new Error("Finish the current call first"); } });
    expect(runHostCommand(p, { type: "dial", number: "1002" })).toEqual({ ok: false, error: "Finish the current call first" });
    expect(runHostCommand(p, { type: "bogus" } as never)).toEqual({ ok: false, error: "Unknown command" });
  });
});
