// Shapes shared by the service worker, the offscreen phone, the popup and the content script.
import type { Grade } from "./sip-utils";

export type PhoneStatus = "off" | "connecting" | "ready" | "failed";

export interface PhoneCall {
  id: string;
  direction: "incoming" | "outgoing";
  peer: string;
  peerName: string | null;
  state: "ringing" | "dialing" | "talking";
  startedAt: number;
  answeredAt: number | null;
  muted: boolean;
  held: boolean;
}

export interface CallQuality {
  codec: string | null;
  jitterMs: number | null;
  lossPct: number | null;
  rttMs: number | null;
  mos: number | null;
  grade: Grade | null;
}

export type CallResult = "answered" | "missed" | "declined" | "no_answer" | "busy" | "failed";

export interface CallLogEntry {
  id: string;
  direction: "incoming" | "outgoing";
  peer: string;
  peerName: string | null;
  at: number;
  seconds: number;
  result: CallResult;
  reason?: string;
}

/** What GET /api/v1/tenants/{tid}/agent/sip returns (services/web-admin). */
export interface SipLogin {
  extension: string;
  sip_domain: string;
  ha1: string;
  display_name: string;
  wss_url: string | null;
}

export interface PhoneState {
  status: PhoneStatus;
  error: string | null;
  extension: string | null;
  call: PhoneCall | null;
  quality: CallQuality | null;
  /** Microphone permission as the offscreen page sees it. */
  mic: "granted" | "denied" | "prompt" | "unknown";
}

export const IDLE_PHONE: PhoneState = { status: "off", error: null, extension: null, call: null, quality: null, mic: "unknown" };

export type Role = "platform_admin" | "tenant_admin" | "supervisor" | "agent" | "developer";

export interface User {
  id: string;
  tenant_id: string | null;
  email: string;
  display_name: string;
  roles: Role[];
  sip_subscriber_id: string | null;
  extension: string | null;
}

export interface Tenant { id: string; slug: string; name: string; sip_domain: string | null }

/** Kept in chrome.storage.local under "auth". */
export interface Auth {
  server: string;
  token: string;
  user: User;
  tenants: Tenant[];
  signedInAt: number;
}

/** Agent states the ACD knows (services/web-admin live projection). */
export type AgentState = "available" | "away" | "wrap_up" | "offline" | "busy" | "ringing";

export interface Settings {
  clickToCall: boolean;
  notifications: boolean;
  micId: string | null;
  speakerId: string | null;
  ringerId: string | null;
}

export const DEFAULT_SETTINGS: Settings = { clickToCall: true, notifications: true, micId: null, speakerId: null, ringerId: null };

export type PhoneCommand =
  | { cmd: "dial"; target: string }
  | { cmd: "answer" }
  | { cmd: "decline" }
  | { cmd: "hangup" }
  | { cmd: "mute" }
  | { cmd: "hold" }
  | { cmd: "dtmf"; tone: string }
  | { cmd: "transfer"; target: string };

/**
 * Runtime messages. `to` says which context handles it, because chrome.runtime.sendMessage
 * reaches every extension page at once (service worker, offscreen document, popup).
 */
export type Msg =
  // to the offscreen phone
  | { to: "offscreen"; type: "start"; login: SipLogin; socket: string; settings: Settings }
  | { to: "offscreen"; type: "stop" }
  | { to: "offscreen"; type: "settings"; settings: Settings }
  | { to: "offscreen"; type: "get-state" }
  | { to: "offscreen"; type: "diag" }
  | { to: "offscreen"; type: "command"; command: PhoneCommand }
  // to the service worker
  | { to: "background"; type: "phone-state"; state: PhoneState }
  | { to: "background"; type: "call-ended"; entry: CallLogEntry }
  | { to: "background"; type: "offscreen-ready" }
  | { to: "background"; type: "sign-in"; server: string; email: string; password: string }
  | { to: "background"; type: "sign-out" }
  | { to: "background"; type: "get-state" }
  | { to: "background"; type: "command"; command: PhoneCommand }
  | { to: "background"; type: "dial"; number: string; source: "popup" | "page" | "menu" }
  | { to: "background"; type: "set-agent-state"; state: AgentState }
  | { to: "background"; type: "get-agent" }
  | { to: "background"; type: "settings"; settings: Partial<Settings> }
  | { to: "background"; type: "missed-seen" }
  | { to: "background"; type: "clear-log" }
  | { to: "background"; type: "reconnect" }
  // to every open page (popup)
  | { to: "ui"; type: "phone-state"; state: PhoneState };

export type Reply<T = unknown> = { ok: true; data?: T } | { ok: false; error: string; code?: string };

export interface BackgroundState {
  auth: Omit<Auth, "token"> | null;
  phone: PhoneState;
  settings: Settings;
}

export interface AgentInfo {
  state: AgentState;
  since: number;
  handled: number;
  talk_seconds: number;
  reason?: string | null;
}
