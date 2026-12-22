/**
 * What the desktop shows for the console's phone state: tray icon, tooltip, badge, and whether
 * an incoming-call alert should be up. Pure, so it is unit-tested.
 */
import type { HostCall, HostPhoneState } from "../../../../services/web-admin/web/src/lib/host-bridge";

export type { HostPhoneState, HostCommand, HostCommandResult, HostCall } from "../../../../services/web-admin/web/src/lib/host-bridge";

export const NO_PHONE: HostPhoneState = { bridge: 1, status: "none", error: null, extension: null, call: null, missed: 0 };

export type TrayIcon = "off" | "connecting" | "ready" | "failed" | "ringing" | "call";

export interface TrayView {
  icon: TrayIcon;
  tooltip: string;
  /** First line of the tray menu. */
  statusLine: string;
  badge: number;
}

export function trayView(s: HostPhoneState, signedIn: boolean): TrayView {
  const ext = s.extension ? `Extension ${s.extension}` : "ZenConnect";
  const badge = s.missed > 0 ? s.missed : 0;
  const missed = badge ? ` · ${badge} missed` : "";
  if (s.call?.state === "talking" && s.waiting) {
    const who = s.waiting.peerName ? `${s.waiting.peerName} (${s.waiting.peer})` : s.waiting.peer;
    return { icon: "ringing", tooltip: `ZenConnect: ${who} is waiting`, statusLine: `Waiting: ${who}`, badge };
  }
  if (s.call) {
    const who = s.call.peerName ? `${s.call.peerName} (${s.call.peer})` : s.call.peer;
    if (s.call.state === "ringing") return { icon: "ringing", tooltip: `ZenConnect: incoming call from ${who}`, statusLine: `Incoming call: ${who}`, badge };
    const st = s.call.state === "dialing" ? "Calling" : s.call.held ? "On hold with" : "On a call with";
    return { icon: "call", tooltip: `ZenConnect: ${st} ${who}`, statusLine: `${st} ${who}${s.call.muted ? " (muted)" : ""}`, badge };
  }
  switch (s.status) {
    case "ready": return { icon: "ready", tooltip: `ZenConnect: ${ext}, ready${missed}`, statusLine: `${ext} · Ready${missed}`, badge };
    case "connecting": return { icon: "connecting", tooltip: `ZenConnect: ${ext}, connecting…`, statusLine: `${ext} · Connecting…`, badge };
    case "failed": return { icon: "failed", tooltip: `ZenConnect: ${s.error ?? "phone not connected"}`, statusLine: `${ext} · Not connected`, badge };
    case "off": return { icon: "off", tooltip: `ZenConnect: console phone is off${missed}`, statusLine: `${ext} · Phone off`, badge };
    default: return { icon: "off", tooltip: signedIn ? "ZenConnect: no phone on this account" : "ZenConnect: signed out", statusLine: signedIn ? "No phone on this page" : "Signed out", badge };
  }
}

/** The caller to answer: the call that rings, or the one waiting while another call goes on. */
export function ringingCall(s: HostPhoneState): HostCall | null {
  if (s.call?.direction === "incoming" && s.call.state === "ringing") return s.call;
  return s.waiting ?? null;
}

/** The incoming-call alert is up while a call rings and the user is not looking at the console. */
export function wantsRingAlert(s: HostPhoneState, consoleFocused: boolean): boolean {
  return !!ringingCall(s) && !consoleFocused;
}

/** Restarting for an update drops calls, so it waits until the phone is idle. */
export function canRestartForUpdate(s: HostPhoneState): boolean {
  return !s.call;
}

/** Validates what the console sends before the main process trusts it. */
export function sanitizeState(raw: unknown): HostPhoneState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const statuses = ["none", "off", "connecting", "ready", "failed"];
  if (!statuses.includes(r.status as string)) return null;
  const s200 = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : null);
  const readCall = (v: unknown): HostCall | null | undefined => {
    const c = v as Record<string, unknown> | null;
    if (!c || typeof c !== "object") return null;
    if (!["incoming", "outgoing"].includes(c.direction as string) || !["ringing", "dialing", "talking"].includes(c.state as string)) return undefined;
    return {
      id: s200(c.id) ?? "",
      direction: c.direction as "incoming" | "outgoing",
      peer: s200(c.peer) ?? "unknown",
      peerName: s200(c.peerName),
      state: c.state as "ringing" | "dialing" | "talking",
      startedAt: Number(c.startedAt) || 0,
      answeredAt: typeof c.answeredAt === "number" ? c.answeredAt : null,
      muted: !!c.muted,
      held: !!c.held,
    };
  };
  const call = readCall(r.call);
  const waiting = readCall(r.waiting);
  if (call === undefined || waiting === undefined) return null;
  return {
    bridge: Number(r.bridge) || 1,
    status: r.status as HostPhoneState["status"],
    error: s200(r.error),
    extension: s200(r.extension),
    call,
    ...(waiting ? { waiting } : {}),
    missed: Math.max(0, Math.min(999, Math.floor(Number(r.missed) || 0))),
  };
}
