// The popup's view of presence and team chat: loads people, the user's own presence and the
// conversation list from services/collab (through the service worker, which holds the token), and
// keeps them current from the live stream that the offscreen document relays to open popups.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ChatSummary, CollabEvent, Conversation, ExtensionState, LinkStatus, Me, Person, PickedStatus, Presence } from "../core/collab";
import { LINK_OFF, sortConversations, summarize } from "../core/collab";
import type { Msg } from "../core/types";
import { errCode, errText, send } from "./shared";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
/** One collab call through the service worker; `path` is relative to tenants/{tid}/. */
export const cx = <T,>(method: Method, path: string, body?: unknown) => send<T>({ to: "background", type: "collab", method, path, body });

export interface Collab {
  /** off: no company; unavailable: collab is not installed on this server. */
  status: "off" | "loading" | "ready" | "unavailable" | "error";
  error: string | null;
  link: LinkStatus;
  meId: string;
  me: Me | null;
  people: Map<string, Person>;
  ext: Map<string, ExtensionState>;
  /** Every registered phone is known: an extension missing from `ext` has no phone signed in. */
  regKnown: boolean;
  convs: Conversation[] | null;
  summary: ChatSummary;
  /** Who is typing, per conversation. */
  typing: Record<string, string[]>;
  nameOf: (id: string) => string;
  presenceOf: (id: string | null | undefined) => Presence | null;
  reload: () => void;
  refreshConv: (id: string) => void;
  upsertConv: (c: Conversation) => void;
  subscribe: (fn: (e: CollabEvent) => void) => () => void;
  setStatus: (s: PickedStatus, until?: string) => Promise<void>;
  setMessage: (message: string, emoji: string, until?: string) => Promise<void>;
  clearMessage: () => Promise<void>;
  setFavorite: (userId: string, favorite: boolean) => Promise<void>;
  openDirect: (userId: string) => Promise<Conversation>;
}

const Ctx = createContext<Collab | null>(null);
export const CollabProvider = Ctx.Provider;
export function useCollabCtx(): Collab {
  const c = useContext(Ctx);
  if (!c) throw new Error("no collab context");
  return c;
}

/** Errors that mean "this server has no collab", not "collab is down". */
const isMissing = (e: unknown) => ["not_found", "service_not_installed"].includes(errCode(e) ?? "");

export function useCollab(tenantId: string | null, meId: string): Collab {
  const [status, setStatus] = useState<Collab["status"]>(tenantId ? "loading" : "off");
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<LinkStatus>(LINK_OFF);
  const [me, setMe] = useState<Me | null>(null);
  const [people, setPeople] = useState<Map<string, Person>>(new Map());
  const [ext, setExt] = useState<Map<string, ExtensionState>>(new Map());
  const [regKnown, setRegKnown] = useState(false);
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [typing, setTyping] = useState<Record<string, Record<string, number>>>({});
  const subs = useRef(new Set<(e: CollabEvent) => void>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const peopleRef = useRef(people);
  peopleRef.current = people;
  const meRef = useRef(me);
  meRef.current = me;

  const reload = useCallback(() => {
    if (!tenantId) return;
    Promise.all([
      cx<Me>("GET", "me"),
      cx<{ items: Person[] }>("GET", "people?limit=500"),
      cx<{ items: Presence[]; extensions: ExtensionState[]; registrations_known?: boolean }>("GET", "presence"),
      cx<{ items: Conversation[] }>("GET", "conversations?limit=200"),
    ]).then(
      ([m, p, pr, c]) => {
        setMe(m);
        setPeople(new Map(p.items.map((x) => [x.user_id, x])));
        setExt(new Map((pr.extensions ?? []).map((x) => [x.extension, x])));
        setRegKnown(!!pr.registrations_known);
        setConvs(sortConversations(c.items));
        setStatus("ready");
        setError(null);
      },
      (e) => {
        if (isMissing(e)) setStatus("unavailable");
        else {
          setStatus((s) => (s === "ready" ? s : "error"));
          setError(errText(e));
        }
      },
    );
  }, [tenantId]);

  const upsertConv = useCallback((c: Conversation) => {
    setConvs((list) => sortConversations([...(list ?? []).filter((x) => x.id !== c.id), ...(c.me.hidden ? [] : [c])]));
  }, []);

  /** Re-reads one conversation (debounced): its preview, unread counts and members. */
  const refreshConv = useCallback((id: string) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id);
      cx<Conversation>("GET", `conversations/${id}`).then(upsertConv, (e) => {
        if (errCode(e) === "not_found") setConvs((list) => list?.filter((x) => x.id !== id) ?? null);
      });
    }, 250));
  }, [upsertConv]);

  const onEvent = useCallback((e: CollabEvent) => {
    switch (e.type) {
      case "hello":
        reload();
        break;
      case "presence.changed": {
        const p = e.data;
        setPeople((m) => {
          const x = m.get(p.user_id);
          if (!x) return m;
          const n = new Map(m);
          n.set(p.user_id, { ...x, presence: p });
          return n;
        });
        if (p.user_id === meId) setMe((m) => (m ? { ...m, presence: p } : m));
        break;
      }
      case "extension.changed":
        setExt((m) => new Map(m).set(e.data.extension, e.data));
        break;
      case "person.updated":
        cx<Person>("GET", `people/${e.data.user_id}`).then(
          (p) => setPeople((m) => new Map(m).set(p.user_id, p)),
          () => setPeople((m) => {
            const n = new Map(m);
            n.delete(e.data.user_id);
            return n;
          }),
        );
        break;
      case "me.updated":
        setMe(e.data);
        break;
      case "favorite.changed":
        setPeople((m) => {
          const x = m.get(e.data.user_id);
          return x ? new Map(m).set(x.user_id, { ...x, favorite: e.data.favorite }) : m;
        });
        break;
      case "conversation.created":
      case "conversation.updated":
        refreshConv(e.data.conversation_id);
        break;
      case "conversation.removed":
        setConvs((list) => list?.filter((x) => x.id !== e.data.conversation_id) ?? null);
        break;
      case "message.created": {
        const m = e.data.message;
        if (m.sender_id) {
          setTyping((t) => {
            const c = t[m.conversation_id];
            if (!c?.[m.sender_id!]) return t;
            const { [m.sender_id!]: _gone, ...rest } = c;
            return { ...t, [m.conversation_id]: rest };
          });
        }
        refreshConv(e.data.conversation_id);
        break;
      }
      case "message.updated":
      case "message.deleted":
        refreshConv(e.data.conversation_id);
        break;
      case "read.updated":
        if (e.data.user_id === meId) refreshConv(e.data.conversation_id);
        else {
          setConvs((list) => list?.map((c) => (c.id !== e.data.conversation_id ? c : {
            ...c,
            members: c.members.map((x) => (x.user_id === e.data.user_id ? { ...x, last_read_seq: Math.max(x.last_read_seq, e.data.last_read_seq), last_read_at: e.data.last_read_at } : x)),
          })) ?? null);
        }
        break;
      case "typing":
        setTyping((t) => ({ ...t, [e.data.conversation_id]: { ...t[e.data.conversation_id], [e.data.user_id]: Date.now() + 6000 } }));
        break;
    }
    for (const fn of subs.current) fn(e);
  }, [meId, reload, refreshConv]);

  useEffect(() => {
    if (!tenantId) return;
    reload();
    chrome.storage.session.get("collabLink").then((v) => setLink((v.collabLink as LinkStatus | undefined) ?? LINK_OFF));
    const onMsg = (m: Msg) => {
      if (m?.to !== "ui") return;
      if (m.type === "collab-event") onEvent(m.event);
      if (m.type === "collab-link") setLink(m.status);
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, [tenantId, reload, onEvent]);

  // Typing indicators fade after about 6 seconds without a new typing event.
  const typingNow = useMemo(() => {
    const out: Record<string, string[]> = {};
    const now = Date.now();
    for (const [c, who] of Object.entries(typing)) {
      const ids = Object.entries(who).filter(([, until]) => until > now).map(([id]) => id);
      if (ids.length) out[c] = ids;
    }
    return out;
  }, [typing]);
  useEffect(() => {
    if (!Object.keys(typingNow).length) return;
    const t = setTimeout(() => setTyping((x) => ({ ...x })), 1000);
    return () => clearTimeout(t);
  }, [typingNow]);

  const nameOf = useCallback((id: string) => {
    if (id === meId) return meRef.current?.user.display_name ?? "You";
    return peopleRef.current.get(id)?.display_name ?? "Former colleague";
  }, [meId]);
  const presenceOf = useCallback((id: string | null | undefined) => {
    if (!id) return null;
    if (id === meId) return meRef.current?.presence ?? null;
    return peopleRef.current.get(id)?.presence ?? null;
  }, [meId]);

  const subscribe = useCallback((fn: (e: CollabEvent) => void) => {
    subs.current.add(fn);
    return () => {
      subs.current.delete(fn);
    };
  }, []);

  const setStatusFn = useCallback(async (s: PickedStatus, until?: string) => {
    setMe(await cx<Me>("PUT", "me/status", until ? { status: s, until } : { status: s }));
  }, []);
  const setMessage = useCallback(async (message: string, emoji: string, until?: string) => {
    setMe(await cx<Me>("PUT", "me/status_message", { message, emoji, ...(until ? { until } : {}) }));
  }, []);
  const clearMessage = useCallback(async () => {
    setMe(await cx<Me>("DELETE", "me/status_message"));
  }, []);
  const setFavorite = useCallback(async (userId: string, favorite: boolean) => {
    setPeople((m) => {
      const x = m.get(userId);
      return x ? new Map(m).set(userId, { ...x, favorite }) : m;
    });
    try {
      await cx<void>(favorite ? "PUT" : "DELETE", `favorites/${userId}`);
    } catch (e) {
      setPeople((m) => {
        const x = m.get(userId);
        return x ? new Map(m).set(userId, { ...x, favorite: !favorite }) : m;
      });
      throw e;
    }
  }, []);
  const openDirect = useCallback(async (userId: string) => {
    const c = await cx<Conversation>("POST", "conversations", { kind: "direct", user_ids: [userId] });
    if (c.me.hidden) await cx<Conversation>("PATCH", `conversations/${c.id}/me`, { hidden: false }).catch(() => {});
    upsertConv({ ...c, me: { ...c.me, hidden: false } });
    return c;
  }, [upsertConv]);

  const summary = useMemo(() => summarize(convs ?? []), [convs]);

  return {
    status, error, link, meId, me, people, ext, regKnown, convs, summary, typing: typingNow,
    nameOf, presenceOf, reload, refreshConv, upsertConv, subscribe,
    setStatus: setStatusFn, setMessage, clearMessage, setFavorite, openDirect,
  };
}
