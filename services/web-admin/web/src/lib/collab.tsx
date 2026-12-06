import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { svc, useServiceAvailable } from "@/lib/svc";
import { getHost } from "@/lib/host-bridge";
import type { Me } from "@/lib/types";

/**
 * Presence and team chat (services/collab, ADR 0015) for the whole console: one live stream per
 * open console, presence for everyone in the tenant, unread counts, notifications and idle reports.
 */

export type Availability = "available" | "busy" | "dnd" | "away" | "offline";
export type PickedStatus = "auto" | Availability;

export interface Presence {
  user_id: string;
  extension: string | null;
  availability: Availability;
  activity: "on_call" | "on_hold" | "ringing" | "wrap_up" | "idle" | "break" | null;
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
  /** A phone (desk phone, softphone, app) is registered on the extension; null when unknown or no extension. */
  phone_online?: boolean | null;
  since: string;
  last_seen_at: string | null;
}

export interface ExtensionState {
  extension: string;
  state: "idle" | "ringing" | "on_call" | "on_hold";
  user_id: string | null;
  since: string | null;
  /** A phone is signed in on the extension; null while the phone system has not said. */
  registered?: boolean | null;
}

/** One line of the Team directory: an extension (with its person, if any) or a person without one. */
export interface DirectoryEntry {
  user_id: string | null;
  extension: string | null;
  name: string;
  label: string | null;
  email: string | null;
  roles: string[];
  title: string | null;
  department: string | null;
  favorite: boolean;
  is_me: boolean;
  presence: Presence | null;
  line: ExtensionState | null;
}

/** Stable key of a directory entry. */
export const entryKey = (e: DirectoryEntry) => (e.user_id ? `u:${e.user_id}` : `x:${e.extension}`);

export { linePresence } from "./line-presence";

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

export interface Profile {
  status: PickedStatus;
  status_until: string | null;
  message: string;
  message_emoji: string;
  message_until: string | null;
  title: string | null;
  department: string | null;
  prefs: Record<string, boolean>;
}

export interface CollabMe { user: Person; profile: Profile; presence: Presence | null }

export interface Member { user_id: string; role: "owner" | "member"; last_read_seq: number; last_read_at: string | null }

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
  members: Member[];
  me: { role: "owner" | "member"; last_read_seq: number; muted: boolean; pinned: boolean; hidden: boolean; unread: number; mention_unread: number };
}

export interface FileRef { id: string; filename: string; content_type: string; size: number; width: number | null; height: number | null }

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
  files: FileRef[];
  reactions: Array<{ emoji: string; user_ids: string[] }>;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  /** Client-side only: a message being sent or that failed. */
  pending?: "sending" | "failed";
}

export interface MessagePage { items: Message[]; has_more: boolean }

// ---- a small store for fast-changing state (presence, typing), read with useSyncExternalStore ----

class LiveStore {
  presence = new Map<string, Presence>();
  /** Line state per extension, idle ones included (they carry the phone registration). */
  extensions = new Map<string, ExtensionState>();
  /** The phone system listed every registered phone: an extension not in `extensions` has none. */
  registrationsKnown = false;
  typing = new Map<string, Map<string, number>>(); // conversation -> user -> until (ms)
  version = 0;
  private listeners = new Set<() => void>();
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  emit() {
    this.version++;
    for (const l of this.listeners) l();
  }
  setPresence(list: Presence[], exts?: ExtensionState[], registrationsKnown?: boolean) {
    this.presence = new Map(list.map((p) => [p.user_id, p]));
    if (exts) this.extensions = new Map(exts.map((e) => [e.extension, e]));
    if (registrationsKnown !== undefined) this.registrationsKnown = registrationsKnown;
    this.emit();
  }
  putPresence(p: Presence) {
    this.presence = new Map(this.presence).set(p.user_id, p);
    this.emit();
  }
  putExtension(e: ExtensionState) {
    const m = new Map(this.extensions);
    m.set(e.extension, e);
    this.extensions = m;
    this.emit();
  }
  setTyping(cid: string, uid: string, on: boolean) {
    const m = new Map(this.typing);
    const inner = new Map(m.get(cid) ?? []);
    if (on) inner.set(uid, Date.now() + 6000);
    else inner.delete(uid);
    m.set(cid, inner);
    this.typing = m;
    this.emit();
  }
  sweepTyping() {
    const now = Date.now();
    let changed = false;
    const m = new Map(this.typing);
    for (const [cid, inner] of m) {
      for (const [u, until] of inner) {
        if (until < now) {
          if (!changed) changed = true;
          const copy = new Map(inner);
          copy.delete(u);
          m.set(cid, copy);
        }
      }
    }
    if (changed) {
      this.typing = m;
      this.emit();
    }
  }
}

interface CollabCtx {
  enabled: boolean;
  tid: string;
  myId: string;
  connected: boolean;
  store: LiveStore;
  /** Conversation the user is looking at (its messages are read, not notified). */
  activeConversation: React.MutableRefObject<string | null>;
  connectionId: React.MutableRefObject<string | null>;
  unread: number;
  mentions: number;
}

const Ctx = createContext<CollabCtx | null>(null);

export const collabKey = (tid: string, ...rest: unknown[]) => ["collab", tid, ...rest];
export const cpath = (tid: string, p: string) => `tenants/${tid}/${p.replace(/^\//, "")}`;
export const collab = <T,>(tid: string, p: string, init: { method?: string; body?: unknown } = {}) => svc<T>("collab", cpath(tid, p), init);

export function useCollab() {
  return useContext(Ctx);
}

/** Presence of one person (null while unknown). */
export function usePresence(userId: string | null | undefined): Presence | null {
  const c = useContext(Ctx);
  const get = useCallback(() => (userId && c ? c.store.presence.get(userId) ?? null : null), [c, userId]);
  return useSyncExternalStore(c?.store.subscribe ?? noopSub, get, get);
}

export function useExtensionState(ext: string | null | undefined): ExtensionState | null {
  const c = useContext(Ctx);
  const get = useCallback(() => (ext && c ? c.store.extensions.get(ext) ?? null : null), [c, ext]);
  return useSyncExternalStore(c?.store.subscribe ?? noopSub, get, get);
}

/** Whether every phone registration is known (see LiveStore.registrationsKnown). */
export function useRegistrationsKnown(): boolean {
  const c = useContext(Ctx);
  const get = useCallback(() => !!c?.store.registrationsKnown, [c]);
  return useSyncExternalStore(c?.store.subscribe ?? noopSub, get, get);
}

export function useTyping(cid: string | null): string[] {
  const c = useContext(Ctx);
  const get = useCallback(() => (cid && c ? c.store.typing.get(cid) ?? EMPTY_TYPING : EMPTY_TYPING), [c, cid]);
  const m = useSyncExternalStore(c?.store.subscribe ?? noopSub, get, get);
  return useMemo(() => [...m.keys()], [m]);
}

const EMPTY_TYPING = new Map<string, number>();
const noopSub = () => () => {};

export function usePeople(tid: string, enabled = true) {
  return useQuery({
    queryKey: collabKey(tid, "people"),
    queryFn: () => collab<{ items: Person[] }>(tid, "people?limit=500").then((r) => r.items),
    enabled,
    staleTime: 60_000,
  });
}

/** The Team directory: every extension and every person (services/collab GET directory). */
export function useDirectory(tid: string, enabled = true) {
  return useQuery({
    queryKey: collabKey(tid, "directory"),
    queryFn: () => collab<{ items: DirectoryEntry[]; truncated: boolean; registrations_known: boolean }>(tid, "directory?limit=1000"),
    enabled,
    staleTime: 60_000,
  });
}

export function useCollabMe(tid: string, enabled = true) {
  return useQuery({ queryKey: collabKey(tid, "me"), queryFn: () => collab<CollabMe>(tid, "me"), enabled, staleTime: 60_000 });
}

export function useConversations(tid: string, enabled = true) {
  return useQuery({
    queryKey: collabKey(tid, "conversations"),
    queryFn: () => collab<{ items: Conversation[] }>(tid, "conversations?limit=200").then((r) => r.items),
    enabled,
    staleTime: 30_000,
  });
}

/** Map of user id -> person, for names and avatars. */
export function usePeopleById(tid: string, enabled = true) {
  const { data } = usePeople(tid, enabled);
  return useMemo(() => new Map((data ?? []).map((p) => [p.user_id, p])), [data]);
}

// ---- notifications ------------------------------------------------------------------

let audioCtx: AudioContext | null = null;
function chime() {
  try {
    audioCtx ??= new AudioContext();
    const t = audioCtx.currentTime;
    for (const [i, f] of [880, 1320].entries()) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.08, t + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.12 + 0.25);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + i * 0.12);
      o.stop(t + i * 0.12 + 0.3);
    }
  } catch {
    // no audio (autoplay policy before the first click): the toast still shows
  }
}

/** Plain text of a message body for previews: <@id> becomes @Name, markdown marks are dropped. */
export function plainText(body: string, names: (id: string) => string) {
  return body.replace(/<@([0-9a-f-]{36})>/g, (_m, id: string) => `@${names(id)}`).replace(/[*_`]{1,3}/g, "");
}

export function conversationTitle(c: Conversation, myId: string, people: Map<string, Person>) {
  if (c.kind === "direct") {
    const other = c.members.find((m) => m.user_id !== myId);
    return (other && people.get(other.user_id)?.display_name) ?? "Former colleague";
  }
  return c.title ?? "Group";
}

/** Readable name for a chat's URL: letters and digits of any script, dashes between words. */
export function urlName(s: string) {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
}

/**
 * Readable URL names for chats: a direct chat is named after the colleague (/acme/team/sara-khan),
 * a group after its title (/acme/team/night-shift). Equal names get -2, -3 ... in the order the chats
 * were made, so an existing chat keeps its name. Chats not in the list still open by id.
 */
export function chatUrlNames(convs: Conversation[], myId: string, people: Map<string, Person>) {
  const slugOf = new Map<string, string>();
  const idOf = new Map<string, string>();
  const sorted = [...convs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  for (const c of sorted) {
    const base = urlName(conversationTitle(c, myId, people)) || "chat";
    let name = base;
    for (let n = 2; idOf.has(name) || isUuidLike(name); n++) name = `${base}-${n}`;
    slugOf.set(c.id, name);
    idOf.set(name, c.id);
  }
  return { slugOf, idOf };
}

const isUuidLike = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export function otherMember(c: Conversation, myId: string) {
  return c.kind === "direct" ? c.members.find((m) => m.user_id !== myId)?.user_id ?? null : null;
}

// ---- cache updates from events ------------------------------------------------------

function upsertMessage(qc: QueryClient, tid: string, m: Message) {
  qc.setQueryData<MessagePage>(collabKey(tid, "messages", m.conversation_id), (old) => {
    if (!old) return old;
    const items = old.items.slice();
    const i = items.findIndex((x) => x.id === m.id || (m.client_id && x.client_id === m.client_id && x.pending));
    if (i >= 0) items[i] = m;
    else {
      items.push(m);
      items.sort((a, b) => (a.pending ? 1 : 0) - (b.pending ? 1 : 0) || a.seq - b.seq);
    }
    return { ...old, items };
  });
}

// ---- provider -----------------------------------------------------------------------

const IDLE_AFTER_MS = 10 * 60 * 1000;

export function CollabProvider({ me, tid, children }: { me: Me; tid: string | undefined; children: ReactNode }) {
  const own = !!tid && me.user.tenant_id === tid;
  const installed = useServiceAvailable("collab");
  const enabled = own && installed;
  const qc = useQueryClient();
  const store = useMemo(() => new LiveStore(), []);
  const [connected, setConnected] = useState(false);
  const activeConversation = useRef<string | null>(null);
  const connectionId = useRef<string | null>(null);
  const myId = me.user.id;
  const t = tid ?? "";

  const people = usePeopleById(t, enabled);
  const peopleRef = useRef(people);
  peopleRef.current = people;
  const { data: cme } = useCollabMe(t, enabled);
  const prefsRef = useRef<Record<string, boolean>>({});
  prefsRef.current = cme?.profile.prefs ?? {};
  const { data: convs } = useConversations(t, enabled);
  const convsRef = useRef(convs);
  convsRef.current = convs;

  // Live stream.
  useEffect(() => {
    if (!enabled) return;
    const client = getHost() ? "desktop" : "web";
    const es = new EventSource(`/api/v1/svc/collab/tenants/${t}/stream?client=${client}`, { withCredentials: true });
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let hellos = 0;
    const refreshConvs = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void qc.invalidateQueries({ queryKey: collabKey(t, "conversations") });
      }, 250);
    };
    let regRetries = 0;
    let regTimer: ReturnType<typeof setTimeout> | null = null;
    const loadPresence = (): Promise<void> =>
      collab<{ items: Presence[]; extensions: ExtensionState[]; registrations_known?: boolean }>(t, "presence")
        .then((r) => {
          store.setPresence(r.items, r.extensions, !!r.registrations_known);
          // The server asks the phone system in the background on first use: look again shortly.
          if (!r.registrations_known && regRetries++ < 3) regTimer = setTimeout(() => void loadPresence(), 6000);
        })
        .catch(() => {});

    es.onmessage = (ev) => {
      let f: { type: string; data: any };
      try {
        f = JSON.parse(ev.data);
      } catch {
        return;
      }
      const d = f.data;
      switch (f.type) {
        case "hello":
          connectionId.current = d.connection_id;
          setConnected(true);
          void loadPresence();
          if (hellos++ > 0) {
            // Reconnected: catch up on everything we may have missed.
            void qc.invalidateQueries({ queryKey: collabKey(t) });
          }
          break;
        case "presence.changed":
          store.putPresence(d as Presence);
          break;
        case "extension.changed":
          store.putExtension(d as ExtensionState);
          break;
        case "person.updated":
        case "favorite.changed":
          void qc.invalidateQueries({ queryKey: collabKey(t, "people") });
          void qc.invalidateQueries({ queryKey: collabKey(t, "directory") });
          break;
        case "me.updated":
          qc.setQueryData(collabKey(t, "me"), d);
          break;
        case "typing":
          store.setTyping(d.conversation_id, d.user_id, true);
          break;
        case "conversation.created":
        case "conversation.updated":
          refreshConvs();
          void qc.invalidateQueries({ queryKey: collabKey(t, "conversation", d.conversation_id) });
          break;
        case "conversation.removed":
          refreshConvs();
          qc.removeQueries({ queryKey: collabKey(t, "messages", d.conversation_id) });
          break;
        case "message.created": {
          const m = d.message as Message;
          upsertMessage(qc, t, m);
          if (m.sender_id) store.setTyping(m.conversation_id, m.sender_id, false);
          refreshConvs();
          if (m.sender_id && m.sender_id !== myId && m.kind !== "system") notify(m);
          break;
        }
        case "message.updated":
        case "message.deleted":
          upsertMessage(qc, t, d.message as Message);
          refreshConvs();
          break;
        case "reaction.changed":
          qc.setQueryData<MessagePage>(collabKey(t, "messages", d.conversation_id), (old) =>
            old ? { ...old, items: old.items.map((x) => (x.id === d.message_id ? { ...x, reactions: d.reactions } : x)) } : old,
          );
          break;
        case "read.updated":
          qc.setQueryData<Conversation[]>(collabKey(t, "conversations"), (old) =>
            old?.map((c) =>
              c.id !== d.conversation_id
                ? c
                : {
                    ...c,
                    members: c.members.map((mm) => (mm.user_id === d.user_id ? { ...mm, last_read_seq: d.last_read_seq, last_read_at: d.last_read_at } : mm)),
                    me: d.user_id === myId ? { ...c.me, last_read_seq: d.last_read_seq, unread: 0, mention_unread: 0 } : c.me,
                  },
            ),
          );
          break;
      }
    };
    es.onerror = () => setConnected(false);

    function notify(m: Message) {
      const conv = convsRef.current?.find((c) => c.id === m.conversation_id);
      const mentioned = m.mentions.includes(myId);
      if (conv?.me.muted && !mentioned) return;
      const looking = activeConversation.current === m.conversation_id && document.visibilityState === "visible" && document.hasFocus();
      if (looking) return;
      const myPresence = store.presence.get(myId);
      const dnd = myPresence?.availability === "dnd";
      const prefs = prefsRef.current;
      const names = (id: string) => peopleRef.current.get(id)?.display_name ?? "Someone";
      const sender = names(m.sender_id!);
      const where = conv && conv.kind !== "direct" ? ` in ${conv.title}` : "";
      const showText = prefs.previews !== false;
      const text = !showText ? "New message" : m.kind === "call" ? `Shared a call: ${String(m.meta.name ?? m.meta.number ?? "")}` : m.files.length && !m.body ? `Sent ${m.files.length === 1 ? m.files[0]!.filename : `${m.files.length} files`}` : plainText(m.body, names);
      if (dnd && !mentioned) return; // DND: badges only, no sound or pop-up (mentions still notify)
      if (prefs.sound !== false) chime();
      const open = () => {
        window.focus();
        window.dispatchEvent(new CustomEvent("zc:open-chat", { detail: { conversation_id: m.conversation_id } }));
      };
      if (document.visibilityState === "hidden" || !document.hasFocus()) {
        if (prefs.desktop !== false && "Notification" in window && Notification.permission === "granted") {
          const n = new Notification(`${sender}${where}`, { body: text.slice(0, 180), tag: m.conversation_id, silent: true });
          n.onclick = () => {
            open();
            n.close();
          };
          return;
        }
      }
      toast(`${sender}${where}`, { description: text.slice(0, 140), action: { label: "Open", onClick: open }, duration: 6000 });
    }

    const sweep = setInterval(() => store.sweepTyping(), 2000);
    return () => {
      es.close();
      clearInterval(sweep);
      if (refreshTimer) clearTimeout(refreshTimer);
      if (regTimer) clearTimeout(regTimer);
      connectionId.current = null;
      setConnected(false);
    };
  }, [enabled, t, qc, store, myId]);

  // Idle reports: no keyboard or pointer input for a while makes this console idle.
  useEffect(() => {
    if (!enabled) return;
    let last = Date.now();
    let idle = false;
    const report = (v: boolean) => {
      idle = v;
      void collab(t, "me/activity", { method: "POST", body: { connection_id: connectionId.current ?? "", idle: v } }).catch(() => {});
    };
    const onInput = () => {
      last = Date.now();
      if (idle) report(false);
    };
    const evs = ["pointerdown", "keydown", "mousemove", "wheel", "touchstart"] as const;
    for (const e of evs) window.addEventListener(e, onInput, { passive: true });
    const tick = setInterval(() => {
      if (!idle && Date.now() - last > IDLE_AFTER_MS) report(true);
    }, 30_000);
    return () => {
      for (const e of evs) window.removeEventListener(e, onInput);
      clearInterval(tick);
    };
  }, [enabled, t]);

  const unread = (convs ?? []).reduce((n, c) => n + (c.me.muted ? 0 : c.me.unread), 0);
  const mentions = (convs ?? []).reduce((n, c) => n + c.me.mention_unread, 0);

  // Unread count in the tab title.
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\) /, "");
    document.title = unread > 0 ? `(${unread}) ${base}` : base;
  }, [unread]);

  const value = useMemo<CollabCtx>(
    () => ({ enabled, tid: t, myId, connected, store, activeConversation, connectionId, unread, mentions }),
    [enabled, t, myId, connected, store, unread, mentions],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Asks for permission to show desktop notifications (from a click, as browsers require). */
export async function enableDesktopNotifications() {
  if (!("Notification" in window)) return "unsupported" as const;
  if (Notification.permission === "granted") return "granted" as const;
  return (await Notification.requestPermission()) as NotificationPermission;
}

/** Uploads one file to a conversation through the console proxy. */
export async function uploadFile(tid: string, cid: string, file: File, signal?: AbortSignal): Promise<FileRef> {
  const res = await fetch(`/api/v1/svc/collab/${cpath(tid, `conversations/${cid}/files`)}?filename=${encodeURIComponent(file.name || "file")}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-Requested-With": "zenconnect", "Content-Type": file.type || "application/octet-stream" },
    body: file,
    signal,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.detail ?? data?.title ?? "Upload failed");
  return data as FileRef;
}

export const fileUrl = (tid: string, cid: string, fid: string, download = false) =>
  `/api/v1/svc/collab/${cpath(tid, `conversations/${cid}/files/${fid}`)}${download ? "?download=1" : ""}`;

export { api };
