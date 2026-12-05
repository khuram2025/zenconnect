import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  ArrowDown, ArrowLeft, Bell, BellOff, Copy, Download, FileText, Info, Loader2, Megaphone, Paperclip, Pencil, Phone, PhoneCall, PhoneIncoming,
  PhoneOutgoing, Pin, PinOff, Reply, Send, Smile, SmilePlus, Trash2, UserPlus, Users, X,
} from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import { usePhone } from "@/lib/phone";
import {
  collab, collabKey, conversationTitle, fileUrl, otherMember, plainText, uploadFile, useCollab, usePresence, useTyping,
  type Conversation, type FileRef, type Message, type MessagePage, type Person,
} from "@/lib/collab";
import { PresenceAvatar, PresenceLabel, presenceText } from "./presence";
import { MessageText, clock, dayLabel, decodeMentions, encodeMentions, fileSize } from "./text";
import { PeoplePicker } from "./PeoplePicker";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"];
const EMOJI_GRID = ["😀", "😄", "😊", "😉", "😍", "🤔", "😅", "😂", "🙏", "👍", "👎", "👏", "🙌", "💪", "🎉", "🔥", "✅", "❌", "⚠️", "❤️", "👀", "☕", "📞", "📅", "⏰", "💡", "📌", "🚀"];
const drafts = new Map<string, string>();

export function ChatView({
  conv, people, onBack, onOpenProfile, isSupervisor,
}: {
  conv: Conversation;
  people: Map<string, Person>;
  onBack?: () => void;
  onOpenProfile: (uid: string) => void;
  isSupervisor: boolean;
}) {
  const c = useCollab()!;
  const tid = c.tid;
  const myId = c.myId;
  const qc = useQueryClient();
  const key = collabKey(tid, "messages", conv.id);
  const names = useCallback((id: string) => people.get(id)?.display_name ?? "Former colleague", [people]);
  const title = conversationTitle(conv, myId, people);
  const other = otherMember(conv, myId);
  const otherPerson = other ? people.get(other) : undefined;
  const canPost = conv.kind !== "announcement" || conv.me.role === "owner";
  const moderator = conv.kind !== "direct" && (conv.me.role === "owner" || isSupervisor);
  const [panel, setPanel] = useState(false);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Message | null>(null);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);

  // Tell the provider which chat is on screen (no pop-ups for it).
  useEffect(() => {
    c.activeConversation.current = conv.id;
    return () => {
      if (c.activeConversation.current === conv.id) c.activeConversation.current = null;
    };
  }, [c.activeConversation, conv.id]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: key,
    queryFn: () => collab<MessagePage>(tid, `conversations/${conv.id}/messages?limit=50`),
    staleTime: Infinity,
  });
  const items = data?.items ?? [];

  // ---- scrolling ----
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [newBelow, setNewBelow] = useState(0);
  const firstUnread = useRef<number | null>(conv.me.unread > 0 ? conv.me.last_read_seq + 1 : null);
  const prevLast = useRef<string | null>(null);
  const restore = useRef<number | null>(null);
  const initial = useRef(true);

  useEffect(() => {
    firstUnread.current = conv.me.unread > 0 ? conv.me.last_read_seq + 1 : null;
    initial.current = true;
    prevLast.current = null;
    setNewBelow(0);
    setReplyTo(null);
    setEditing(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.id]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !items.length) return;
    if (restore.current !== null) {
      el.scrollTop = el.scrollHeight - restore.current;
      restore.current = null;
      return;
    }
    const last = items[items.length - 1]!;
    if (initial.current) {
      initial.current = false;
      const divider = el.querySelector<HTMLElement>("[data-unread-divider]");
      if (divider) el.scrollTop = divider.offsetTop - 80;
      else el.scrollTop = el.scrollHeight;
    } else if (prevLast.current !== last.id) {
      if (atBottom || last.sender_id === myId) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      else setNewBelow((n) => n + 1);
    }
    prevLast.current = last.id;
  }, [items, atBottom, myId]);

  const onScroll = () => {
    const el = scroller.current!;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    setAtBottom(bottom);
    if (bottom) setNewBelow(0);
    if (el.scrollTop < 120 && data?.has_more && !loadingOlder.current) void loadOlder();
  };

  const loadingOlder = useRef(false);
  const [olderBusy, setOlderBusy] = useState(false);
  async function loadOlder() {
    const first = items.find((m) => !m.pending);
    if (!first) return;
    loadingOlder.current = true;
    setOlderBusy(true);
    try {
      const page = await collab<MessagePage>(tid, `conversations/${conv.id}/messages?before=${first.seq}&limit=50`);
      restore.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
      qc.setQueryData<MessagePage>(key, (old) => (old ? { items: [...page.items.filter((m) => !old.items.some((x) => x.id === m.id)), ...old.items], has_more: page.has_more } : old));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      loadingOlder.current = false;
      setOlderBusy(false);
    }
  }

  // ---- read marker ----
  const lastSeq = useMemo(() => items.reduce((n, m) => (m.pending ? n : Math.max(n, m.seq)), 0), [items]);
  const sentRead = useRef(0);
  useEffect(() => {
    const mark = () => {
      if (!atBottom || document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (lastSeq <= conv.me.last_read_seq || lastSeq <= sentRead.current) return;
      sentRead.current = lastSeq;
      void collab(tid, `conversations/${conv.id}/read`, { method: "POST", body: { seq: lastSeq } }).catch(() => (sentRead.current = 0));
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [atBottom, lastSeq, conv.me.last_read_seq, conv.id, tid]);

  // ---- actions ----
  const patchMe = useMutation({
    mutationFn: (body: { muted?: boolean; pinned?: boolean; hidden?: boolean }) => collab<Conversation>(tid, `conversations/${conv.id}/me`, { method: "PATCH", body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: collabKey(tid, "conversations") }),
    onError: (e) => toast.error(errorText(e)),
  });
  const react = (m: Message, emoji: string) => {
    const mine = m.reactions.find((r) => r.emoji === emoji)?.user_ids.includes(myId);
    void collab(tid, `conversations/${conv.id}/messages/${m.id}/reactions/${encodeURIComponent(emoji)}`, { method: mine ? "DELETE" : "PUT" }).catch((e) => toast.error(errorText(e)));
  };
  const del = useMutation({
    mutationFn: (m: Message) => collab(tid, `conversations/${conv.id}/messages/${m.id}`, { method: "DELETE" }),
    onSuccess: () => setConfirmDelete(null),
    onError: (e) => toast.error(errorText(e)),
  });

  const { phone } = usePhone();
  const callExt = otherPerson?.extension ?? null;
  const call = (ext: string) => {
    try {
      if (!phone) throw new Error("The browser phone is not available here");
      phone.dial(ext);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not place the call");
    }
  };

  // Drag and drop files anywhere on the chat.
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!canPost) return;
    const files = [...e.dataTransfer.files];
    if (files.length) composer.current?.addFiles(files);
  };

  const typing = useTyping(conv.id).filter((u) => u !== myId);

  // Read receipts on my newest message.
  const myLast = [...items].reverse().find((m) => m.sender_id === myId && !m.pending && m.kind !== "system");
  const seenBy = myLast ? conv.members.filter((mm) => mm.user_id !== myId && mm.last_read_seq >= myLast.seq).map((mm) => mm.user_id) : [];

  return (
    <div
      className="relative flex h-full min-w-0 flex-1"
      onDragOver={(e) => {
        if (canPost && e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <div className="flex h-[60px] shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          {onBack && (
            <button onClick={onBack} className="-ml-1 rounded-md p-1.5 text-muted-fg hover:bg-muted md:hidden" aria-label="Back to chats">
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <button className="flex min-w-0 items-center gap-3 text-left" onClick={() => (other ? onOpenProfile(other) : setPanel(true))}>
            {other ? <PresenceAvatar userId={other} name={title} size={36} /> : <GroupAvatar conv={conv} title={title} size={36} />}
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 truncate text-[15px] font-semibold">
                {title}
                {conv.me.muted && <BellOff className="h-3.5 w-3.5 text-muted-fg" aria-label="Muted" />}
              </span>
              <span className="block truncate text-[12.5px] text-muted-fg">
                {other ? <DirectSubtitle uid={other} /> : `${conv.members.length} members${conv.topic ? ` · ${conv.topic}` : ""}`}
              </span>
            </span>
          </button>
          <div className="ml-auto flex items-center gap-1">
            {callExt && (
              <Tip label={`Call ${callExt}`} side="bottom">
                <Button variant="ghost" size="icon" onClick={() => call(callExt)} aria-label={`Call ${title} on ${callExt}`}>
                  <Phone className="h-[18px] w-[18px]" />
                </Button>
              </Tip>
            )}
            <Tip label={conv.me.pinned ? "Unpin" : "Pin to top"} side="bottom">
              <Button variant="ghost" size="icon" onClick={() => patchMe.mutate({ pinned: !conv.me.pinned })} aria-pressed={conv.me.pinned} aria-label={conv.me.pinned ? "Unpin chat" : "Pin chat"}>
                {conv.me.pinned ? <PinOff className="h-[18px] w-[18px]" /> : <Pin className="h-[18px] w-[18px]" />}
              </Button>
            </Tip>
            <Tip label={conv.me.muted ? "Unmute" : "Mute notifications"} side="bottom">
              <Button variant="ghost" size="icon" onClick={() => patchMe.mutate({ muted: !conv.me.muted })} aria-pressed={conv.me.muted} aria-label={conv.me.muted ? "Unmute chat" : "Mute chat"}>
                {conv.me.muted ? <Bell className="h-[18px] w-[18px]" /> : <BellOff className="h-[18px] w-[18px]" />}
              </Button>
            </Tip>
            {conv.kind !== "direct" && (
              <Tip label="Details and members" side="bottom">
                <Button variant={panel ? "subtle" : "ghost"} size="icon" onClick={() => setPanel((v) => !v)} aria-pressed={panel} aria-label="Details and members">
                  <Info className="h-[18px] w-[18px]" />
                </Button>
              </Tip>
            )}
          </div>
        </div>

        {/* Messages */}
        <div ref={scroller} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto bg-subtle/40 px-4 py-3 scroll-thin" role="log" aria-live="polite" aria-label={`Messages with ${title}`} tabIndex={0}>
          {isLoading && <div className="flex h-full items-center justify-center text-muted-fg"><Loader2 className="h-5 w-5 animate-spin" /></div>}
          {isError && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-muted-fg">
              Couldn't load messages.
              <Button size="sm" variant="secondary" onClick={() => refetch()}>Try again</Button>
            </div>
          )}
          {!isLoading && !isError && (
            <>
              {data?.has_more ? (
                <div className="flex justify-center py-2">
                  <Button size="sm" variant="ghost" loading={olderBusy} onClick={() => loadOlder()}>Load earlier messages</Button>
                </div>
              ) : (
                <ConversationStart conv={conv} title={title} other={other} />
              )}
              <MessageList
                items={items}
                conv={conv}
                myId={myId}
                names={names}
                firstUnread={firstUnread.current}
                moderator={moderator}
                canPost={canPost}
                onReply={(m) => {
                  setEditing(null);
                  setReplyTo(m);
                  composer.current?.focus();
                }}
                onEdit={(m) => {
                  setReplyTo(null);
                  setEditing(m);
                }}
                onDelete={setConfirmDelete}
                onReact={react}
                onRetry={(m) => composer.current?.retry(m)}
                onOpenProfile={onOpenProfile}
                onCall={call}
              />
              {myLast && seenBy.length > 0 && (
                <div className="mt-1 flex items-center justify-end gap-1 pr-1 text-[11.5px] text-muted-fg">
                  {conv.kind === "direct" ? (
                    "Seen"
                  ) : (
                    <Tip label={seenBy.map(names).join(", ")}>
                      <span className="flex items-center gap-1">
                        <span className="flex -space-x-1.5">{seenBy.slice(0, 5).map((u) => <Avatar key={u} name={names(u)} size={16} className="ring-2 ring-card" />)}</span>
                        Seen by {seenBy.length === conv.members.length - 1 ? "everyone" : seenBy.length}
                      </span>
                    </Tip>
                  )}
                </div>
              )}
              {!items.length && <div className="py-10 text-center text-[13px] text-muted-fg">No messages yet. Say hello!</div>}
            </>
          )}
        </div>

        {newBelow > 0 && (
          <button
            onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" })}
            className="absolute bottom-[96px] left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-[12.5px] font-medium text-primary-fg shadow-pop"
          >
            <ArrowDown className="h-3.5 w-3.5" /> {newBelow} new {newBelow === 1 ? "message" : "messages"}
          </button>
        )}

        <div className="h-5 shrink-0 px-5 text-[12px] text-muted-fg" aria-live="polite">
          {typing.length > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <TypingDots />
              {typing.length === 1 ? `${names(typing[0]!)} is typing…` : typing.length === 2 ? `${names(typing[0]!)} and ${names(typing[1]!)} are typing…` : "Several people are typing…"}
            </span>
          )}
        </div>

        {canPost ? (
          <Composer
            ref={composer}
            key={conv.id}
            conv={conv}
            people={people}
            myId={myId}
            title={title}
            replyTo={replyTo}
            editing={editing}
            names={names}
            onCancelReply={() => setReplyTo(null)}
            onCancelEdit={() => setEditing(null)}
            onEditLast={() => {
              const mine = [...items].reverse().find((m) => m.sender_id === myId && m.kind === "text" && !m.deleted_at && !m.pending);
              if (mine) setEditing(mine);
            }}
          />
        ) : (
          <div className="flex items-center gap-2 border-t border-border bg-card px-5 py-4 text-[13px] text-muted-fg">
            <Megaphone className="h-4 w-4" /> Only the channel's owners post here. You can react to posts.
          </div>
        )}
      </div>

      {panel && conv.kind !== "direct" && <GroupPanel conv={conv} people={people} onClose={() => setPanel(false)} onOpenProfile={onOpenProfile} />}

      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-primary/5 text-[14px] font-medium text-primary backdrop-blur-[1px]">
          Drop files to send to {title}
        </div>
      )}

      <Dialog
        open={!!confirmDelete}
        onOpenChange={(v) => !v && setConfirmDelete(null)}
        title="Delete this message?"
        description="It is removed for everyone in the conversation. This can't be undone."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button variant="danger" loading={del.isPending} onClick={() => confirmDelete && del.mutate(confirmDelete)}>Delete</Button>
          </>
        }
      >
        {confirmDelete && <div className="rounded-lg border border-border bg-subtle px-3 py-2 text-[13px]">{plainText(confirmDelete.body, names) || "(attachment)"}</div>}
      </Dialog>
    </div>
  );
}

function DirectSubtitle({ uid }: { uid: string }) {
  const p = usePresence(uid);
  if (!p) return <>Offline</>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <PresenceLabel p={p} />
      {p.message && <span className="truncate text-muted-fg">· {p.message_emoji} {p.message}</span>}
    </span>
  );
}

export function GroupAvatar({ conv, title, size }: { conv: Pick<Conversation, "kind">; title: string; size: number }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center justify-center rounded-xl text-white", conv.kind === "announcement" ? "bg-gradient-to-br from-orange-500 to-rose-500" : "bg-gradient-to-br from-indigo-500 to-violet-500")} style={{ width: size, height: size }}>
      {conv.kind === "announcement" ? <Megaphone style={{ width: size * 0.45, height: size * 0.45 }} /> : <span style={{ fontSize: size * 0.38 }} className="font-semibold">{title.slice(0, 1).toUpperCase()}</span>}
    </span>
  );
}

function ConversationStart({ conv, title, other }: { conv: Conversation; title: string; other: string | null }) {
  return (
    <div className="flex flex-col items-center px-4 pb-4 pt-8 text-center">
      {other ? <PresenceAvatar userId={other} name={title} size={56} /> : <GroupAvatar conv={conv} title={title} size={56} />}
      <div className="mt-2 text-[15px] font-semibold">{title}</div>
      <div className="mt-0.5 max-w-sm text-[12.5px] text-muted-fg">
        {conv.kind === "direct" ? `This is the start of your conversation with ${title}.` : conv.kind === "announcement" ? "Announcements from the team's leads." : `Group created ${dayLabel(conv.created_at).toLowerCase()}.`}
      </div>
    </div>
  );
}

function TypingDots() {
  return (
    <span className="inline-flex gap-0.5" aria-hidden>
      {[0, 1, 2].map((i) => <span key={i} className="h-1 w-1 animate-bounce rounded-full bg-muted-fg" style={{ animationDelay: `${i * 120}ms` }} />)}
    </span>
  );
}

// ---- message list ---------------------------------------------------------------

function MessageList(props: {
  items: Message[];
  conv: Conversation;
  myId: string;
  names: (id: string) => string;
  firstUnread: number | null;
  moderator: boolean;
  canPost: boolean;
  onReply: (m: Message) => void;
  onEdit: (m: Message) => void;
  onDelete: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onRetry: (m: Message) => void;
  onOpenProfile: (uid: string) => void;
  onCall: (ext: string) => void;
}) {
  const { items, names, myId, firstUnread } = props;
  const out: ReactNode[] = [];
  let prev: Message | null = null;
  let unreadShown = false;
  let lastDay = "";
  for (const m of items) {
    const day = dayLabel(m.created_at);
    if (day !== lastDay) {
      lastDay = day;
      out.push(
        <div key={`d-${m.id}`} className="sticky top-0 z-[1] my-3 flex justify-center" role="separator">
          <span className="rounded-full border border-border bg-card px-3 py-0.5 text-[11.5px] font-medium text-muted-fg shadow-sm">{day}</span>
        </div>,
      );
      prev = null;
    }
    if (!unreadShown && firstUnread !== null && !m.pending && m.seq >= firstUnread && m.sender_id !== myId && m.kind !== "system") {
      unreadShown = true;
      out.push(
        <div key={`u-${m.id}`} data-unread-divider className="my-2 flex items-center gap-2 text-[11.5px] font-semibold text-rose-500">
          <span className="h-px flex-1 bg-rose-500/40" /> New messages <span className="h-px flex-1 bg-rose-500/40" />
        </div>,
      );
      prev = null;
    }
    if (m.kind === "system") {
      out.push(<SystemLine key={m.id} m={m} names={names} myId={myId} />);
      prev = null;
      continue;
    }
    const grouped = !!prev && prev.sender_id === m.sender_id && prev.kind !== "system" && Date.parse(m.created_at) - Date.parse(prev.created_at) < 5 * 60_000 && !m.reply_to;
    out.push(<MessageRow key={m.client_id && m.pending ? `p-${m.client_id}` : m.id} m={m} grouped={grouped} {...props} />);
    prev = m;
  }
  return <div className="space-y-px">{out}</div>;
}

function SystemLine({ m, names, myId }: { m: Message; names: (id: string) => string; myId: string }) {
  const who = (id: string | null | undefined) => (!id ? "Someone" : id === myId ? "You" : names(id));
  const meta = m.meta as { action?: string; title?: string; topic?: string; user_ids?: string[]; user_id?: string };
  let text = "";
  switch (meta.action) {
    case "created": text = `${who(m.sender_id)} created “${meta.title}”`; break;
    case "members_added": text = `${who(m.sender_id)} added ${(meta.user_ids ?? []).map((u) => (u === myId ? "you" : names(u))).join(", ")}`; break;
    case "renamed": text = `${who(m.sender_id)} renamed the group to “${meta.title}”`; break;
    case "topic_changed": text = meta.topic ? `${who(m.sender_id)} set the topic: ${meta.topic}` : `${who(m.sender_id)} cleared the topic`; break;
    case "member_removed": text = `${who(m.sender_id)} removed ${meta.user_id === myId ? "you" : names(meta.user_id ?? "")}`; break;
    case "member_left": text = `${who(m.sender_id)} left`; break;
    default: text = "The conversation changed";
  }
  return <div className="my-2 text-center text-[12px] text-muted-fg">{text} · {clock(m.created_at)}</div>;
}

function MessageRow({
  m, grouped, conv, myId, names, moderator, canPost, onReply, onEdit, onDelete, onReact, onRetry, onOpenProfile, onCall,
}: Parameters<typeof MessageList>[0] & { m: Message; grouped: boolean }) {
  const mine = m.sender_id === myId;
  const deleted = !!m.deleted_at;
  const sender = m.sender_id ? names(m.sender_id) : "Former colleague";
  const mention = m.mentions.includes(myId) && !mine;
  const [hover, setHover] = useState(false);
  const canEdit = mine && m.kind === "text" && !deleted && !m.pending;
  const canDelete = !deleted && !m.pending && (mine || moderator);
  const c = useCollab()!;
  return (
    <div
      className={cn("group relative flex gap-3 rounded-lg px-2 py-0.5 hover:bg-card", !grouped && "mt-2.5 pt-1", mention && "bg-amber-50 hover:bg-amber-50/80 dark:bg-amber-400/5", m.pending === "failed" && "bg-rose-50 dark:bg-rose-500/5")}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
    >
      <div className="w-9 shrink-0">
        {!grouped ? (
          <button onClick={() => m.sender_id && onOpenProfile(m.sender_id)} aria-label={`${sender}'s profile`}>
            <PresenceAvatar userId={m.sender_id} name={sender} size={36} />
          </button>
        ) : (
          <span className="invisible block pt-1 text-right text-[10.5px] text-muted-fg group-hover:visible">{clock(m.created_at)}</span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <div className="flex items-baseline gap-2">
            <button className="text-[13.5px] font-semibold hover:underline" onClick={() => m.sender_id && onOpenProfile(m.sender_id)}>{mine ? `${sender} (you)` : sender}</button>
            <span className="text-[11.5px] text-muted-fg" title={new Date(m.created_at).toLocaleString()}>{clock(m.created_at)}</span>
          </div>
        )}
        {m.reply_to && (
          <div className="mb-1 mt-0.5 flex max-w-xl items-start gap-2 rounded-md border-l-[3px] border-primary/50 bg-muted/60 px-2 py-1 text-[12.5px]">
            <Reply className="mt-0.5 h-3 w-3 shrink-0 text-muted-fg" />
            <span className="min-w-0">
              <span className="font-medium">{m.reply_to.sender_id ? names(m.reply_to.sender_id) : "Someone"}</span>{" "}
              <span className="text-muted-fg">{m.reply_to.deleted ? "Message deleted" : plainText(m.reply_to.preview, names)}</span>
            </span>
          </div>
        )}
        {deleted ? (
          <div className="text-[13.5px] italic text-muted-fg">This message was deleted</div>
        ) : (
          <>
            {m.kind === "call" && <CallCard m={m} onCall={onCall} />}
            {m.body && (
              <div className="whitespace-pre-wrap break-words text-[14px] leading-[1.45]">
                <MessageText body={m.body} names={names} myId={myId} onMention={onOpenProfile} />
                {m.edited_at && <span className="ml-1 text-[11px] text-muted-fg" title={`Edited ${new Date(m.edited_at).toLocaleString()}`}>(edited)</span>}
              </div>
            )}
            {m.files.length > 0 && <Files files={m.files} tid={c.tid} cid={conv.id} />}
          </>
        )}
        {m.reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {m.reactions.map((r) => {
              const meToo = r.user_ids.includes(myId);
              return (
                <Tip key={r.emoji} label={r.user_ids.map((u) => (u === myId ? "You" : names(u))).join(", ")}>
                  <button
                    onClick={() => onReact(m, r.emoji)}
                    aria-pressed={meToo}
                    aria-label={`${r.emoji} ${r.user_ids.length}, ${meToo ? "remove your reaction" : "react"}`}
                    className={cn("inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[12.5px]", meToo ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-card hover:bg-muted")}
                  >
                    <span>{r.emoji}</span>
                    <span className="tabular text-[11.5px] font-medium">{r.user_ids.length}</span>
                  </button>
                </Tip>
              );
            })}
          </div>
        )}
        {m.pending === "sending" && <div className="text-[11px] text-muted-fg">Sending…</div>}
        {m.pending === "failed" && (
          <div className="text-[11.5px] text-danger">
            Not sent. <button className="font-medium underline" onClick={() => onRetry(m)}>Try again</button>
          </div>
        )}
      </div>
      {hover && !deleted && !m.pending && (
        <div className="absolute -top-3.5 right-2 z-[2] flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5 shadow-pop">
          {QUICK_REACTIONS.slice(0, 4).map((e) => (
            <button key={e} onClick={() => onReact(m, e)} className="flex h-7 w-7 items-center justify-center rounded-md text-[15px] hover:bg-muted" aria-label={`React ${e}`}>{e}</button>
          ))}
          <EmojiButton onPick={(e) => onReact(m, e)} label="More reactions" icon={<SmilePlus className="h-4 w-4" />} />
          {canPost && <IconAction label="Reply" onClick={() => onReply(m)}><Reply className="h-4 w-4" /></IconAction>}
          {canEdit && <IconAction label="Edit" onClick={() => onEdit(m)}><Pencil className="h-4 w-4" /></IconAction>}
          {m.body && <IconAction label="Copy text" onClick={() => { void navigator.clipboard?.writeText(plainText(m.body, names)); toast.success("Copied"); }}><Copy className="h-4 w-4" /></IconAction>}
          {canDelete && <IconAction label="Delete" onClick={() => onDelete(m)} danger><Trash2 className="h-4 w-4" /></IconAction>}
        </div>
      )}
    </div>
  );
}

function IconAction({ label, onClick, children, danger }: { label: string; onClick: () => void; children: ReactNode; danger?: boolean }) {
  return (
    <Tip label={label}>
      <button onClick={onClick} aria-label={label} className={cn("flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg", danger && "hover:text-danger")}>
        {children}
      </button>
    </Tip>
  );
}

function EmojiButton({ onPick, label, icon }: { onPick: (e: string) => void; label: string; icon: ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger aria-label={label} className="flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg">{icon}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={6} className="z-[60] grid w-[252px] grid-cols-7 gap-0.5 rounded-xl border border-border bg-card p-2 shadow-pop">
          {EMOJI_GRID.map((e) => (
            <Popover.Close key={e} onClick={() => onPick(e)} className="flex h-8 w-8 items-center justify-center rounded-md text-[18px] hover:bg-muted" aria-label={e}>{e}</Popover.Close>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CallCard({ m, onCall }: { m: Message; onCall: (ext: string) => void }) {
  const meta = m.meta as { number?: string; name?: string; direction?: string; queue?: string; duration_sec?: number };
  const Icon = meta.direction === "inbound" ? PhoneIncoming : meta.direction === "outbound" ? PhoneOutgoing : PhoneCall;
  return (
    <div className="my-1 flex max-w-md items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-sm">
      <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600"><Icon className="h-[18px] w-[18px]" /></span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-semibold">{meta.name || meta.number || "Call"}</div>
        <div className="truncate text-[12px] text-muted-fg">
          {[meta.name && meta.number, meta.direction && `${meta.direction[0]!.toUpperCase()}${meta.direction.slice(1)} call`, meta.queue, meta.duration_sec ? `${Math.floor(meta.duration_sec / 60)}m ${meta.duration_sec % 60}s` : null].filter(Boolean).join(" · ")}
        </div>
      </div>
      {meta.number && <Button size="sm" variant="secondary" onClick={() => onCall(meta.number!)}><Phone className="h-3.5 w-3.5" /> Call</Button>}
    </div>
  );
}

function Files({ files, tid, cid }: { files: FileRef[]; tid: string; cid: string }) {
  const images = files.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.content_type));
  const others = files.filter((f) => !images.includes(f));
  return (
    <div className="mt-1 space-y-1.5">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {images.map((f) => {
            const w = f.width && f.height ? Math.min(320, f.width) : 240;
            const h = f.width && f.height ? Math.round((w / f.width) * f.height) : undefined;
            return (
              <a key={f.id} href={fileUrl(tid, cid, f.id)} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-lg border border-border bg-muted" title={f.filename}>
                <img src={fileUrl(tid, cid, f.id)} alt={f.filename} loading="lazy" style={{ width: w, height: h && h > 320 ? 320 : h, objectFit: "cover" }} />
              </a>
            );
          })}
        </div>
      )}
      {others.map((f) => (
        <a key={f.id} href={fileUrl(tid, cid, f.id, true)} className="flex max-w-sm items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 hover:bg-muted" download={f.filename}>
          <FileText className="h-5 w-5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium">{f.filename}</span>
            <span className="block text-[11.5px] text-muted-fg">{fileSize(f.size)}</span>
          </span>
          <Download className="h-4 w-4 text-muted-fg" />
        </a>
      ))}
    </div>
  );
}

// ---- composer -------------------------------------------------------------------

export interface ComposerHandle { focus: () => void; addFiles: (f: File[]) => void; retry: (m: Message) => void }

interface Upload { key: string; file: File; preview: string | null; ref: FileRef | null; error: string | null }

const Composer = forwardRef<ComposerHandle, {
  conv: Conversation;
  people: Map<string, Person>;
  myId: string;
  title: string;
  replyTo: Message | null;
  editing: Message | null;
  names: (id: string) => string;
  onCancelReply: () => void;
  onCancelEdit: () => void;
  onEditLast: () => void;
}>(function Composer({ conv, people, myId, title, replyTo, editing, names, onCancelReply, onCancelEdit, onEditLast }, ref) {
  const c = useCollab()!;
  const tid = c.tid;
  const qc = useQueryClient();
  const key = collabKey(tid, "messages", conv.id);
  const [text, setText] = useState(() => drafts.get(conv.id) ?? "");
  const picked = useRef(new Map<string, string>());
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [mention, setMention] = useState<{ q: string; start: number; index: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    drafts.set(conv.id, text);
  }, [text, conv.id]);

  // Editing loads the message into the box.
  const beforeEdit = useRef<string | null>(null);
  useEffect(() => {
    if (editing) {
      beforeEdit.current = text;
      const d = decodeMentions(editing.body, names);
      picked.current = d.picked;
      setText(d.text);
      setTimeout(() => {
        area.current?.focus();
        area.current?.setSelectionRange(d.text.length, d.text.length);
      });
    } else if (beforeEdit.current !== null) {
      setText(beforeEdit.current);
      beforeEdit.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.id]);

  // Grow with the text, up to about eight lines.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [text]);

  const members = useMemo(
    () => conv.members.map((m) => people.get(m.user_id)).filter((p): p is Person => !!p && p.user_id !== myId),
    [conv.members, people, myId],
  );
  const matches = useMemo(() => {
    if (!mention) return [];
    const q = mention.q.toLowerCase();
    return members.filter((p) => p.display_name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) || p.display_name.toLowerCase().startsWith(q)).slice(0, 6);
  }, [mention, members]);

  const addFiles = useCallback(
    (files: File[]) => {
      for (const file of files.slice(0, 10)) {
        if (file.size > 10 * 1024 * 1024) {
          toast.error(`${file.name} is larger than 10 MB`);
          continue;
        }
        const k = crypto.randomUUID();
        const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
        setUploads((u) => [...u, { key: k, file, preview, ref: null, error: null }]);
        uploadFile(tid, conv.id, file)
          .then((r) => setUploads((u) => u.map((x) => (x.key === k ? { ...x, ref: r } : x))))
          .catch((e: Error) => setUploads((u) => u.map((x) => (x.key === k ? { ...x, error: e.message } : x))));
      }
    },
    [tid, conv.id],
  );

  const send = useCallback(
    async (body: string, fileIds: string[], clientId: string, reply: Message | null) => {
      const optimistic: Message = {
        id: `pending-${clientId}`, conversation_id: conv.id, seq: Number.MAX_SAFE_INTEGER, sender_id: myId, kind: "text", body, reply_to: reply ? { id: reply.id, sender_id: reply.sender_id, preview: reply.body.slice(0, 160), deleted: false } : null,
        mentions: [], meta: {}, client_id: clientId, files: [], reactions: [], created_at: new Date().toISOString(), edited_at: null, deleted_at: null, pending: "sending",
      };
      qc.setQueryData<MessagePage>(key, (old) => (old ? { ...old, items: [...old.items.filter((m) => m.client_id !== clientId), optimistic] } : { items: [optimistic], has_more: false }));
      try {
        const m = await collab<Message>(tid, `conversations/${conv.id}/messages`, { method: "POST", body: { body, client_id: clientId, ...(fileIds.length ? { file_ids: fileIds } : {}), ...(reply ? { reply_to: reply.id } : {}) } });
        qc.setQueryData<MessagePage>(key, (old) => {
          if (!old) return old;
          const items = old.items.filter((x) => x.client_id !== clientId && x.id !== m.id);
          items.push(m);
          items.sort((a, b) => (a.pending ? 1 : 0) - (b.pending ? 1 : 0) || a.seq - b.seq);
          return { ...old, items };
        });
      } catch (e) {
        qc.setQueryData<MessagePage>(key, (old) => (old ? { ...old, items: old.items.map((x) => (x.client_id === clientId ? { ...x, pending: "failed" as const, meta: { _files: fileIds, _reply: reply?.id ?? null } } : x)) } : old));
        toast.error(errorText(e));
      }
    },
    [conv.id, key, myId, qc, tid],
  );

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    addFiles,
    retry: (m) => {
      const meta = m.meta as { _files?: string[]; _reply?: string | null };
      void send(m.body, meta._files ?? [], m.client_id ?? crypto.randomUUID(), null);
    },
  }), [addFiles, send]);

  const submit = async () => {
    const raw = text.trim();
    const body = encodeMentions(raw, picked.current);
    if (editing) {
      if (!raw) return;
      setSaving(true);
      try {
        await collab(tid, `conversations/${conv.id}/messages/${editing.id}`, { method: "PATCH", body: { body } });
        beforeEdit.current = "";
        onCancelEdit();
        setText("");
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        setSaving(false);
      }
      return;
    }
    if (uploads.some((u) => !u.ref && !u.error)) {
      toast.message("Wait for the files to finish uploading");
      return;
    }
    const fileIds = uploads.filter((u) => u.ref).map((u) => u.ref!.id);
    if (!raw && !fileIds.length) return;
    const reply = replyTo;
    setText("");
    picked.current = new Map();
    uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview));
    setUploads([]);
    onCancelReply();
    drafts.delete(conv.id);
    await send(body, fileIds, crypto.randomUUID(), reply);
  };

  const pickMention = (p: Person) => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(area.current?.selectionStart ?? text.length);
    const ins = `@${p.display_name} `;
    picked.current.set(p.display_name, p.user_id);
    const next = before + ins + after;
    setText(next);
    setMention(null);
    setTimeout(() => {
      const pos = (before + ins).length;
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  const onChange = (v: string, caret: number) => {
    setText(v);
    const upto = v.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(upto);
    setMention(m ? { q: m[2]!, start: caret - m[2]!.length - 1, index: 0 } : null);
    if (v && Date.now() - lastTyping.current > 3000 && !editing) {
      lastTyping.current = Date.now();
      void collab(tid, `conversations/${conv.id}/typing`, { method: "POST" }).catch(() => {});
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, index: (mention.index + d + matches.length) % matches.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(matches[mention.index]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
      return;
    }
    if (e.key === "Escape") {
      if (editing) onCancelEdit();
      else if (replyTo) onCancelReply();
      return;
    }
    if (e.key === "ArrowUp" && !text && !editing) {
      e.preventDefault();
      onEditLast();
    }
  };

  return (
    <div className="shrink-0 border-t border-border bg-card px-4 pb-4 pt-2">
      {(replyTo || editing) && (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-muted/70 px-3 py-1.5 text-[12.5px]">
          {editing ? <Pencil className="h-3.5 w-3.5 text-primary" /> : <Reply className="h-3.5 w-3.5 text-primary" />}
          <span className="min-w-0 flex-1 truncate">
            {editing ? (
              <span className="font-medium">Editing your message</span>
            ) : (
              <>
                Replying to <span className="font-medium">{replyTo!.sender_id ? names(replyTo!.sender_id) : "Someone"}</span>
                <span className="text-muted-fg"> · {plainText(replyTo!.body, names).slice(0, 80) || "attachment"}</span>
              </>
            )}
          </span>
          <span className="text-[11px] text-muted-fg">Esc to cancel</span>
          <button onClick={editing ? onCancelEdit : onCancelReply} aria-label="Cancel" className="rounded p-0.5 hover:bg-muted"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}
      {uploads.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {uploads.map((u) => (
            <div key={u.key} className={cn("relative flex items-center gap-2 rounded-lg border bg-subtle py-1 pl-1 pr-7 text-[12px]", u.error ? "border-danger/50" : "border-border")}>
              {u.preview ? <img src={u.preview} alt="" className="h-9 w-9 rounded object-cover" /> : <span className="flex h-9 w-9 items-center justify-center rounded bg-card"><FileText className="h-4 w-4 text-primary" /></span>}
              <span className="max-w-[160px]">
                <span className="block truncate font-medium">{u.file.name}</span>
                <span className={cn("block", u.error ? "text-danger" : "text-muted-fg")}>{u.error ?? (u.ref ? fileSize(u.file.size) : "Uploading…")}</span>
              </span>
              {!u.ref && !u.error && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-fg" />}
              <button
                className="absolute right-1 top-1 rounded p-0.5 text-muted-fg hover:bg-muted hover:text-fg"
                aria-label={`Remove ${u.file.name}`}
                onClick={() => {
                  if (u.preview) URL.revokeObjectURL(u.preview);
                  setUploads((x) => x.filter((y) => y.key !== u.key));
                }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="relative flex items-end gap-1.5 rounded-xl border border-input bg-card px-2 py-1.5 shadow-sm focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15">
        {!editing && (
          <>
            <Tip label="Attach files (or paste, or drag here)">
              <button onClick={() => fileInput.current?.click()} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-fg hover:bg-muted hover:text-fg" aria-label="Attach files">
                <Paperclip className="h-[18px] w-[18px]" />
              </button>
            </Tip>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                addFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </>
        )}
        <textarea
          ref={area}
          rows={1}
          value={text}
          onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length && !editing) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          placeholder={editing ? "Edit your message" : `Message ${title}`}
          aria-label={editing ? "Edit message" : `Message ${title}`}
          className="max-h-[200px] min-h-[32px] flex-1 resize-none bg-transparent px-1 py-1.5 text-[14px] leading-[1.45] outline-none placeholder:text-muted-fg/70"
          maxLength={8000}
        />
        <EmojiButton
          label="Insert emoji"
          icon={<Smile className="h-[18px] w-[18px]" />}
          onPick={(e) => {
            const el = area.current;
            const pos = el?.selectionStart ?? text.length;
            setText(text.slice(0, pos) + e + text.slice(pos));
            setTimeout(() => {
              el?.focus();
              el?.setSelectionRange(pos + e.length, pos + e.length);
            });
          }}
        />
        <Button size="iconSm" className="shrink-0 rounded-lg" onClick={() => void submit()} loading={saving} disabled={!text.trim() && !uploads.some((u) => u.ref)} aria-label={editing ? "Save edit" : "Send"}>
          {!saving && (editing ? <Pencil className="h-4 w-4" /> : <Send className="h-4 w-4" />)}
        </Button>
        {mention && matches.length > 0 && (
          <ul className="absolute bottom-full left-0 z-30 mb-2 w-72 rounded-xl border border-border bg-card p-1 shadow-pop" role="listbox" aria-label="Mention someone">
            {matches.map((p, i) => (
              <li key={p.user_id}>
                <button
                  role="option"
                  aria-selected={i === mention.index}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(p);
                  }}
                  className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px]", i === mention.index && "bg-muted")}
                >
                  <PresenceAvatar userId={p.user_id} name={p.display_name} size={24} />
                  <span className="min-w-0 flex-1 truncate font-medium">{p.display_name}</span>
                  <span className="text-[11.5px] text-muted-fg">{p.presence ? presenceText(p.presence).slice(0, 24) : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="mt-1 hidden truncate px-1 text-[11px] text-muted-fg sm:block">
        <b>Enter</b> to send · <b>Shift+Enter</b> new line · <b>@</b> to mention · <b>↑</b> to edit your last message<span className="hidden xl:inline"> · **bold** _italic_ `code`</span>
      </div>
    </div>
  );
});

// ---- group details panel ------------------------------------------------------------

function GroupPanel({ conv, people, onClose, onOpenProfile }: { conv: Conversation; people: Map<string, Person>; onClose: () => void; onOpenProfile: (uid: string) => void }) {
  const c = useCollab()!;
  const qc = useQueryClient();
  const tid = c.tid;
  const owner = conv.me.role === "owner";
  const canEditInfo = conv.kind === "group" || owner;
  const canAdd = conv.kind === "group" || owner;
  const [title, setTitle] = useState(conv.title ?? "");
  const [topic, setTopic] = useState(conv.topic ?? "");
  const [adding, setAdding] = useState(false);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    setTitle(conv.title ?? "");
    setTopic(conv.topic ?? "");
  }, [conv.title, conv.topic]);
  const refresh = () => qc.invalidateQueries({ queryKey: collabKey(tid, "conversations") });
  const save = useMutation({
    mutationFn: () => collab(tid, `conversations/${conv.id}`, { method: "PATCH", body: { ...(title.trim() !== conv.title ? { title: title.trim() } : {}), ...(topic.trim() !== (conv.topic ?? "") ? { topic: topic.trim() } : {}) } }),
    onSuccess: () => {
      void refresh();
      toast.success("Saved");
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const add = useMutation({
    mutationFn: (ids: string[]) => collab(tid, `conversations/${conv.id}/members`, { method: "POST", body: { user_ids: ids } }),
    onSuccess: () => {
      setAdding(false);
      void refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (uid: string) => collab(tid, `conversations/${conv.id}/members/${uid}`, { method: "DELETE" }),
    onSuccess: (_d, uid) => {
      void refresh();
      if (uid === c.myId) window.dispatchEvent(new CustomEvent("zc:open-chat", { detail: { conversation_id: null } }));
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const setRole = useMutation({
    mutationFn: (v: { uid: string; role: "owner" | "member" }) => collab(tid, `conversations/${conv.id}/members/${v.uid}`, { method: "PATCH", body: { role: v.role } }),
    onSuccess: () => void refresh(),
    onError: (e) => toast.error(errorText(e)),
  });
  const dirty = title.trim() !== (conv.title ?? "") || topic.trim() !== (conv.topic ?? "");

  return (
    <aside className="hidden w-[300px] shrink-0 flex-col border-l border-border bg-card lg:flex" aria-label="Conversation details">
      <div className="flex h-[60px] items-center justify-between border-b border-border px-4">
        <span className="text-[14px] font-semibold">Details</span>
        <button onClick={onClose} className="rounded-md p-1 text-muted-fg hover:bg-muted" aria-label="Close details"><X className="h-4 w-4" /></button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-4 scroll-thin">
        <div className="space-y-2">
          <label className="block text-[12px] font-medium text-muted-fg" htmlFor="g-title">Name</label>
          <Input id="g-title" value={title} maxLength={80} disabled={!canEditInfo} onChange={(e) => setTitle(e.target.value)} />
          <label className="block text-[12px] font-medium text-muted-fg" htmlFor="g-topic">Topic</label>
          <Input id="g-topic" value={topic} maxLength={250} disabled={!canEditInfo} placeholder="What's this group about?" onChange={(e) => setTopic(e.target.value)} />
          {dirty && <Button size="sm" loading={save.isPending} disabled={!title.trim()} onClick={() => save.mutate()}>Save changes</Button>}
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-muted-fg"><Users className="h-3.5 w-3.5" /> {conv.members.length} members</span>
            {canAdd && <Button size="sm" variant="ghost" onClick={() => setAdding(true)}><UserPlus className="h-3.5 w-3.5" /> Add</Button>}
          </div>
          <ul className="space-y-0.5">
            {conv.members.map((m) => {
              const p = people.get(m.user_id);
              const name = p?.display_name ?? "Former colleague";
              return (
                <li key={m.user_id} className="group flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-muted">
                  <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => onOpenProfile(m.user_id)}>
                    <PresenceAvatar userId={m.user_id} name={name} size={28} />
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium">{name}{m.user_id === c.myId && " (you)"}</span>
                      <PresenceLabel p={p?.presence} userId={m.user_id} className="text-[11.5px]" />
                    </span>
                  </button>
                  {m.role === "owner" && <span className="rounded bg-primary/10 px-1.5 text-[10.5px] font-medium text-primary">Owner</span>}
                  {owner && m.user_id !== c.myId && (
                    <span className="hidden gap-0.5 group-hover:flex">
                      <Tip label={m.role === "owner" ? "Make member" : "Make owner"}>
                        <button className="rounded p-1 text-muted-fg hover:bg-card hover:text-fg" aria-label={m.role === "owner" ? `Make ${name} a member` : `Make ${name} an owner`} onClick={() => setRole.mutate({ uid: m.user_id, role: m.role === "owner" ? "member" : "owner" })}>
                          <Users className="h-3.5 w-3.5" />
                        </button>
                      </Tip>
                      <Tip label="Remove">
                        <button className="rounded p-1 text-muted-fg hover:bg-card hover:text-danger" aria-label={`Remove ${name}`} onClick={() => remove.mutate(m.user_id)}>
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </Tip>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        <Button variant="outlineDanger" size="sm" className="w-full" onClick={() => setLeaving(true)}>Leave {conv.kind === "announcement" ? "channel" : "group"}</Button>
      </div>
      <PeoplePicker
        open={adding}
        onOpenChange={setAdding}
        people={[...people.values()]}
        exclude={conv.members.map((m) => m.user_id)}
        mode="add"
        busy={add.isPending}
        onDone={(v) => add.mutate(v.user_ids)}
      />
      <Dialog
        open={leaving}
        onOpenChange={setLeaving}
        title={`Leave “${conv.title}”?`}
        description="You stop getting its messages. A member can add you back."
        footer={
          <>
            <Button variant="secondary" onClick={() => setLeaving(false)}>Cancel</Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(c.myId, { onSuccess: () => setLeaving(false) })}>Leave</Button>
          </>
        }
      />
    </aside>
  );
}
