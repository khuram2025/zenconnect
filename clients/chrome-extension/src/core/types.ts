// Shapes shared by the service worker, the offscreen phone, the popup and the content script.
import type { ChatSummary, CollabEvent, LinkStatus } from "./collab";
import type { Grade, MicIssue } from "./sip-utils";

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
  /** The microphone this call sends (its label), and whether it is test media rather than a real device. */
  mic?: { label: string; test: boolean } | null;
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
  /** Set when the call failed because the microphone could not be opened. */
  micIssue?: MicIssue;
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
  /** The last call could not open the microphone (no device, blocked, busy); cleared by a call that could, or by Dismiss. */
  micIssue?: MicIssue | null;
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

/** ACD agent states (GET /tenants/{tid}/agent/profile). */
export type AcdState = "available" | "reserved" | "on_call" | "wrap_up" | "away" | "logged_out";
export type SettableState = "available" | "away" | "logged_out";
export const AWAY_REASONS = ["break", "lunch", "meeting", "training", "outbound", "other"] as const;
export type AwayReason = (typeof AWAY_REASONS)[number];

/** The signed-in user's call-center profile. Call-center controls show only when `eligible`. */
export interface AgentProfile {
  eligible: boolean;
  reason?: string;
  agent?: { state: AcdState | null; reason: string | null; pending_state: string | null; since: string | null; enabled: boolean; extension: string | null; answered_today: number };
  queues?: Array<{ id: string; name: string; display_name: string | null; number: string | null }>;
  queues_unavailable?: boolean;
}

export interface DirectoryEntry { extension: string; name: string; label: string | null; is_me: boolean; user_id: string | null }
export interface DirectoryResult { items: DirectoryEntry[]; truncated: boolean }

export interface VoicemailMessage {
  id: string;
  folder: string;
  created_at: string | null;
  read_at: string | null;
  caller_name: string | null;
  caller_number: string | null;
  duration_seconds: number;
  audio: boolean;
}
export interface VoicemailBox { extension: string; new: number; total: number; items: VoicemailMessage[] }

/**
 * How to sign in: e-mail, or extension (plus company, tenant slug or SIP domain, on a server with
 * several companies; a one-company appliance needs none). Always the web password.
 */
export type Credentials = { email: string; password: string } | { tenant?: string; extension: string; password: string };

export interface Settings {
  clickToCall: boolean;
  notifications: boolean;
  /** Desktop notifications for chat messages (DND and muted chats stay quiet). */
  chatNotifications: boolean;
  /** A short chime for new chat messages. */
  chatSound: boolean;
  micId: string | null;
  speakerId: string | null;
  ringerId: string | null;
}

export const DEFAULT_SETTINGS: Settings = { clickToCall: true, notifications: true, chatNotifications: true, chatSound: true, micId: null, speakerId: null, ringerId: null };

export type PhoneCommand =
  | { cmd: "dial"; target: string }
  | { cmd: "answer" }
  | { cmd: "decline" }
  | { cmd: "hangup" }
  | { cmd: "mute" }
  | { cmd: "hold" }
  | { cmd: "dtmf"; tone: string }
  | { cmd: "transfer"; target: string }
  | { cmd: "dismiss-mic" };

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
  | { to: "offscreen"; type: "collab-start"; server: string; token: string; tenantId: string; userId: string; idle: boolean }
  | { to: "offscreen"; type: "collab-stop" }
  | { to: "offscreen"; type: "collab-idle"; idle: boolean }
  | { to: "offscreen"; type: "collab-settings"; sound: boolean }
  // to the service worker
  | { to: "background"; type: "phone-state"; state: PhoneState }
  | { to: "background"; type: "call-ended"; entry: CallLogEntry }
  | { to: "background"; type: "offscreen-ready" }
  | { to: "background"; type: "sign-in"; server: string; credentials: Credentials }
  | { to: "background"; type: "sign-out" }
  | { to: "background"; type: "get-state" }
  | { to: "background"; type: "command"; command: PhoneCommand }
  | { to: "background"; type: "dial"; number: string; source: "popup" | "page" | "menu" }
  | { to: "background"; type: "set-agent-state"; state: SettableState; reason?: AwayReason }
  | { to: "background"; type: "get-agent" }
  | { to: "background"; type: "directory"; q: string }
  | { to: "background"; type: "voicemail" }
  | { to: "background"; type: "voicemail-action"; id: string; action: "read" | "unread" | "delete" }
  | { to: "background"; type: "voicemail-audio"; id: string }
  | { to: "background"; type: "settings"; settings: Partial<Settings> }
  | { to: "background"; type: "missed-seen" }
  | { to: "background"; type: "clear-log" }
  | { to: "background"; type: "reconnect" }
  // presence and team chat (services/collab): `path` is relative to tenants/{tid}/
  | { to: "background"; type: "collab"; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body?: unknown }
  | { to: "background"; type: "collab-upload"; conversationId: string; filename: string; mime: string; base64: string }
  | { to: "background"; type: "collab-file"; conversationId: string; fileId: string }
  | { to: "background"; type: "collab-link"; status: LinkStatus }
  | { to: "background"; type: "chat-summary"; summary: ChatSummary }
  | { to: "background"; type: "chat-notify"; conversationId: string; seq: number; title: string; message: string; mention: boolean }
  | { to: "background"; type: "collab-unauthorized" }
  // to every open page (popup)
  | { to: "ui"; type: "phone-state"; state: PhoneState }
  | { to: "ui"; type: "collab-event"; event: CollabEvent }
  | { to: "ui"; type: "collab-link"; status: LinkStatus };

export type Reply<T = unknown> = { ok: true; data?: T } | { ok: false; error: string; code?: string };

export interface BackgroundState {
  auth: Omit<Auth, "token"> | null;
  phone: PhoneState;
  settings: Settings;
}

