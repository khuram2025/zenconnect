/**
 * One answer to "does this trunk work?" for every screen (Company dashboard, Lines, trunk pages, Getting started).
 * The checks (registration and SIP OPTIONS, services/pbx-control trunkmonitor.py) are only a sign: some carriers
 * never accept a registration or ignore OPTIONS and still carry calls. So a trunk that carried a call in the last
 * 24 hours works, unless its network link is down or it answered checks after that call and stopped since.
 * Silence from a carrier that did not answer one check in seven days says nothing either. Not knowing is not a
 * fault. services/ops applies the same rule to its alerts (internal/probe/trunk.go).
 */
export type TrunkCheck = "up" | "down" | "degraded" | "unknown";
export type TrunkHealthState = TrunkCheck | "off";

export interface TrunkFacts {
  enabled: boolean;
  /** The latest fresh check, or "unknown" without one. */
  state: TrunkCheck;
  detail: string;
  /** The network link to the carrier, when it was checked. */
  link: boolean | null;
  /** The SIP answer to the latest check. */
  code: number | null;
  registration: string | null;
  /** The last call the trunk carried: one that came in, or one we placed that was answered. */
  last_call_at: string | null;
  /** The last check that found the trunk up. */
  last_up_at: string | null;
}

export interface TrunkVerdict {
  state: TrunkHealthState;
  detail: string;
  /** Calls can go through (a degraded trunk still carries calls). */
  working: boolean;
  /** Someone has to act. */
  fault: boolean;
  /** Working because of recent calls, although the checks do not confirm it. */
  by_calls: boolean;
}

/** How the monitor words a check without any answer (services/pbx-control/trunkmonitor.py). */
const NO_REPLY = "No valid SIP reply";
export const RECENT_CALL_MS = 24 * 3600_000;

export function judgeTrunk(t: TrunkFacts, now: number): TrunkVerdict {
  const verdict = (state: TrunkHealthState, detail = t.detail, by_calls = false): TrunkVerdict =>
    ({ state, detail, working: state === "up" || state === "degraded", fault: state === "down", by_calls });
  if (!t.enabled) return verdict("off");
  if (t.state === "up") return verdict("up");
  if (t.link === false) return verdict("down");
  const call = t.last_call_at ? Date.parse(t.last_call_at) : NaN;
  const up = t.last_up_at ? Date.parse(t.last_up_at) : NaN;
  if (now - call < RECENT_CALL_MS && !(up > call)) {
    return verdict("up", t.registration === "failed"
      ? "Carrying calls. The carrier does not accept the registration, so check the sign-in details if incoming calls stop."
      : "Carrying calls. The carrier does not confirm the automatic checks.", true);
  }
  if (t.state === "down" && t.code !== null && t.code >= 200 && t.code < 300) {
    return verdict("degraded", "The carrier answers, but the registration is not accepted. Outgoing calls may work; incoming calls may not arrive.");
  }
  if (t.state === "down" && !t.last_up_at && t.registration !== "failed" && t.registration !== "down" && t.detail.startsWith(NO_REPLY)) {
    return verdict("unknown", "The carrier does not answer the automatic checks, and there was no call in the last 24 hours.");
  }
  return verdict(t.state);
}
