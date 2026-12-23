// Which call is in front, which ones wait, and what rings, when the browser phone holds several calls at
// once. Pure helpers (no browser or app imports), so tests can load them.

/** Calls one browser phone holds at a time (talking, on hold and ringing together). */
export const MAX_CALLS = 4;
/** An extension, a phone number or a feature code. */
export const DIALABLE_TARGET = /^\+?[0-9*#]{2,20}$/;

export interface CallLike {
  id: string;
  direction: "incoming" | "outgoing";
  state: "ringing" | "dialing" | "talking";
  held: boolean;
  startedAt: number;
  answering?: boolean;
}

/** An incoming call nobody has answered yet. */
export const isRinging = (c: CallLike) => c.direction === "incoming" && c.state === "ringing" && !c.answering;
/** A call whose sound the person is listening to now: talking, being answered, or being dialled. */
export const isLive = (c: CallLike) => !isRinging(c) && !(c.state === "talking" && c.held);

/** The call to show when the one in front ends: the live one, then one that rings, then the newest on hold. */
export function nextInFront(calls: CallLike[]): string | null {
  const newest = (list: CallLike[]) => [...list].sort((a, b) => b.startedAt - a.startedAt)[0]?.id ?? null;
  const oldest = (list: CallLike[]) => [...list].sort((a, b) => a.startedAt - b.startedAt)[0]?.id ?? null;
  return newest(calls.filter(isLive)) ?? oldest(calls.filter(isRinging)) ?? newest(calls);
}

/** Incoming calls that ring while another call is in front, oldest first (they have waited longest). */
export function waitingCalls<T extends CallLike>(calls: T[], front: string | null): T[] {
  return calls.filter((c) => c.id !== front && isRinging(c)).sort((a, b) => a.startedAt - b.startedAt);
}

/** What the person hears about ringing calls: the full ring, a soft beep during a call, or nothing. */
export function ringMode(calls: CallLike[]): "ring" | "waiting" | null {
  if (!calls.some(isRinging)) return null;
  return calls.some(isLive) ? "waiting" : "ring";
}

/** Answered by another phone of the same line or group (RFC 3326 Reason on the CANCEL), so not a missed call. */
export function answeredElsewhere(reason: string | undefined | null): boolean {
  return !!reason && (/;\s*cause\s*=\s*200\b/i.test(reason) || /completed elsewhere|answered elsewhere/i.test(reason));
}

/** One call kept over a page refresh: its SIP dialog, and what the screen showed. */
export interface SavedCall {
  id: string;
  call_id: string;
  local_tag: string;
  remote_tag: string;
  local_seq: number | null;
  remote_seq: number | null;
  local_uri: string;
  remote_uri: string;
  remote_target: string;
  route_set: string[];
  direction: "incoming" | "outgoing";
  peer: string;
  peerName: string | null;
  startedAt: number;
  answeredAt: number;
  held: boolean;
  muted: boolean;
  inConference: boolean;
  consultOf: string | null;
  videoLine: boolean;
}
export interface SavedPhone { v: 1; extension: string; domain: string; savedAt: number; front: string | null; calls: SavedCall[] }

/** The phone system ends a call whose page has not come back after this long (pbx-control PHONE_GRACE_S). */
export const RESUME_WITHIN_MS = 20_000;

/** The saved calls, when they belong to this line and are recent enough to pick up again. */
export function readSaved(text: string | null, extension: string, domain: string, now: number): SavedPhone | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as SavedPhone;
    if (s?.v !== 1 || s.extension !== extension || s.domain !== domain || !Array.isArray(s.calls) || !s.calls.length) return null;
    const age = now - s.savedAt;
    if (!(age >= 0 && age < RESUME_WITHIN_MS)) return null;
    const calls = s.calls.filter((c) => c && typeof c.call_id === "string" && c.local_tag && c.remote_tag && c.remote_target && Array.isArray(c.route_set));
    return calls.length ? { ...s, calls: calls.slice(0, MAX_CALLS) } : null;
  } catch {
    return null;
  }
}
