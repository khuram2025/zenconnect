/**
 * Bridge between the console's phone and a native host app that loads this console in its own
 * window: the ZenConnect desktop app (Electron preload) today, an Android WebView later.
 *
 * The host injects `window.zenHost` before the console's scripts run. The console then:
 *  - pushes a small phone state whenever it changes (registration, current call, missed count),
 *    so the host can drive its tray icon, taskbar badge, native notification and ring popup;
 *  - says who is waiting while another call goes on, so the host can alert for them too;
 *  - takes commands from the host (answer, decline, hang up, mute, hold, dial, DTMF), so global
 *    hotkeys, tel:/sip: links and the host's own popup work while the console is minimised.
 *
 * In a plain browser `window.zenHost` is undefined and none of this runs. The contract is
 * versioned; a host checks `consoleBridge` on its side before relying on new fields.
 *
 * Plain module (no React), so the server test suite can check it.
 */

/** Bridge version this console speaks. Bump when a field or command changes meaning. */
export const BRIDGE_VERSION = 1;

export interface HostCall {
  id: string;
  direction: "incoming" | "outgoing";
  /** Number or extension of the other party. */
  peer: string;
  peerName: string | null;
  state: "ringing" | "dialing" | "talking";
  startedAt: number;
  answeredAt: number | null;
  muted: boolean;
  held: boolean;
}

export interface HostPhoneState {
  bridge: number;
  /** "none": no phone on this page (signed out, no extension, or another tenant). */
  status: "none" | "off" | "connecting" | "ready" | "failed";
  error: string | null;
  extension: string | null;
  call: HostCall | null;
  /** The caller who has waited longest while another call is in front (absent when nobody waits). */
  waiting?: HostCall;
  /** Missed calls the user has not looked at yet. */
  missed: number;
}

export type HostCommand =
  | { type: "answer" }
  | { type: "decline" }
  | { type: "hangup" }
  | { type: "toggleMute" }
  | { type: "toggleHold" }
  | { type: "dial"; number: string }
  | { type: "dtmf"; tone: string }
  | { type: "markMissedSeen" };

export interface HostCommandResult {
  ok: boolean;
  error?: string;
}

/** What a host injects as `window.zenHost`. Every member is optional so older hosts keep working. */
export interface ZenHost {
  /** Host app name and version, e.g. "desktop/0.1.0". */
  readonly host?: string;
  phoneState?(state: HostPhoneState): void;
  /** Register the console's command handler; returns an unsubscribe function. */
  onCommand?(handler: (cmd: HostCommand) => HostCommandResult): () => void;
}

/** The parts of the softphone the bridge uses (a subset of `Softphone`). */
export interface BridgePhone {
  enabled: boolean;
  status: "off" | "connecting" | "ready" | "failed";
  error: string | null;
  extension: string | null;
  call: HostCall | null;
  /** Callers waiting while another call is in front, longest first. */
  waiting?: HostCall[];
  missed: number;
  answerCall?(id: string): void;
  declineCall?(id: string): void;
  dial(target: string): void;
  answer(): void;
  decline(): void;
  hangup(): void;
  toggleMute(): void;
  toggleHold(): void;
  dtmf(tone: string): void;
  markMissedSeen(): void;
}

export function getHost(): ZenHost | null {
  if (typeof window === "undefined") return null;
  const h = (window as unknown as { zenHost?: ZenHost }).zenHost;
  return h && typeof h === "object" ? h : null;
}

/** True when a native host shows its own call alerts, so the console skips browser notifications. */
export const hostHandlesAlerts = () => typeof getHost()?.phoneState === "function";

export function toHostState(phone: BridgePhone | null): HostPhoneState {
  if (!phone) return { bridge: BRIDGE_VERSION, status: "none", error: null, extension: null, call: null, missed: 0 };
  const c = phone.call;
  const w = phone.waiting?.[0];
  const pick = (x: HostCall): HostCall => ({
    id: x.id, direction: x.direction, peer: x.peer, peerName: x.peerName, state: x.state, startedAt: x.startedAt, answeredAt: x.answeredAt, muted: x.muted, held: x.held,
  });
  return {
    bridge: BRIDGE_VERSION,
    status: phone.enabled ? phone.status : "off",
    error: phone.error,
    extension: phone.extension,
    call: c ? pick(c) : null,
    ...(w ? { waiting: pick(w) } : {}),
    missed: phone.missed,
  };
}

/** Same state? Hosts only hear about real changes. */
export function sameHostState(a: HostPhoneState | null, b: HostPhoneState): boolean {
  return !!a && JSON.stringify(a) === JSON.stringify(b);
}

const DIALABLE = /^[0-9+*#]{1,32}$/;
const DTMF = /^[0-9*#A-Da-d]$/;

/** Run one host command on the console's phone. Never throws: the host gets ok/error back. */
export function runHostCommand(phone: BridgePhone | null, cmd: HostCommand): HostCommandResult {
  if (!phone) return { ok: false, error: "No phone on this page. Sign in with a user that has an extension." };
  const c = phone.call;
  const ringing = !!c && c.direction === "incoming" && c.state === "ringing";
  // With another call in front, answer and decline are for the caller who waits.
  const next = ringing ? undefined : phone.waiting?.[0];
  try {
    switch (cmd?.type) {
      case "answer":
        if (next && phone.answerCall) phone.answerCall(next.id);
        else if (ringing) phone.answer();
        else return { ok: false, error: "No call is ringing" };
        return { ok: true };
      case "decline":
        if (next && phone.declineCall) phone.declineCall(next.id);
        else if (ringing) phone.decline();
        else return { ok: false, error: "No call is ringing" };
        return { ok: true };
      case "hangup":
        if (!c) return { ok: false, error: "No call to hang up" };
        // A ringing incoming call is declined, so it is logged as declined rather than missed.
        if (ringing) phone.decline();
        else phone.hangup();
        return { ok: true };
      case "toggleMute":
        if (!c || c.state !== "talking") return { ok: false, error: "No call in progress" };
        phone.toggleMute();
        return { ok: true };
      case "toggleHold":
        if (!c || c.state !== "talking") return { ok: false, error: "No call in progress" };
        phone.toggleHold();
        return { ok: true };
      case "dtmf":
        if (!c || c.state !== "talking" || !DTMF.test(String(cmd.tone))) return { ok: false, error: "No call in progress" };
        phone.dtmf(String(cmd.tone).toUpperCase());
        return { ok: true };
      case "dial": {
        const n = String(cmd.number ?? "").replace(/[\s().-]/g, "");
        if (!DIALABLE.test(n)) return { ok: false, error: "That is not a phone number" };
        if (!phone.enabled) return { ok: false, error: "The console phone is turned off" };
        if (phone.status !== "ready") return { ok: false, error: "The phone is not connected yet" };
        phone.dial(n);
        return { ok: true };
      }
      case "markMissedSeen":
        phone.markMissedSeen();
        return { ok: true };
      default:
        return { ok: false, error: "Unknown command" };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "The phone could not do that" };
  }
}
