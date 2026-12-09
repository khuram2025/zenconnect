// Presence and team chat (services/collab, ADR 0015): the shapes from services/collab/openapi.yaml
// and the pure helpers the popup, the service worker and the offscreen document share.

export type Availability = "available" | "busy" | "dnd" | "away" | "offline";
export type PickedStatus = "auto" | Availability;
export type Activity = "on_call" | "on_hold" | "ringing" | "wrap_up" | "idle" | "break";

export interface Presence {
  user_id: string;
  extension: string | null;
  availability: Availability;
  activity: Activity | null;
  label: string;
  status: PickedStatus;
  status_until: string | null;
  message: string | null;
  message_emoji: string | null;
  message_until: string | null;
  agent_state: string | null;
  agent_reason: string | null;
  clients: string[];
  on_call_since: string | null;
  /** A phone is registered on the person's extension (no app open + phone online = "Available on phone"). */
  phone_online?: boolean | null;
  since: string;
  last_seen_at: string | null;
}

export interface ExtensionState {
  extension: string;
  state: "idle" | "ringing" | "on_call" | "on_hold";
  user_id: string | null;
  since: string | null;
  /** A phone is signed in on the extension; null/absent while the phone system has not said. */
  registered?: boolean | null;
}

/** Text for an extension's line (phone-only extensions): call state, else whether its phone is signed in. */
export function lineText(blf: ExtensionState | null | undefined, regKnown: boolean): string {
  if (blf?.state === "ringing") return "Ringing";
  if (blf?.state === "on_hold") return "On hold";
  if (blf?.state === "on_call") return "On a call";
  const reg = blf?.registered ?? (regKnown ? false : null);
  return reg === true ? "Phone online" : reg === false ? "Phone offline" : "Free";
}

export interface Person {
  user_id: string;
  display_name: string;
  email: string;
  extension: string | null;
  roles: string[];
  title: string | null;
  department: string | null;
  favorite: boolean;
  presence: Presence | null;
}

export interface Me {
  user: Person;
  profile: {
    status: PickedStatus;
    status_until: string | null;
    message: string;
    message_emoji: string;
    message_until: string | null;
    title: string | null;
    department: string | null;
    prefs: Record<string, boolean>;
  };
  presence: Presence;
}

export interface ConvMember { user_id: string; role: "owner" | "member"; last_read_seq: number; last_read_at: string | null }

export interface Conversation {
  id: string;
  kind: "direct" | "group" | "announcement";
  title: string | null;
  topic: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_seq: number;
  last_message_at: string | null;
  last_message: { id: string; seq: number; sender_id: string | null; kind: string; preview: string; has_files: boolean; deleted: boolean; created_at: string } | null;
  members: ConvMember[];
  me: { role: string; last_read_seq: number; muted: boolean; pinned: boolean; hidden: boolean; unread: number; mention_unread: number };
}

export interface ChatFile { id: string; filename: string; content_type: string; size: number; width: number | null; height: number | null }

export interface Message {
  id: string;
  conversation_id: string;
  seq: number;
  sender_id: string | null;
  kind: "text" | "system" | "call";
  body: string;
  reply_to: { id: string; sender_id: string | null; preview: string; deleted: boolean } | null;
  mentions: string[];
  meta: Record<string, unknown>;
  client_id: string | null;
  files: ChatFile[];
  reactions: Array<{ emoji: string; user_ids: string[] }>;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

/** One frame of GET .../stream: `data: {"type": ..., "data": ...}`. */
export type CollabEvent =
  | { type: "hello"; data: { connection_id: string; user_id: string; client: string; server_time: string } }
  | { type: "presence.changed"; data: Presence }
  | { type: "extension.changed"; data: ExtensionState }
  | { type: "person.updated"; data: { user_id: string } }
  | { type: "me.updated"; data: Me }
  | { type: "favorite.changed"; data: { user_id: string; favorite: boolean } }
  | { type: "conversation.created" | "conversation.updated" | "conversation.removed"; data: { conversation_id: string } }
  | { type: "message.created" | "message.updated" | "message.deleted"; data: { conversation_id: string; message: Message } }
  | { type: "reaction.changed"; data: { conversation_id: string; message_id: string; reactions: Message["reactions"]; user_id: string; emoji: string; added: boolean } }
  | { type: "read.updated"; data: { conversation_id: string; user_id: string; last_read_seq: number; last_read_at: string | null } }
  | { type: "typing"; data: { conversation_id: string; user_id: string } };

/** How the offscreen document's live stream is doing. */
export interface LinkStatus {
  state: "off" | "connecting" | "live" | "retrying" | "unavailable";
  connectionId: string | null;
  error: string | null;
}
export const LINK_OFF: LinkStatus = { state: "off", connectionId: null, error: null };

export interface ChatSummary { unread: number; mentions: number; conversations: number }

// ---------------------------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------------------------

/**
 * Splits buffered stream text into complete events. Returns the parsed `data` payloads (joined
 * when an event has several data lines) and the unfinished rest to keep for the next chunk.
 * Comment lines (`: keep-alive`) and other fields are ignored.
 */
export function parseSse(buffer: string): { events: string[]; rest: string } {
  const text = buffer.replace(/\r\n?/g, "\n");
  const parts = text.split("\n\n");
  const rest = parts.pop() ?? "";
  const events: string[] = [];
  for (const part of parts) {
    const data: string[] = [];
    for (const line of part.split("\n")) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) events.push(data.join("\n"));
  }
  return { events, rest };
}

/** Parses one event's data into a CollabEvent, or null when it is not one. */
export function toEvent(data: string): CollabEvent | null {
  try {
    const v = JSON.parse(data) as { type?: unknown; data?: unknown };
    if (typeof v?.type !== "string" || typeof v.data !== "object" || v.data === null) return null;
    return v as CollabEvent;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------------------------

export const AVAILABILITY_LABEL: Record<Availability, string> = {
  available: "Available",
  busy: "Busy",
  dnd: "Do not disturb",
  away: "Away",
  offline: "Offline",
};

/** What the status menu offers. `auto` follows the apps, the phone and the queue. */
export const STATUS_CHOICES: Array<{ id: PickedStatus; label: string; hint: string }> = [
  { id: "auto", label: "Automatic", hint: "Follows your apps, calls and queue" },
  { id: "available", label: "Available", hint: "" },
  { id: "busy", label: "Busy", hint: "" },
  { id: "dnd", label: "Do not disturb", hint: "Mutes chat notifications" },
  { id: "away", label: "Be right back", hint: "" },
  { id: "offline", label: "Appear offline", hint: "" },
];

export type Clear = "never" | "30m" | "1h" | "2h" | "4h" | "today" | "week";
export const CLEAR_CHOICES: Array<{ id: Clear; label: string }> = [
  { id: "never", label: "Don't clear" },
  { id: "30m", label: "30 minutes" },
  { id: "1h", label: "1 hour" },
  { id: "2h", label: "2 hours" },
  { id: "4h", label: "4 hours" },
  { id: "today", label: "Today" },
  { id: "week", label: "This week" },
];

/** The `until` for a "clear after" choice (local time), or undefined for never. */
export function clearUntil(c: Clear, now = new Date()): string | undefined {
  const mins: Partial<Record<Clear, number>> = { "30m": 30, "1h": 60, "2h": 120, "4h": 240 };
  if (c === "never") return undefined;
  if (mins[c]) return new Date(now.getTime() + mins[c]! * 60_000).toISOString();
  const end = new Date(now);
  end.setHours(23, 59, 0, 0);
  if (c === "week") end.setDate(end.getDate() + ((7 - end.getDay()) % 7)); // through Sunday
  return end.toISOString();
}

export const MESSAGE_PRESETS: Array<{ emoji: string; text: string; clear: Clear }> = [
  { emoji: "📅", text: "In a meeting", clear: "1h" },
  { emoji: "🍽️", text: "At lunch", clear: "1h" },
  { emoji: "🚌", text: "Commuting", clear: "30m" },
  { emoji: "🏠", text: "Working remotely", clear: "today" },
  { emoji: "🤒", text: "Out sick", clear: "today" },
  { emoji: "🌴", text: "On vacation", clear: "never" },
];

/** CSS class for a presence dot: the availability, plus `call` while on a call or ringing. */
export function dotClass(p: Presence | null | undefined): string {
  if (!p) return "pr-offline";
  const onCall = p.activity === "on_call" || p.activity === "on_hold" || p.activity === "ringing";
  return `pr-${p.availability}${onCall ? " pr-call" : ""}`;
}

/** Short "for 5 min" text for how long someone has been on a call. */
export function since(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60 ? `${m % 60} min` : ""}`.trim();
}

/** The line under a person's name: the server's label, the call time, then their message. */
export function presenceLine(p: Presence | null | undefined, now = Date.now()): string {
  if (!p) return "";
  let s = p.label || AVAILABILITY_LABEL[p.availability];
  if ((p.activity === "on_call" || p.activity === "on_hold") && p.on_call_since) s += ` · ${since(p.on_call_since, now)}`;
  return s;
}

export function statusMessage(p: Presence | null | undefined): string {
  if (!p?.message) return "";
  return `${p.message_emoji ? `${p.message_emoji} ` : ""}${p.message}`;
}

// ---------------------------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------------------------

export function otherMember(c: Conversation, meId: string): string | null {
  return c.members.find((m) => m.user_id !== meId)?.user_id ?? null;
}

/** A conversation's name: the other person for a direct chat, else its title (or member names). */
export function convTitle(c: Conversation, meId: string, nameOf: (id: string) => string): string {
  if (c.kind === "direct") {
    const o = otherMember(c, meId);
    return o ? nameOf(o) : "Just you";
  }
  if (c.title) return c.title;
  const names = c.members.filter((m) => m.user_id !== meId).map((m) => firstName(nameOf(m.user_id)));
  return names.length ? names.join(", ") : "Group";
}

export const firstName = (n: string) => n.trim().split(/\s+/)[0] ?? n;

/** Unread totals for the toolbar badge. Muted conversations count only their mentions. */
export function summarize(convs: Conversation[]): ChatSummary {
  let unread = 0;
  let mentions = 0;
  let conversations = 0;
  for (const c of convs) {
    const n = c.me.muted ? c.me.mention_unread : c.me.unread;
    if (n > 0) conversations++;
    unread += n;
    mentions += c.me.mention_unread;
  }
  return { unread, mentions, conversations };
}

/** Pinned first, then newest activity. */
export function sortConversations(list: Conversation[]): Conversation[] {
  const at = (c: Conversation) => Date.parse(c.last_message_at ?? c.updated_at ?? c.created_at) || 0;
  return [...list].sort((a, b) => Number(b.me.pinned) - Number(a.me.pinned) || at(b) - at(a));
}

// ---------------------------------------------------------------------------------------------
// Message text: mentions and light formatting
// ---------------------------------------------------------------------------------------------

export type Segment =
  | { t: "text"; v: string }
  | { t: "mention"; id: string; name: string; me: boolean }
  | { t: "bold" | "italic" | "code"; v: string }
  | { t: "link"; v: string; href: string };

const MENTION = /<@([0-9a-fA-F-]{8,36})>/g;
const INLINE = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])|\*\*([^*\n]+)\*\*|`([^`\n]+)`|(?<![\w])_([^_\n]+)_(?![\w])/g;

function inline(text: string, out: Segment[]) {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index! > last) out.push({ t: "text", v: text.slice(last, m.index) });
    if (m[1]) out.push({ t: "link", v: m[1], href: m[1] });
    else if (m[2]) out.push({ t: "bold", v: m[2] });
    else if (m[3]) out.push({ t: "code", v: m[3] });
    else if (m[4]) out.push({ t: "italic", v: m[4] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ t: "text", v: text.slice(last) });
}

/** Splits a message body into segments to render (never HTML). */
export function segments(body: string, nameOf: (id: string) => string, meId: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of body.matchAll(MENTION)) {
    if (m.index! > last) inline(body.slice(last, m.index), out);
    const id = m[1]!.toLowerCase();
    out.push({ t: "mention", id, name: nameOf(id), me: id === meId.toLowerCase() });
    last = m.index! + m[0].length;
  }
  if (last < body.length) inline(body.slice(last), out);
  return out;
}

/** Plain text for previews and notifications: mentions as @Name, formatting marks removed. */
export function plainText(body: string, nameOf: (id: string) => string): string {
  return body
    .replace(MENTION, (_, id: string) => `@${nameOf(id.toLowerCase())}`)
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Turns the composer's "@Name" for people picked from the mention list into `<@id>`. */
export function encodeMentions(text: string, picked: Array<{ id: string; name: string }>): string {
  let out = text;
  // Longest names first so "@Ann Lee" wins over "@Ann".
  for (const p of [...picked].sort((a, b) => b.name.length - a.name.length)) {
    const re = new RegExp(`@${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "g");
    out = out.replace(re, `<@${p.id}>`);
  }
  return out;
}

/** The reverse, for editing a sent message in the composer. */
export function decodeMentions(body: string, nameOf: (id: string) => string): { text: string; picked: Array<{ id: string; name: string }> } {
  const picked: Array<{ id: string; name: string }> = [];
  const text = body.replace(MENTION, (_, raw: string) => {
    const id = raw.toLowerCase();
    const name = nameOf(id);
    if (!picked.some((p) => p.id === id)) picked.push({ id, name });
    return `@${name}`;
  });
  return { text, picked };
}

/** The "@query" being typed just before the caret, if any. */
export function mentionQuery(text: string, caret: number): { start: number; q: string } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)@([\p{L}\p{N}._-]{0,30}(?: [\p{L}\p{N}._-]{0,30})?)$/u.exec(before);
  if (!m) return null;
  return { start: caret - m[1]!.length - 1, q: m[1]! };
}

// ---------------------------------------------------------------------------------------------
// Rendering a conversation: day dividers and runs of messages from one sender
// ---------------------------------------------------------------------------------------------

export type Row =
  | { kind: "day"; key: string; label: string }
  | { kind: "unread"; key: string }
  | { kind: "msg"; key: string; m: Message; first: boolean; last: boolean };

export function dayLabel(d: Date, now = new Date()): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

/** Day dividers, a "New" line before the first unread message, and sender runs (within 5 minutes). */
export function rows(messages: Message[], opts: { unreadAfter?: number | null; meId: string; now?: Date }): Row[] {
  const out: Row[] = [];
  let lastDay = "";
  let unreadShown = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const at = new Date(m.created_at);
    const day = at.toDateString();
    if (day !== lastDay) {
      out.push({ kind: "day", key: `day-${day}`, label: dayLabel(at, opts.now) });
      lastDay = day;
    }
    if (!unreadShown && opts.unreadAfter != null && m.seq > opts.unreadAfter && m.sender_id !== opts.meId && m.kind !== "system") {
      out.push({ kind: "unread", key: "unread" });
      unreadShown = true;
    }
    const prev = messages[i - 1];
    const next = messages[i + 1];
    const joins = (a: Message | undefined, b: Message | undefined) =>
      !!a && !!b && a.kind !== "system" && b.kind !== "system" && a.sender_id === b.sender_id &&
      new Date(a.created_at).toDateString() === new Date(b.created_at).toDateString() &&
      Math.abs(Date.parse(b.created_at) - Date.parse(a.created_at)) < 5 * 60_000;
    const first = !joins(prev, m) || (out[out.length - 1]?.kind === "unread");
    out.push({ kind: "msg", key: m.id, m, first, last: !joins(m, next) });
  }
  return out;
}

/** Adds or replaces a message (by id, or by client_id for one still being sent); keeps seq order. */
export function upsertMessage(list: Message[], m: Message): Message[] {
  const i = list.findIndex((x) => x.id === m.id || (!!m.client_id && x.client_id === m.client_id));
  const next = i >= 0 ? list.map((x, j) => (j === i ? m : x)) : [...list, m];
  return next.sort((a, b) => (a.seq || Number.MAX_SAFE_INTEGER) - (b.seq || Number.MAX_SAFE_INTEGER));
}

/** Text for system messages (group changes). */
export function systemText(m: Message, nameOf: (id: string) => string, meId: string, convKind?: Conversation["kind"]): string {
  const who = m.sender_id ? (m.sender_id === meId ? "You" : nameOf(m.sender_id)) : "Someone";
  const meta = m.meta ?? {};
  const names = (ids: unknown) => (Array.isArray(ids) ? ids.map((id) => (id === meId ? "you" : nameOf(String(id)))).join(", ") : "");
  switch (meta.action) {
    case "created": return `${who} created ${convKind === "announcement" ? "this channel" : "the group"}${meta.title ? ` "${String(meta.title)}"` : ""}`;
    case "members_added": return `${who} added ${names(meta.user_ids)}`;
    case "renamed": return `${who} renamed this to "${String(meta.title ?? "")}"`;
    case "topic_changed": return meta.topic ? `${who} set the topic: ${String(meta.topic)}` : `${who} cleared the topic`;
    case "member_removed": return `${who} removed ${names(meta.user_ids ?? (meta.user_id ? [meta.user_id] : []))}`;
    case "member_left": return `${who === "You" ? "You" : who} left`;
    default: return `${who} changed the conversation`;
  }
}

/** Whether a new message should raise a desktop notification. */
export function shouldNotify(o: {
  message: Message;
  meId: string;
  conv: Conversation | undefined;
  myAvailability: Availability | undefined;
  viewing: string | null;
  prefs: Record<string, boolean> | undefined;
}): boolean {
  const { message: m } = o;
  if (!m.sender_id || m.sender_id === o.meId || m.kind === "system" || m.deleted_at) return false;
  if (o.prefs?.desktop === false) return false;
  if (o.myAvailability === "dnd") return false;
  if (o.viewing === m.conversation_id) return false;
  const mentioned = m.mentions?.includes(o.meId);
  if (o.conv?.me.muted && !mentioned) return false;
  return true;
}

export function fileSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const isImage = (f: Pick<ChatFile, "content_type">) => /^image\/(png|jpeg|gif|webp)$/.test(f.content_type);

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "🙏", "✅"];
export const EMOJI = ["😀", "😄", "😊", "🙂", "😉", "😂", "🤣", "😍", "🤔", "😅", "😎", "🙌", "👏", "👍", "👎", "🙏", "💪", "👀", "🎉", "🔥", "✅", "❌", "⚠️", "❤️", "💯", "☕", "📞", "📅", "⏰", "🚀"];

/** A random id for idempotent sends. */
export function clientId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return `zc-${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** Paths the popup may ask the service worker to call on collab (relative to tenants/{tid}/). */
export function collabPathOk(path: string): boolean {
  if (path.includes("..") || path.includes("#") || path.includes("\\")) return false;
  return /^(me|me\/status|me\/status_message|me\/activity|presence|people|people\/[0-9a-f-]{36}|favorites\/[0-9a-f-]{36}|search|conversations(\/[0-9a-f-]{36}(\/(me|members|members\/[0-9a-f-]{36}|read|typing|messages|messages\/[0-9a-f-]{36}|messages\/[0-9a-f-]{36}\/reactions\/[^/?]+))?)?)(\?[^?]*)?$/.test(path);
}
