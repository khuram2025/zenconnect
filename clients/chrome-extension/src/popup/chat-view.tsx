// One conversation: messages grouped by sender and day with a "New" line, replies, reactions,
// edits, deletes, read receipts, typing, call cards, files and images, and a composer with
// @mentions, emoji, attachments (pick, paste or drop) and Enter to send.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import type { ChatFile, CollabEvent, Conversation, Message } from "../core/collab";
import { clientId, convTitle, decodeMentions, EMOJI, encodeMentions, fileSize, firstName, isImage, mentionQuery, otherMember, plainText, QUICK_REACTIONS, rows, segments, systemText, upsertMessage } from "../core/collab";
import { duration, formatNumber } from "../core/sip-utils";
import type { Collab } from "./collab-store";
import { cx } from "./collab-store";
import * as I from "./icons";
import { Avatar, presenceText } from "./presence";
import { cls, errText, send, Skeleton } from "./shared";

const MAX_FILE = 10 * 1024 * 1024;
const PAGE = 50;

/** Pictures and downloads are fetched once per popup through the worker (it holds the token). */
const fileUrls = new Map<string, Promise<string>>();
function fileUrl(convId: string, f: ChatFile): Promise<string> {
  let p = fileUrls.get(f.id);
  if (!p) {
    p = send<{ type: string; base64: string }>({ to: "background", type: "collab-file", conversationId: convId, fileId: f.id }).then((r) => {
      const bin = atob(r.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: r.type }));
    });
    p.catch(() => fileUrls.delete(f.id));
    fileUrls.set(f.id, p);
  }
  return p;
}

function toBase64(buf: ArrayBuffer): string {
  const u8 = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(bin);
}

interface Pending { key: string; name: string; size: number; type: string; state: "uploading" | "ready" | "failed"; file?: ChatFile; error?: string; preview?: string }
type Local = Message & { _state?: "sending" | "failed"; _retry?: () => void };

export function ChatView({ conv, collab, ready, onDial, onBack, onError, jumpTo }: {
  conv: Conversation;
  collab: Collab;
  ready: boolean;
  onDial: (n: string) => void;
  onBack: () => void;
  onError: (m: string) => void;
  jumpTo: number | null;
}) {
  const meId = collab.meId;
  const [messages, setMessages] = useState<Local[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Array<{ id: string; name: string }>>([]);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [files, setFiles] = useState<Pending[]>([]);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [members, setMembers] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [reactFor, setReactFor] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; name: string } | null>(null);
  const [mention, setMention] = useState<{ start: number; q: string; i: number } | null>(null);
  const [newBelow, setNewBelow] = useState(0);
  const [dragging, setDragging] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const atBottom = useRef(true);
  const unreadAfter = useRef<number | null>(conv.me.unread > 0 ? conv.me.last_read_seq : null);
  const lastTyping = useRef(0);
  const readSent = useRef(conv.me.last_read_seq);
  const keepScroll = useRef<number | null>(null);
  const caretTo = useRef<number | null>(null);

  const title = convTitle(conv, meId, collab.nameOf);
  const other = conv.kind === "direct" ? otherMember(conv, meId) : null;
  const otherPerson = other ? collab.people.get(other) : undefined;
  const canPost = conv.kind !== "announcement" || conv.me.role === "owner";
  const typers = (collab.typing[conv.id] ?? []).filter((id) => id !== meId);

  // Tell the background which conversation is on screen, so it does not notify about it.
  useEffect(() => {
    const port = chrome.runtime.connect({ name: "chat-view" });
    port.postMessage({ conversationId: conv.id });
    return () => port.disconnect();
  }, [conv.id]);

  const scrollToEnd = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
    setNewBelow(0);
  }, []);

  // First page: the newest messages (or around a search hit).
  useEffect(() => {
    const path = jumpTo ? `conversations/${conv.id}/messages?before=${jumpTo + 26}&limit=${PAGE}` : `conversations/${conv.id}/messages?limit=${PAGE}`;
    cx<{ items: Message[]; has_more: boolean }>("GET", path).then(
      (r) => {
        setMessages(r.items);
        setHasMore(r.has_more);
      },
      (e) => setLoadErr(errText(e)),
    );
  }, [conv.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // After the first render: jump to the search hit, the "New" line, or the end.
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (!messages || placed.current) return;
    placed.current = true;
    const el = scroller.current;
    if (!el) return;
    const target = jumpTo ? el.querySelector<HTMLElement>(`[data-seq="${jumpTo}"]`) : el.querySelector<HTMLElement>(".unread-line");
    if (target) {
      target.scrollIntoView({ block: "center" });
      if (jumpTo) target.classList.add("flash");
    } else el.scrollTop = el.scrollHeight;
  }, [messages, jumpTo]);

  // Keep the reading position when older messages are added above.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && keepScroll.current !== null) {
      el.scrollTop = el.scrollHeight - keepScroll.current;
      keepScroll.current = null;
    }
  }, [messages]);

  const loadOlder = useCallback(async () => {
    if (!messages?.length || olderBusy || !hasMore) return;
    setOlderBusy(true);
    try {
      const first = messages.find((m) => m.seq > 0)?.seq ?? 0;
      const r = await cx<{ items: Message[]; has_more: boolean }>("GET", `conversations/${conv.id}/messages?before=${first}&limit=${PAGE}`);
      keepScroll.current = (scroller.current?.scrollHeight ?? 0) - (scroller.current?.scrollTop ?? 0);
      setMessages((list) => r.items.reduce((acc, m) => upsertMessage(acc, m), list ?? []));
      setHasMore(r.has_more);
    } catch (e) {
      onError(errText(e));
    } finally {
      setOlderBusy(false);
    }
  }, [messages, olderBusy, hasMore, conv.id, onError]);

  // Live updates for this conversation.
  useEffect(() => collab.subscribe((e: CollabEvent) => {
    if (e.type === "hello") {
      // Reconnected: fetch what we missed.
      setMessages((list) => {
        const last = Math.max(0, ...(list ?? []).map((m) => m.seq));
        if (list) {
          cx<{ items: Message[] }>("GET", `conversations/${conv.id}/messages?after=${last}&limit=200`).then((r) => setMessages((l) => r.items.reduce((acc, m) => upsertMessage(acc, m), l ?? [])), () => {});
        }
        return list;
      });
      return;
    }
    if (!("conversation_id" in e.data) || e.data.conversation_id !== conv.id) return;
    if (e.type === "message.created" || e.type === "message.updated" || e.type === "message.deleted") {
      const m = e.data.message;
      const mine = m.sender_id === meId;
      setMessages((list) => (list ? upsertMessage(list, m) : list));
      if (e.type === "message.created" && !mine && !atBottom.current) setNewBelow((n) => n + 1);
    } else if (e.type === "reaction.changed") {
      const d = e.data;
      setMessages((list) => list?.map((m) => (m.id === d.message_id ? { ...m, reactions: d.reactions } : m)) ?? list);
    }
  }), [collab, conv.id, meId]);

  // Stay at the end while content grows (pictures loading, "Seen", reactions) if the reader is there.
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (placed.current && atBottom.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [messages === null]);

  // Follow new messages when the reader is at the end.
  useLayoutEffect(() => {
    if (placed.current && atBottom.current) scrollToEnd();
  }, [messages?.length, typers.length, scrollToEnd]);

  // Mark read up to the newest message while the conversation is on screen (and, when the
  // reader leaves before the short delay, on the way out).
  const markRead = useCallback((seq: number) => {
    if (seq <= readSent.current) return;
    readSent.current = seq;
    cx<void>("POST", `conversations/${conv.id}/read`, { seq }).then(() => collab.refreshConv(conv.id), () => {});
  }, [conv.id, collab]);
  const seen = useRef(0);
  useEffect(() => {
    if (!messages?.length) return;
    const last = Math.max(...messages.map((m) => m.seq));
    if (last <= readSent.current || document.visibilityState !== "visible") return;
    if (atBottom.current || newBelow === 0) seen.current = last;
    const t = setTimeout(() => {
      if (!atBottom.current && newBelow > 0) return;
      markRead(last);
    }, 300);
    return () => clearTimeout(t);
  }, [messages, newBelow, markRead]);
  useEffect(() => () => markRead(seen.current), [markRead]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (atBottom.current && newBelow) setNewBelow(0);
    if (el.scrollTop < 80) void loadOlder();
  };

  // ------------------------------------------------------------------------------------------
  // Composer
  // ------------------------------------------------------------------------------------------

  const candidates = useMemo(() => {
    if (!mention) return [];
    const s = mention.q.toLowerCase();
    return conv.members
      .map((m) => m.user_id)
      .filter((id) => id !== meId)
      .map((id) => ({ id, name: collab.nameOf(id) }))
      .filter((p) => !s || p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(s)) || p.name.toLowerCase().startsWith(s))
      .slice(0, 6);
  }, [mention, conv.members, meId, collab]);

  const onText = (v: string) => {
    setText(v);
    const caret = area.current?.selectionStart ?? v.length;
    const mq = mentionQuery(v, caret);
    setMention(mq ? { ...mq, i: 0 } : null);
    if (v.trim() && Date.now() - lastTyping.current > 3000 && !editing) {
      lastTyping.current = Date.now();
      cx<void>("POST", `conversations/${conv.id}/typing`).catch(() => {});
    }
  };

  const pickMention = (p: { id: string; name: string }) => {
    if (!mention) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, mention.start)}@${p.name} ${text.slice(caret)}`;
    setText(next);
    setPicked((x) => (x.some((y) => y.id === p.id) ? x : [...x, p]));
    setMention(null);
    caretTo.current = mention.start + p.name.length + 2;
  };

  const insert = (s: string) => {
    const el = area.current;
    const a = el?.selectionStart ?? text.length;
    const b = el?.selectionEnd ?? text.length;
    setText(text.slice(0, a) + s + text.slice(b));
    caretTo.current = a + s.length;
  };

  const addFiles = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      const key = `${f.name}-${f.size}-${Math.random()}`;
      if (f.size > MAX_FILE) {
        onError(`${f.name} is larger than 10 MB.`);
        continue;
      }
      const preview = /^image\/(png|jpeg|gif|webp)$/.test(f.type) ? URL.createObjectURL(f) : undefined;
      setFiles((x) => [...x, { key, name: f.name || "pasted-image.png", size: f.size, type: f.type, state: "uploading" as const, preview }].slice(0, 10));
      try {
        const file = await send<ChatFile>({ to: "background", type: "collab-upload", conversationId: conv.id, filename: f.name || "pasted-image.png", mime: f.type || "application/octet-stream", base64: toBase64(await f.arrayBuffer()) });
        setFiles((x) => x.map((p) => (p.key === key ? { ...p, state: "ready", file } : p)));
      } catch (e) {
        setFiles((x) => x.map((p) => (p.key === key ? { ...p, state: "failed", error: errText(e) } : p)));
      }
    }
  };

  const reset = () => {
    setText("");
    setPicked([]);
    setReplyTo(null);
    setEditing(null);
    setFiles([]);
    setMention(null);
    setEmojiOpen(false);
  };

  const submit = async () => {
    const body = encodeMentions(text.trim(), picked);
    if (editing) {
      if (!body) return;
      const m = editing;
      reset();
      try {
        const updated = await cx<Message>("PATCH", `conversations/${conv.id}/messages/${m.id}`, { body });
        setMessages((l) => (l ? upsertMessage(l, updated) : l));
      } catch (e) {
        onError(errText(e));
      }
      return;
    }
    const ready = files.filter((f) => f.state === "ready" && f.file).map((f) => f.file!);
    if (files.some((f) => f.state === "uploading")) return onError("Wait for the files to finish uploading.");
    if (!body && !ready.length) return;
    const cid = clientId();
    const optimistic: Local = {
      id: cid, conversation_id: conv.id, seq: 0, sender_id: meId, kind: "text", body, mentions: picked.map((p) => p.id),
      reply_to: replyTo ? { id: replyTo.id, sender_id: replyTo.sender_id, preview: plainText(replyTo.body, collab.nameOf).slice(0, 120), deleted: false } : null,
      meta: {}, client_id: cid, files: ready, reactions: [], created_at: new Date().toISOString(), edited_at: null, deleted_at: null, _state: "sending",
    };
    const payload = { body, client_id: cid, ...(replyTo ? { reply_to: replyTo.id } : {}), ...(ready.length ? { file_ids: ready.map((f) => f.id) } : {}) };
    reset();
    atBottom.current = true;
    const go = async () => {
      setMessages((l) => upsertMessage(l ?? [], { ...optimistic, _state: "sending" } as Local));
      try {
        const m = await cx<Message>("POST", `conversations/${conv.id}/messages`, payload);
        setMessages((l) => upsertMessage((l ?? []).filter((x) => x.id !== cid), m));
      } catch (e) {
        setMessages((l) => (l ?? []).map((x) => (x.id === cid ? ({ ...x, _state: "failed", _retry: go } as Local) : x)));
        onError(errText(e));
      }
    };
    await go();
  };

  const startEdit = (m: Message) => {
    const d = decodeMentions(m.body, collab.nameOf);
    setEditing(m);
    setReplyTo(null);
    setText(d.text);
    setPicked(d.picked);
    requestAnimationFrame(() => area.current?.focus());
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && candidates.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, i: (mention.i + d + candidates.length) % candidates.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(candidates[mention.i]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape" && (editing || replyTo)) {
      e.preventDefault();
      e.stopPropagation();
      reset();
    } else if (e.key === "ArrowUp" && !text && messages) {
      const mine = [...messages].reverse().find((m) => m.sender_id === meId && m.kind === "text" && !m.deleted_at && m.seq > 0);
      if (mine) {
        e.preventDefault();
        startEdit(mine);
      }
    }
  };

  // Grow the text box up to 5 lines; put the caret after an inserted mention or emoji (before
  // the next key press can land).
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    if (caretTo.current !== null) {
      el.focus();
      el.setSelectionRange(caretTo.current, caretTo.current);
      caretTo.current = null;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 110)}px`;
  }, [text]);

  const react = async (m: Message, emoji: string) => {
    setReactFor(null);
    const mine = m.reactions.find((r) => r.emoji === emoji)?.user_ids.includes(meId);
    // Optimistic; the stream's reaction.changed brings the final list.
    setMessages((l) => l?.map((x) => {
      if (x.id !== m.id) return x;
      const others = x.reactions.filter((r) => r.emoji !== emoji);
      const cur = x.reactions.find((r) => r.emoji === emoji)?.user_ids ?? [];
      const ids = mine ? cur.filter((id) => id !== meId) : [...cur, meId];
      return { ...x, reactions: ids.length ? [...others, { emoji, user_ids: ids }] : others };
    }) ?? l);
    try {
      await cx<void>(mine ? "DELETE" : "PUT", `conversations/${conv.id}/messages/${m.id}/reactions/${encodeURIComponent(emoji)}`);
    } catch (e) {
      onError(errText(e));
    }
  };

  const remove = async (m: Message) => {
    setConfirmDel(null);
    try {
      await cx<void>("DELETE", `conversations/${conv.id}/messages/${m.id}`);
      setMessages((l) => l?.map((x) => (x.id === m.id ? { ...x, body: "", files: [], deleted_at: new Date().toISOString() } : x)) ?? l);
    } catch (e) {
      onError(errText(e));
    }
  };

  const setMine = async (patch: { muted?: boolean; pinned?: boolean; hidden?: boolean }) => {
    setMenu(false);
    try {
      collab.upsertConv(await cx<Conversation>("PATCH", `conversations/${conv.id}/me`, patch));
      if (patch.hidden) onBack();
    } catch (e) {
      onError(errText(e));
    }
  };
  const leave = async () => {
    setMenu(false);
    try {
      await cx<void>("DELETE", `conversations/${conv.id}/members/${meId}`);
      onBack();
      collab.reload();
    } catch (e) {
      onError(errText(e));
    }
  };

  // ------------------------------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------------------------------

  const list = useMemo(() => (messages ? rows(messages, { unreadAfter: unreadAfter.current, meId }) : []), [messages, meId]);
  const myLast = useMemo(() => [...(messages ?? [])].reverse().find((m) => m.sender_id === meId && m.seq > 0 && m.kind !== "system"), [messages, meId]);
  const seenBy = useMemo(() => {
    if (!myLast) return [];
    return conv.members.filter((m) => m.user_id !== meId && m.last_read_seq >= myLast.seq).map((m) => m.user_id);
  }, [conv.members, myLast, meId]);
  const sub = conv.kind === "direct"
    ? (otherPerson ? presenceText(otherPerson.presence) || "Offline" : "")
    : `${conv.members.length} member${conv.members.length === 1 ? "" : "s"}${conv.topic ? ` · ${conv.topic}` : ""}`;

  return (
    <section className={cls("chat", dragging && "dragging")} aria-label={`Chat with ${title}`} data-testid="chat-view" data-conv={conv.id}
      onDragOver={(e: DragEvent) => { if (canPost && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e: DragEvent) => { if (!canPost) return; e.preventDefault(); setDragging(false); void addFiles(e.dataTransfer.files); }}
      onKeyDown={(e) => { if (e.key === "Escape" && !menu && !lightbox && !editing && !replyTo && !emojiOpen && !reactFor) { e.preventDefault(); onBack(); } }}>
      <div className="chat-head">
        <button className="icon-btn" aria-label="Back to chats" onClick={onBack} data-testid="chat-back"><I.Back /></button>
        <Avatar name={title} presence={other ? collab.presenceOf(other) : undefined} group={conv.kind !== "direct"} size="sm" icon={conv.kind === "announcement" ? <I.Megaphone width={13} height={13} /> : conv.kind === "group" ? <I.Users width={13} height={13} /> : undefined} />
        <button className="who-text head-title" onClick={() => conv.kind !== "direct" && setMembers((m) => !m)} disabled={conv.kind === "direct"} aria-expanded={conv.kind !== "direct" ? members : undefined}>
          <span className="name" data-testid="chat-title">{title}</span>
          <span className={cls("sub", typers.length ? "typing" : "muted")} data-testid="chat-sub">
            {typers.length ? `${typers.map((id) => firstName(collab.nameOf(id))).join(", ")} ${typers.length === 1 ? "is" : "are"} typing…` : sub}
          </span>
        </button>
        {otherPerson?.extension && (
          <button className="icon-btn call-back" aria-label={`Call ${title}`} title={ready ? `Call ${title}` : "The phone is not ready"} aria-disabled={!ready} onClick={() => ready && onDial(otherPerson.extension!)} data-testid="chat-call"><I.Phone width={16} height={16} /></button>
        )}
        <div className="menu-wrap">
          <button className="icon-btn" aria-label="Conversation options" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)} data-testid="chat-menu"><I.More /></button>
          {menu && (
            <div className="menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(false); } }}>
              <button role="menuitem" autoFocus onClick={() => setMine({ pinned: !conv.me.pinned })}><I.Pin width={14} height={14} /> {conv.me.pinned ? "Unpin" : "Pin to top"}</button>
              <button role="menuitem" onClick={() => setMine({ muted: !conv.me.muted })} data-testid="mute-conv"><I.BellOff width={14} height={14} /> {conv.me.muted ? "Unmute" : "Mute notifications"}</button>
              {conv.kind !== "direct" && <button role="menuitem" onClick={() => { setMenu(false); setMembers(true); }}><I.Users width={14} height={14} /> Members</button>}
              {conv.kind === "direct" ? (
                <button role="menuitem" onClick={() => setMine({ hidden: true })}><I.X width={14} height={14} /> Close chat</button>
              ) : (
                <button role="menuitem" className="danger" onClick={leave} data-testid="leave-conv"><I.X width={14} height={14} /> Leave</button>
              )}
            </div>
          )}
        </div>
      </div>
      {members && conv.kind !== "direct" && (
        <div className="members" data-testid="members">
          {conv.members.map((m) => (
            <span key={m.user_id} className="member">
              <Avatar name={collab.nameOf(m.user_id)} presence={collab.presenceOf(m.user_id)} size="sm" />
              {m.user_id === meId ? "You" : firstName(collab.nameOf(m.user_id))}{m.role === "owner" && <span className="tag">owner</span>}
            </span>
          ))}
        </div>
      )}
      {collab.link.state === "retrying" && <div className="banner warn small" role="status">Reconnecting… new messages will appear when the connection is back.</div>}

      <div className="msgs" ref={scroller} onScroll={onScroll} data-testid="messages" aria-live="polite" aria-relevant="additions">
        {loadErr ? <div className="alert mx" role="alert">{loadErr}</div> : !messages ? <Skeleton rows={5} label="Loading messages" /> : (
          <div className="msgs-inner" ref={inner}>
            {hasMore ? <div className="older">{olderBusy ? "Loading older messages…" : <button className="link" onClick={() => void loadOlder()}>Load older messages</button>}</div> : (
              <div className="conv-start">
                <Avatar name={title} presence={other ? collab.presenceOf(other) : undefined} group={conv.kind !== "direct"} size="lg" />
                <div className="name">{title}</div>
                <div className="fine muted">{conv.kind === "direct" ? `This is the start of your conversation with ${title}.` : conv.topic ?? `The start of ${title}.`}</div>
              </div>
            )}
            {list.map((r) => {
              if (r.kind === "day") return <div key={r.key} className="day"><span>{r.label}</span></div>;
              if (r.kind === "unread") return <div key={r.key} className="unread-line"><span>New</span></div>;
              const m = r.m as Local;
              if (m.kind === "system") return <div key={r.key} className="sys" data-seq={m.seq}>{systemText(m, collab.nameOf, meId, conv.kind)}</div>;
              const mine = m.sender_id === meId;
              const showName = r.first && !mine && conv.kind !== "direct";
              return (
                <div key={r.key} className={cls("msg", mine ? "mine" : "theirs", r.first && "first", r.last && "last", m._state && `st-${m._state}`)} data-seq={m.seq || undefined} data-id={m.id} data-testid="message">
                  {!mine && conv.kind !== "direct" && (r.last ? <Avatar name={collab.nameOf(m.sender_id ?? "")} presence={collab.presenceOf(m.sender_id)} size="sm" /> : <span className="av-space" />)}
                  <div className="bubble-col">
                    {showName && <div className="sender">{collab.nameOf(m.sender_id ?? "")}</div>}
                    <div className="bubble-row">
                      <div className={cls("bubble", m.deleted_at && "deleted", m.kind === "call" && "call-card")} tabIndex={0} aria-label={`${mine ? "You" : collab.nameOf(m.sender_id ?? "")}: ${m.deleted_at ? "deleted message" : plainText(m.body, collab.nameOf)}`}>
                        {m.reply_to && <div className="quote"><b>{m.reply_to.sender_id ? (m.reply_to.sender_id === meId ? "You" : collab.nameOf(m.reply_to.sender_id)) : ""}</b> {m.reply_to.deleted ? <i>deleted message</i> : plainText(m.reply_to.preview, collab.nameOf)}</div>}
                        {m.deleted_at ? <i className="muted">This message was deleted</i> : m.kind === "call" ? <CallCard m={m} ready={ready} onDial={onDial} /> : (
                          <>
                            {m.body && <Body text={m.body} collab={collab} />}
                            {m.files.length > 0 && <Files conv={conv.id} files={m.files} onOpen={setLightbox} onError={onError} />}
                          </>
                        )}
                        <span className="meta">
                          {m.edited_at && !m.deleted_at && <span>edited · </span>}
                          {new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                          {m._state === "sending" && " · sending"}
                        </span>
                      </div>
                      {!m.deleted_at && !m._state && (
                        <div className="tools" role="toolbar" aria-label="Message actions">
                          <button aria-label="React" title="React" onClick={() => setReactFor(reactFor === m.id ? null : m.id)} data-testid="react"><I.Smile width={14} height={14} /></button>
                          {canPost && <button aria-label="Reply" title="Reply" onClick={() => { setReplyTo(m); setEditing(null); area.current?.focus(); }} data-testid="reply"><I.Reply width={14} height={14} /></button>}
                          {mine && m.kind === "text" && <button aria-label="Edit" title="Edit" onClick={() => startEdit(m)} data-testid="edit"><I.Pencil width={13} height={13} /></button>}
                          {(mine || (conv.kind === "group" && (conv.me.role === "owner"))) && <button aria-label="Delete" title="Delete" onClick={() => setConfirmDel(m.id)} data-testid="delete"><I.Trash width={13} height={13} /></button>}
                        </div>
                      )}
                    </div>
                    {reactFor === m.id && (
                      <div className="react-pick" role="group" aria-label="Pick a reaction">
                        {QUICK_REACTIONS.map((x) => <button key={x} onClick={() => react(m, x)} aria-label={`React ${x}`}>{x}</button>)}
                      </div>
                    )}
                    {confirmDel === m.id && (
                      <div className="confirm-row" role="alertdialog" aria-label="Delete this message?">
                        <span className="fine">Delete this message for everyone?</span>
                        <button className="btn sm danger" autoFocus onClick={() => remove(m)} data-testid="confirm-delete">Delete</button>
                        <button className="btn sm" onClick={() => setConfirmDel(null)}>Keep</button>
                      </div>
                    )}
                    {m.reactions.length > 0 && !m.deleted_at && (
                      <div className="reactions">
                        {m.reactions.map((x) => (
                          <button key={x.emoji} className={cls("reaction", x.user_ids.includes(meId) && "on")} onClick={() => react(m, x.emoji)} title={x.user_ids.map((id) => (id === meId ? "You" : collab.nameOf(id))).join(", ")} aria-pressed={x.user_ids.includes(meId)} aria-label={`${x.emoji} ${x.user_ids.length}`}>
                            {x.emoji} <span>{x.user_ids.length}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {m._state === "failed" && <div className="failed fine">Not sent. <button className="link" onClick={() => m._retry?.()}>Try again</button> · <button className="link" onClick={() => setMessages((l) => l?.filter((x) => x.id !== m.id) ?? l)}>Discard</button></div>}
                    {mine && m.id === myLast?.id && seenBy.length > 0 && (
                      <div className="seen fine muted" data-testid="seen" title={seenBy.map(collab.nameOf).join(", ")}><I.CheckCheck width={12} height={12} /> {conv.kind === "direct" ? "Seen" : `Seen by ${seenBy.length === 1 ? firstName(collab.nameOf(seenBy[0]!)) : seenBy.length}`}</div>
                    )}
                  </div>
                </div>
              );
            })}
            {typers.length > 0 && <div className="typing-dots" aria-hidden="true"><span /><span /><span /></div>}
          </div>
        )}
      </div>
      {newBelow > 0 && <button className="new-below" onClick={scrollToEnd}>{newBelow} new message{newBelow === 1 ? "" : "s"} ↓</button>}

      {canPost ? (
        <div className="composer">
          {(replyTo || editing) && (
            <div className="compose-ctx">
              {editing ? <I.Pencil width={13} height={13} /> : <I.Reply width={13} height={13} />}
              <span className="ctx-text">{editing ? "Editing your message" : <>Replying to <b>{replyTo!.sender_id === meId ? "yourself" : collab.nameOf(replyTo!.sender_id ?? "")}</b>: {plainText(replyTo!.body, collab.nameOf).slice(0, 80)}</>}</span>
              <button className="icon-btn" aria-label="Cancel" onClick={reset}><I.X width={13} height={13} /></button>
            </div>
          )}
          {files.length > 0 && (
            <div className="pending-files">
              {files.map((f) => (
                <span key={f.key} className={cls("pfile", f.state)} title={f.error ?? f.name}>
                  {f.preview ? <img src={f.preview} alt="" /> : <I.FileIcon width={14} height={14} />}
                  <span className="pf-name">{f.name}</span>
                  <span className="muted">{f.state === "uploading" ? "…" : f.state === "failed" ? "failed" : fileSize(f.size)}</span>
                  <button aria-label={`Remove ${f.name}`} onClick={() => setFiles((x) => x.filter((y) => y.key !== f.key))}><I.X width={11} height={11} /></button>
                </span>
              ))}
            </div>
          )}
          {mention && candidates.length > 0 && (
            <ul className="mention-pop" role="listbox" aria-label="Mention someone" data-testid="mention-list">
              {candidates.map((p, i) => (
                <li key={p.id} role="option" aria-selected={i === mention.i} className={cls(i === mention.i && "on")} onMouseDown={(e) => { e.preventDefault(); pickMention(p); }}>
                  <Avatar name={p.name} presence={collab.presenceOf(p.id)} size="sm" /> {p.name}
                </li>
              ))}
            </ul>
          )}
          {emojiOpen && (
            <div className="emoji-grid compose-emoji" role="listbox" aria-label="Insert an emoji">
              {EMOJI.map((x) => <button key={x} role="option" aria-selected={false} onClick={() => { insert(x); setEmojiOpen(false); }}>{x}</button>)}
            </div>
          )}
          <div className="compose-row">
            <button className="icon-btn" aria-label="Attach a file" title="Attach a file (or paste / drop)" onClick={() => fileInput.current?.click()} data-testid="attach"><I.Paperclip width={17} height={17} /></button>
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} data-testid="file-input" />
            <textarea
              ref={area}
              rows={1}
              value={text}
              placeholder={editing ? "Edit message" : `Message ${conv.kind === "direct" ? firstName(title) : title}`}
              aria-label="Message"
              data-testid="composer"
              maxLength={8000}
              onChange={(e) => onText(e.target.value)}
              onKeyDown={onKey}
              onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => { const fl = Array.from(e.clipboardData.files); if (fl.length) { e.preventDefault(); void addFiles(fl); } }}
              autoFocus
            />
            <button className="icon-btn" aria-label="Emoji" aria-expanded={emojiOpen} onClick={() => setEmojiOpen((o) => !o)}><I.Smile width={17} height={17} /></button>
            <button className="send" aria-label={editing ? "Save" : "Send"} onClick={() => void submit()} disabled={!text.trim() && !files.some((f) => f.state === "ready")} data-testid="send">
              {editing ? <I.Check width={16} height={16} /> : <I.Send width={16} height={16} />}
            </button>
          </div>
          <div className="compose-hint fine muted">Enter to send · Shift+Enter for a new line · @ to mention</div>
        </div>
      ) : (
        <div className="read-only fine muted" data-testid="read-only">Only the channel's owners post here. You can react to messages.</div>
      )}
      {dragging && <div className="drop-hint">Drop files to attach</div>}
      {lightbox && (
        <div className="lightbox" role="dialog" aria-label={lightbox.name} onClick={() => setLightbox(null)} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setLightbox(null); } }}>
          <img src={lightbox.url} alt={lightbox.name} />
          <div className="lb-bar"><span>{lightbox.name}</span><button className="btn sm" autoFocus onClick={() => setLightbox(null)}>Close</button></div>
        </div>
      )}
    </section>
  );
}

function Body({ text, collab }: { text: string; collab: Collab }) {
  const segs = segments(text, collab.nameOf, collab.meId);
  const out: ReactNode[] = segs.map((s, i) => {
    switch (s.t) {
      case "mention": return <span key={i} className={cls("mention", s.me && "me")}>@{s.name}</span>;
      case "bold": return <b key={i}>{s.v}</b>;
      case "italic": return <i key={i}>{s.v}</i>;
      case "code": return <code key={i}>{s.v}</code>;
      case "link": return <a key={i} href={s.href} target="_blank" rel="noopener noreferrer">{s.v}</a>;
      default: return <span key={i}>{s.v}</span>;
    }
  });
  return <div className="text">{out}</div>;
}

function Files({ conv, files, onOpen, onError }: { conv: string; files: ChatFile[]; onOpen: (x: { url: string; name: string }) => void; onError: (m: string) => void }) {
  return (
    <div className="files">
      {files.map((f) => (isImage(f) ? <Picture key={f.id} conv={conv} f={f} onOpen={onOpen} /> : (
        <button key={f.id} className="file-chip" onClick={async () => {
          try {
            const url = await fileUrl(conv, f);
            const a = document.createElement("a");
            a.href = url;
            a.download = f.filename;
            a.click();
          } catch (e) {
            onError(errText(e));
          }
        }} aria-label={`Download ${f.filename}, ${fileSize(f.size)}`}>
          <I.FileIcon width={16} height={16} />
          <span className="pf-name">{f.filename}</span>
          <span className="muted fine">{fileSize(f.size)}</span>
          <I.Download width={14} height={14} />
        </button>
      )))}
    </div>
  );
}

function Picture({ conv, f, onOpen }: { conv: string; f: ChatFile; onOpen: (x: { url: string; name: string }) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    fileUrl(conv, f).then((u) => live && setUrl(u), () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [conv, f]);
  const ratio = f.width && f.height ? `${f.width} / ${f.height}` : "4 / 3";
  return (
    <button className="pic" style={{ aspectRatio: ratio }} onClick={() => url && onOpen({ url, name: f.filename })} aria-label={`Picture ${f.filename}. Open`} data-testid="picture">
      {url ? <img src={url} alt={f.filename} /> : <span className="muted fine">{failed ? "Could not load the picture" : "Loading…"}</span>}
    </button>
  );
}

function CallCard({ m, ready, onDial }: { m: Message; ready: boolean; onDial: (n: string) => void }) {
  const meta = m.meta as { call_id?: string; number?: string; name?: string; direction?: string; queue?: string; started_at?: string; duration_sec?: number };
  return (
    <div className="cc" data-testid="call-card">
      <div className="cc-top">{meta.direction === "outbound" ? <I.PhoneOut width={15} height={15} /> : <I.PhoneIn width={15} height={15} />}<b>{meta.name || formatNumber(meta.number ?? "")}</b></div>
      <div className="fine muted">
        {meta.name && meta.number ? `${formatNumber(meta.number)} · ` : ""}
        {meta.queue ? `${meta.queue} · ` : ""}
        {meta.duration_sec ? duration(meta.duration_sec) : meta.direction === "outbound" ? "Outgoing call" : "Incoming call"}
      </div>
      {m.body && <div className="text">{m.body}</div>}
      {meta.number && <button className="btn sm" disabled={!ready} onClick={() => onDial(meta.number!)}><I.Phone width={13} height={13} /> Call back</button>}
    </div>
  );
}
