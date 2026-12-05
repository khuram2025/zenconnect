// Chats: the conversation list (pinned first, unread and mention badges, typing, presence of the
// other person), message search, and starting a direct chat, a group or (supervisors) an
// announcement channel.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Conversation, Message } from "../core/collab";
import { convTitle, otherMember, plainText, summarize } from "../core/collab";
import { ChatView } from "./chat-view";
import type { Collab } from "./collab-store";
import { cx } from "./collab-store";
import * as I from "./icons";
import { Avatar } from "./presence";
import { cls, ErrorState, errText, listKeys, Skeleton, when } from "./shared";

export function ChatsView({ collab, openId, setOpenId, ready, onDial, onError, autoFocus }: {
  collab: Collab;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  ready: boolean;
  onDial: (n: string) => void;
  onError: (m: string) => void;
  autoFocus: boolean;
}) {
  const [q, setQ] = useState("");
  const [composing, setComposing] = useState(false);
  const [hits, setHits] = useState<Message[] | null>(null);
  const [jump, setJump] = useState<{ conv: string; seq: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => { if (autoFocus && !openId) input.current?.focus(); }, [openId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Message search (the server needs at least 2 characters).
  useEffect(() => {
    const s = q.trim();
    if (s.length < 2) return setHits(null);
    const t = setTimeout(() => {
      cx<{ items: Message[] }>("GET", `search?q=${encodeURIComponent(s)}&limit=20`).then((r) => setHits(r.items), () => setHits([]));
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const title = (c: Conversation) => convTitle(c, collab.meId, collab.nameOf);
  const convs = collab.convs ?? [];
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return convs;
    return convs.filter((c) => title(c).toLowerCase().includes(s) || (c.topic ?? "").toLowerCase().includes(s));
  }, [convs, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = convs.find((c) => c.id === openId);
  if (openId) {
    if (!open && collab.convs) {
      return <ErrorState text="This conversation is not available any more." onRetry={() => setOpenId(null)} />;
    }
    if (open) {
      return <ChatView key={open.id} conv={open} collab={collab} ready={ready} onDial={onDial} onBack={() => { setOpenId(null); setJump(null); }} onError={onError} jumpTo={jump?.conv === open.id ? jump.seq : null} />;
    }
  }
  if (composing) return <NewChat collab={collab} onCancel={() => setComposing(false)} onOpen={(id) => { setComposing(false); setOpenId(id); }} onError={onError} />;

  if (collab.status === "loading" || (collab.status === "ready" && !collab.convs)) return <Skeleton label="Loading chats" />;
  if (collab.status === "unavailable") return <div className="empty muted" data-testid="chat-unavailable">Team chat is not installed on this server yet. Ask your administrator to add it.</div>;
  if (collab.status === "error") return <ErrorState text={collab.error ?? "Chat is not reachable."} onRetry={collab.reload} />;

  return (
    <div className="chats">
      <div className="search with-btn">
        <input
          ref={input}
          type="search"
          aria-label="Search chats and messages"
          placeholder="Search chats"
          data-testid="chat-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector<HTMLElement>("[data-row]")?.focus(); } }}
        />
        <button className="btn sm primary new-chat" onClick={() => setComposing(true)} data-testid="new-chat" aria-label="New chat" title="New chat"><I.Plus width={15} height={15} /> New</button>
      </div>
      {collab.link.state === "retrying" && <div className="banner warn small" role="status">Reconnecting to chat…</div>}
      {shown.length === 0 && !hits?.length ? (
        q.trim() ? <div className="empty muted">No chats match "{q.trim()}".</div> : (
          <div className="empty chat-empty" data-testid="chats-empty">
            <I.Chat width={28} height={28} />
            <p>No conversations yet.</p>
            <p className="fine muted">Message a colleague from People, or start a chat or a group here.</p>
            <button className="btn sm primary" onClick={() => setComposing(true)}>Start a chat</button>
          </div>
        )
      ) : (
        <ul className="conv-list" ref={list} onKeyDown={(e) => listKeys(e, input.current)} data-testid="conv-list" aria-label="Chats">
          {shown.map((c) => {
            const t = title(c);
            const other = c.kind === "direct" ? otherMember(c, collab.meId) : null;
            const typers = (collab.typing[c.id] ?? []).filter((id) => id !== collab.meId);
            const unread = c.me.unread;
            const lm = c.last_message;
            const who = lm?.sender_id ? (lm.sender_id === collab.meId ? "You: " : c.kind !== "direct" ? `${collab.nameOf(lm.sender_id).split(" ")[0]}: ` : "") : "";
            const preview = typers.length
              ? `${typers.length === 1 ? collab.nameOf(typers[0]!).split(" ")[0] : `${typers.length} people`} ${typers.length === 1 ? "is" : "are"} typing…`
              : !lm ? (c.topic ?? "No messages yet")
              : lm.deleted ? `${who}Message deleted`
              : lm.kind === "system" ? "Group updated"
              : lm.kind === "call" ? `${who}Shared a call`
              : `${who}${plainText(lm.preview, collab.nameOf) || (lm.has_files ? "Sent a file" : "")}`;
            return (
              <li key={c.id} className={cls(unread > 0 && "unread", c.me.muted && "muted-conv")} data-conv={c.id}>
                <button data-row className="conv" onClick={() => setOpenId(c.id)} aria-label={`${t}${unread ? `, ${unread} unread` : ""}${c.me.mention_unread ? ", mentions you" : ""}. ${preview}`}>
                  <Avatar name={t} presence={other ? collab.presenceOf(other) : undefined} group={c.kind !== "direct"} icon={c.kind === "announcement" ? <I.Megaphone width={15} height={15} /> : c.kind === "group" ? <I.Users width={15} height={15} /> : undefined} />
                  <span className="who-text">
                    <span className="conv-top">
                      <span className="name">{t}</span>
                      {c.me.pinned && <I.Pin className="conv-flag" width={11} height={11} aria-label="Pinned" />}
                      {c.me.muted && <I.BellOff className="conv-flag" width={11} height={11} aria-label="Muted" />}
                      <span className="time muted">{lm ? when(Date.parse(lm.created_at)) : ""}</span>
                    </span>
                    <span className="conv-bottom">
                      <span className={cls("sub", typers.length ? "typing" : "muted")}>{preview}</span>
                      {c.me.mention_unread > 0 && <span className="mention-badge" aria-hidden="true">@</span>}
                      {unread > 0 && <span className={cls("count", c.me.muted && "quiet")} data-testid="conv-unread">{unread > 99 ? "99+" : unread}</span>}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {hits && hits.length > 0 && (
        <>
          <div className="section-h">Messages</div>
          <ul className="conv-list hits" data-testid="search-hits">
            {hits.map((m) => {
              const c = convs.find((x) => x.id === m.conversation_id);
              return (
                <li key={m.id}>
                  <button className="conv" onClick={() => { setJump({ conv: m.conversation_id, seq: m.seq }); setOpenId(m.conversation_id); }}>
                    <span className="who-text">
                      <span className="conv-top"><span className="name">{m.sender_id ? collab.nameOf(m.sender_id) : ""}{c ? <span className="muted"> · {title(c)}</span> : null}</span><span className="time muted">{when(Date.parse(m.created_at))}</span></span>
                      <span className="sub muted">{plainText(m.body, collab.nameOf)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

/** The count for the Chats tab badge. */
export const chatsBadge = (collab: Collab) => (collab.convs ? summarize(collab.convs).unread : 0);

// ---------------------------------------------------------------------------------------------
// New chat: one person = direct chat, several = a group (named), supervisors can make a channel
// ---------------------------------------------------------------------------------------------

function NewChat({ collab, onCancel, onOpen, onError }: { collab: Collab; onCancel: () => void; onOpen: (id: string) => void; onError: (m: string) => void }) {
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [channel, setChannel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const roles = collab.me?.user.roles ?? [];
  const lead = roles.includes("supervisor") || roles.includes("tenant_admin");
  const people = useMemo(() => {
    const s = q.trim().toLowerCase();
    return [...collab.people.values()]
      .filter((p) => p.user_id !== collab.meId)
      .filter((p) => !s || p.display_name.toLowerCase().includes(s) || p.email.toLowerCase().includes(s) || (p.extension ?? "").startsWith(s))
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.display_name.localeCompare(b.display_name));
  }, [collab.people, collab.meId, q]);
  const group = picked.length > 1 || channel;

  const start = async (ids = picked) => {
    setErr(null);
    if (!ids.length) return setErr("Pick at least one person.");
    if ((ids.length > 1 || channel) && !title.trim()) return setErr(channel ? "Give the channel a name." : "Give the group a name.");
    setBusy(true);
    try {
      if (ids.length === 1 && !channel) onOpen((await collab.openDirect(ids[0]!)).id);
      else {
        const c = await cx<Conversation>("POST", "conversations", { kind: channel ? "announcement" : "group", user_ids: ids, title: title.trim() });
        collab.upsertConv(c);
        onOpen(c.id);
      }
    } catch (e) {
      setErr(errText(e));
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <div className="new-chat-view" data-testid="new-chat-view">
      <div className="chat-head">
        <button className="icon-btn" aria-label="Back to chats" onClick={onCancel}><I.Back /></button>
        <div className="who-text"><div className="name">New chat</div><div className="sub muted">{picked.length ? `${picked.length} selected` : "Pick one person, or several for a group"}</div></div>
      </div>
      {picked.length > 0 && (
        <div className="chips" aria-label="Selected">
          {picked.map((id) => <button key={id} className="chip" onClick={() => toggle(id)} aria-label={`Remove ${collab.nameOf(id)}`}>{collab.nameOf(id)} <I.X width={11} height={11} /></button>)}
        </div>
      )}
      <div className="search">
        <input ref={input} type="search" placeholder="Search people" aria-label="Search people" value={q} onChange={(e) => setQ(e.target.value)} data-testid="new-chat-search" />
      </div>
      <ul className="pick-list" aria-label="People" aria-multiselectable="true" role="listbox">
        {people.map((p) => {
          const on = picked.includes(p.user_id);
          return (
            <li key={p.user_id} role="option" aria-selected={on}>
              <button className={cls("pick", on && "on")} onClick={() => toggle(p.user_id)} onDoubleClick={() => start([p.user_id])} data-user={p.user_id}>
                <Avatar name={p.display_name} presence={p.presence} size="sm" />
                <span className="who-text"><span className="name">{p.display_name}</span><span className="sub muted">{p.title ?? p.presence?.label ?? ""}</span></span>
                <span className={cls("checkbox", on && "on")} aria-hidden="true">{on && <I.Check width={12} height={12} />}</span>
              </button>
            </li>
          );
        })}
        {people.length === 0 && <li className="empty muted">No one matches.</li>}
      </ul>
      <div className="new-chat-foot">
        {group && <input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={channel ? "Channel name, e.g. Team news" : "Group name, e.g. Sales team"} aria-label={channel ? "Channel name" : "Group name"} data-testid="group-title" />}
        {lead && (
          <label className="check">
            <input type="checkbox" checked={channel} onChange={(e) => setChannel(e.target.checked)} data-testid="announcement" />
            <span>Announcement channel (only you post; members read and react)</span>
          </label>
        )}
        {err && <div className="alert" role="alert">{err}</div>}
        <button className="btn primary block" disabled={busy || !picked.length} onClick={() => start()} data-testid="start-chat">
          {busy ? "Starting…" : channel ? "Create channel" : picked.length > 1 ? `Create group with ${picked.length}` : "Start chat"}
        </button>
      </div>
    </div>
  );
}
