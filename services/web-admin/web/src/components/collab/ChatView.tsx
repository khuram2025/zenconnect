import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowDown, ArrowLeft, Bell, BellOff, Eye, Info, Loader2, Megaphone, MoreHorizontal, Phone, Pin, PinOff, Reply, Users, Video, X, UserPlus, XCircle,
} from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import {
  collab, collabKey, conversationTitle, otherMember, plainText, useCollab, usePresence, useTyping,
  type Conversation, type Message, type MessagePage, type Person, type SharedFile,
} from "@/lib/collab";
import { PresenceAvatar, PresenceLabel } from "./presence";
import { MessageText, clock, dayLabel } from "./text";
import { PeoplePicker } from "./PeoplePicker";
import { Composer, type ComposerHandle } from "./Composer";
import { Attachments, CallCard, FilesTable, HeaderTab, MeetingCard, MessageActions, PriorityFlag, Reactions, SystemLine, TypingDots } from "./bits";
import { useConversationCalls } from "./calls";

/**
 * A chat (direct, group or announcement channel) in the style of workplace chat apps: a header with the
 * person's presence or the group's members, Chat and Files tabs, call, video and Meet now buttons; your
 * messages on the right, others' on the left with their name and photo; quoted replies, reactions,
 * importance flags, call and meeting cards; and the rich composer.
 */
export function ChatView({
  conv, people, onBack, onOpenProfile, isSupervisor, saved, onSave,
}: {
  conv: Conversation;
  people: Map<string, Person>;
  onBack?: () => void;
  onOpenProfile: (uid: string) => void;
  isSupervisor: boolean;
  saved: Set<string>;
  onSave: (m: Message, on: boolean) => void;
}) {
  const c = useCollab()!;
  const tid = c.tid;
  const myId = c.myId;
  const qc = useQueryClient();
  const key = collabKey(tid, "messages", conv.id);
  const names = useCallback((id: string) => people.get(id)?.display_name ?? "Former colleague", [people]);
  const title = conversationTitle(conv, myId, people);
  const other = otherMember(conv, myId);
  const canPost = conv.kind !== "announcement" || conv.me.role === "owner";
  const moderator = conv.kind !== "direct" && (conv.me.role === "owner" || isSupervisor);
  const [tab, setTab] = useState<"chat" | "files">("chat");
  const [panel, setPanel] = useState(false);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Message | null>(null);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const calls = useConversationCalls(conv, people, title);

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
  const files = useQuery({
    queryKey: collabKey(tid, "files", conv.id),
    queryFn: () => collab<{ items: SharedFile[] }>(tid, `conversations/${conv.id}/files`).then((r) => r.items),
    enabled: tab === "files",
    staleTime: 15_000,
  });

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
    setTab("chat");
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
  }, [items, atBottom, myId, tab]);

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
      if (!atBottom || tab !== "chat" || document.visibilityState !== "visible" || !document.hasFocus()) return;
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
  }, [atBottom, lastSeq, conv.me.last_read_seq, conv.id, tid, tab]);

  // ---- actions ----
  const patchMe = useMutation({
    mutationFn: (body: { muted?: boolean; pinned?: boolean; hidden?: boolean }) => collab<Conversation>(tid, `conversations/${conv.id}/me`, { method: "PATCH", body }),
    onSuccess: (_d, v) => {
      void qc.invalidateQueries({ queryKey: collabKey(tid, "conversations") });
      if (v.hidden) onBack?.();
    },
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

  // Drag and drop files anywhere on the chat.
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!canPost) return;
    const dropped = [...e.dataTransfer.files];
    if (dropped.length) {
      setTab("chat");
      composer.current?.addFiles(dropped);
    }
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
        <div className="shrink-0 border-b border-border bg-card px-4">
          <div className="flex h-[58px] items-center gap-3">
            {onBack && (
              <button onClick={onBack} className="-ml-1 rounded-md p-1.5 text-muted-fg hover:bg-muted md:hidden" aria-label="Back to chats">
                <ArrowLeft className="h-5 w-5" />
              </button>
            )}
            <button className="flex min-w-0 items-center gap-3 text-left" onClick={() => (other ? onOpenProfile(other) : setPanel(true))}>
              {other ? <PresenceAvatar userId={other} name={title} size={36} /> : <GroupAvatar conv={conv} title={title} size={36} />}
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 truncate text-[15px] font-semibold" data-testid="chat-title">
                  {title}
                  {conv.me.muted && <BellOff className="h-3.5 w-3.5 text-muted-fg" aria-label="Muted" />}
                </span>
                <span className="block truncate text-[12px] text-muted-fg">
                  {other ? <DirectSubtitle uid={other} /> : `${conv.members.length} people${conv.topic ? ` · ${conv.topic}` : ""}`}
                </span>
              </span>
            </button>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {calls.video && (
                <Tip label="Video call" side="bottom">
                  <Button variant="ghost" size="icon" onClick={calls.video} aria-label={`Video call ${title}`} data-testid="chat-video">
                    <Video className="h-[18px] w-[18px]" />
                  </Button>
                </Tip>
              )}
              {calls.audio && (
                <Tip label={calls.audioLabel!} side="bottom">
                  <Button variant="ghost" size="icon" onClick={calls.audio} aria-label={`Call ${title}`} data-testid="chat-call">
                    <Phone className="h-[18px] w-[18px]" />
                  </Button>
                </Tip>
              )}
              {calls.meet && (
                <Button variant="secondary" size="sm" onClick={calls.meet} className="hidden sm:inline-flex" data-testid="chat-meet">
                  <Video className="h-4 w-4" /> Meet now
                </Button>
              )}
              {conv.kind !== "direct" && (
                <Tip label="People and details" side="bottom">
                  <Button variant={panel ? "subtle" : "ghost"} size="sm" onClick={() => setPanel((v) => !v)} aria-pressed={panel} aria-label={`People and details, ${conv.members.length} people`}>
                    <Users className="h-4 w-4" /><span className="tabular">{conv.members.length}</span>
                  </Button>
                </Tip>
              )}
              <Menu>
                <MenuTrigger aria-label="More options" className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-fg hover:bg-muted hover:text-fg">
                  <MoreHorizontal className="h-[18px] w-[18px]" />
                </MenuTrigger>
                <MenuContent>
                  {calls.meet && <MenuItem icon={<Video />} onSelect={calls.meet}>Meet now</MenuItem>}
                  <MenuItem icon={conv.me.pinned ? <PinOff /> : <Pin />} onSelect={() => patchMe.mutate({ pinned: !conv.me.pinned })}>{conv.me.pinned ? "Unpin" : "Pin to top"}</MenuItem>
                  <MenuItem icon={conv.me.muted ? <Bell /> : <BellOff />} onSelect={() => patchMe.mutate({ muted: !conv.me.muted })}>{conv.me.muted ? "Unmute" : "Mute notifications"}</MenuItem>
                  {conv.kind !== "direct" && <MenuItem icon={<Info />} onSelect={() => setPanel(true)}>People and details</MenuItem>}
                  {conv.kind === "direct" && (
                    <>
                      <MenuSeparator />
                      <MenuItem icon={<XCircle />} onSelect={() => patchMe.mutate({ hidden: true })}>Close chat</MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            </div>
          </div>
          <div className="-mt-1 flex gap-5" role="tablist" aria-label="Chat views">
            <HeaderTab active={tab === "chat"} onClick={() => setTab("chat")}>Chat</HeaderTab>
            <HeaderTab active={tab === "files"} onClick={() => setTab("files")}>Files</HeaderTab>
          </div>
        </div>

        {tab === "files" ? (
          <div className="min-h-0 flex-1 overflow-y-auto bg-subtle scroll-thin" role="tabpanel" aria-label="Files">
            <FilesTable files={files.data} loading={files.isLoading} tid={tid} cid={conv.id} names={names} />
          </div>
        ) : (
          <>
            {/* Messages */}
            <div ref={scroller} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto bg-subtle px-3 py-3 scroll-thin sm:px-6" role="log" aria-live="polite" aria-label={`Messages with ${title}`} tabIndex={0}>
              {isLoading && <div className="flex h-full items-center justify-center text-muted-fg"><Loader2 className="h-5 w-5 animate-spin" /></div>}
              {isError && (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-muted-fg">
                  Couldn't load messages.
                  <Button size="sm" variant="secondary" onClick={() => refetch()}>Try again</Button>
                </div>
              )}
              {!isLoading && !isError && (
                <div className="mx-auto max-w-[980px]">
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
                    saved={saved}
                    onSave={onSave}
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
                    onCall={calls.dial}
                  />
                  {myLast && seenBy.length > 0 && (
                    <div className="mt-1 flex items-center justify-end gap-1 pr-1 text-[11.5px] text-muted-fg" data-testid="seen-by">
                      {conv.kind === "direct" ? (
                        <span className="inline-flex items-center gap-1"><Eye className="h-3.5 w-3.5" /> Seen</span>
                      ) : (
                        <Tip label={seenBy.map(names).join(", ")}>
                          <span className="flex items-center gap-1">
                            <span className="flex -space-x-1.5">{seenBy.slice(0, 5).map((u) => <Avatar key={u} name={names(u)} size={16} className="ring-2 ring-subtle" />)}</span>
                            Seen by {seenBy.length === conv.members.length - 1 ? "everyone" : seenBy.length}
                          </span>
                        </Tip>
                      )}
                    </div>
                  )}
                  {!items.length && <div className="py-10 text-center text-[13px] text-muted-fg">No messages yet. Say hello!</div>}
                </div>
              )}
            </div>

            {newBelow > 0 && (
              <button
                onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" })}
                className="absolute bottom-[120px] left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-[12.5px] font-medium text-primary-fg shadow-pop"
              >
                <ArrowDown className="h-3.5 w-3.5" /> {newBelow} new {newBelow === 1 ? "message" : "messages"}
              </button>
            )}

            <div className="h-5 shrink-0 bg-subtle px-6 text-[12px] text-muted-fg" aria-live="polite">
              {typing.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <TypingDots />
                  {typing.length === 1 ? `${names(typing[0]!)} is typing…` : typing.length === 2 ? `${names(typing[0]!)} and ${names(typing[1]!)} are typing…` : "Several people are typing…"}
                </span>
              )}
            </div>

            {canPost ? (
              <div className="bg-subtle">
                <div className="mx-auto max-w-[1028px]">
                  <Composer
                    ref={composer}
                    key={conv.id}
                    mode="chat"
                    conv={conv}
                    people={people}
                    myId={myId}
                    placeholder={conv.kind === "direct" ? `Message ${title}` : `Message ${title}`}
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
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 border-t border-border bg-card px-5 py-4 text-[13px] text-muted-fg">
                <Megaphone className="h-4 w-4" /> Only the channel's owners post here. You can react to posts.
              </div>
            )}
          </>
        )}
      </div>

      {panel && conv.kind !== "direct" && <GroupPanel conv={conv} people={people} onClose={() => setPanel(false)} onOpenProfile={onOpenProfile} />}

      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-primary/5 text-[14px] font-medium text-primary backdrop-blur-[1px]">
          Drop files to send to {title}
        </div>
      )}

      <DeleteDialog m={confirmDelete} names={names} busy={del.isPending} onCancel={() => setConfirmDelete(null)} onConfirm={(m) => del.mutate(m)} />
    </div>
  );
}

export function DeleteDialog({ m, names, busy, onCancel, onConfirm }: { m: Message | null; names: (id: string) => string; busy: boolean; onCancel: () => void; onConfirm: (m: Message) => void }) {
  return (
    <Dialog
      open={!!m}
      onOpenChange={(v) => !v && onCancel()}
      title="Delete this message?"
      description="It is removed for everyone in the conversation. This can't be undone."
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="danger" loading={busy} onClick={() => m && onConfirm(m)}>Delete</Button>
        </>
      }
    >
      {m && <div className="rounded-lg border border-border bg-subtle px-3 py-2 text-[13px]">{plainText(m.body, names) || "(attachment)"}</div>}
    </Dialog>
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
    <span className={cn("inline-flex shrink-0 items-center justify-center rounded-full text-white", conv.kind === "announcement" ? "bg-gradient-to-br from-orange-500 to-rose-500" : "bg-gradient-to-br from-indigo-500 to-violet-500")} style={{ width: size, height: size }}>
      {conv.kind === "announcement" ? <Megaphone style={{ width: size * 0.45, height: size * 0.45 }} /> : <Users style={{ width: size * 0.45, height: size * 0.45 }} />}
    </span>
  );
}

function ConversationStart({ conv, title, other }: { conv: Conversation; title: string; other: string | null }) {
  return (
    <div className="flex flex-col items-center px-4 pb-4 pt-8 text-center">
      {other ? <PresenceAvatar userId={other} name={title} size={64} /> : <GroupAvatar conv={conv} title={title} size={64} />}
      <div className="mt-2 text-[15px] font-semibold">{title}</div>
      <div className="mt-0.5 max-w-sm text-[12.5px] text-muted-fg">
        {conv.kind === "direct" ? `This is the start of your conversation with ${title}.` : conv.kind === "announcement" ? "Announcements from the team's leads." : `Group created ${dayLabel(conv.created_at).toLowerCase()}.`}
      </div>
    </div>
  );
}

// ---- message list ---------------------------------------------------------------

interface ListProps {
  items: Message[];
  conv: Conversation;
  myId: string;
  names: (id: string) => string;
  firstUnread: number | null;
  moderator: boolean;
  canPost: boolean;
  saved: Set<string>;
  onSave: (m: Message, on: boolean) => void;
  onReply: (m: Message) => void;
  onEdit: (m: Message) => void;
  onDelete: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onRetry: (m: Message) => void;
  onOpenProfile: (uid: string) => void;
  onCall: (ext: string) => void;
}

function MessageList(props: ListProps) {
  const { items, names, myId, firstUnread, conv } = props;
  const out: ReactNode[] = [];
  let prev: Message | null = null;
  let unreadShown = false;
  let lastDay = "";
  for (const m of items) {
    const day = dayLabel(m.created_at);
    if (day !== lastDay) {
      lastDay = day;
      out.push(
        <div key={`d-${m.id}`} className="sticky top-0 z-[2] my-3 flex justify-center" role="separator">
          <span className="rounded-full border border-border bg-card px-3 py-0.5 text-[11.5px] font-medium text-muted-fg shadow-sm">{day}</span>
        </div>,
      );
      prev = null;
    }
    if (!unreadShown && firstUnread !== null && !m.pending && m.seq >= firstUnread && m.sender_id !== myId && m.kind !== "system") {
      unreadShown = true;
      out.push(
        <div key={`u-${m.id}`} data-unread-divider className="my-2 flex items-center gap-2 text-[11.5px] font-semibold text-rose-600 dark:text-rose-300">
          <span className="h-px flex-1 bg-rose-500/40" /> New messages <span className="h-px flex-1 bg-rose-500/40" />
        </div>,
      );
      prev = null;
    }
    if (m.kind === "system") {
      out.push(<SystemLine key={m.id} m={m} names={names} myId={myId} conv={conv} />);
      prev = null;
      continue;
    }
    const grouped = !!prev && prev.sender_id === m.sender_id && prev.kind !== "system" && Date.parse(m.created_at) - Date.parse(prev.created_at) < 5 * 60_000 && !m.reply_to && (m.priority ?? "normal") === "normal";
    out.push(<Bubble key={m.client_id && m.pending ? `p-${m.client_id}` : m.id} m={m} grouped={grouped} {...props} />);
    prev = m;
  }
  return <div>{out}</div>;
}

function Bubble({
  m, grouped, conv, myId, names, moderator, canPost, saved, onSave, onReply, onEdit, onDelete, onReact, onRetry, onOpenProfile, onCall,
}: ListProps & { m: Message; grouped: boolean }) {
  const mine = m.sender_id === myId;
  const deleted = !!m.deleted_at;
  const sender = m.sender_id ? names(m.sender_id) : "Former colleague";
  const mention = m.mentions.includes(myId) && !mine;
  const canEdit = mine && m.kind === "text" && !deleted && !m.pending;
  const canDelete = !deleted && !m.pending && (mine || moderator);
  const c = useCollab()!;
  const card = m.kind === "call" || m.kind === "meeting";
  const prio = m.priority ?? "normal";
  return (
    <div className={cn("group/msg relative flex gap-2.5", mine ? "justify-end" : "justify-start", grouped ? "mt-0.5" : "mt-3")} data-testid="chat-message" data-mine={mine || undefined}>
      {!mine && (
        <div className="w-8 shrink-0 pt-5">
          {!grouped && (
            <button onClick={() => m.sender_id && onOpenProfile(m.sender_id)} tabIndex={-1} aria-hidden="true">
              <PresenceAvatar userId={m.sender_id} name={sender} size={32} />
            </button>
          )}
        </div>
      )}
      <div className={cn("relative flex min-w-0 max-w-[min(680px,82%)] flex-col", mine ? "items-end" : "items-start")}>
        {!grouped && (
          <div className={cn("mb-0.5 flex items-baseline gap-2 px-1 text-[11.5px] text-muted-fg", mine && "flex-row-reverse")}>
            {!mine && <button className="font-semibold text-fg hover:underline" onClick={() => m.sender_id && onOpenProfile(m.sender_id)}>{sender}</button>}
            <span title={new Date(m.created_at).toLocaleString()}>{clock(m.created_at)}</span>
            {m.edited_at && !deleted && <span title={`Edited ${new Date(m.edited_at).toLocaleString()}`}>Edited</span>}
          </div>
        )}
        <div
          className={cn(
            "relative min-w-0 max-w-full rounded-2xl px-3.5 py-2 text-[14px] leading-[1.45] shadow-sm",
            card && !m.body ? "bg-transparent p-0 shadow-none" : mine ? "bg-primary/[0.12] text-fg dark:bg-primary/20" : "border border-border bg-card",
            !grouped && (mine ? "rounded-tr-md" : "rounded-tl-md"),
            mention && "ring-2 ring-amber-400/70",
            prio !== "normal" && (prio === "urgent" ? "border-l-[3px] border-l-rose-500" : "border-l-[3px] border-l-amber-500"),
            m.pending === "failed" && "ring-2 ring-danger/50",
            deleted && "border-dashed bg-transparent shadow-none",
          )}
          data-priority={prio !== "normal" ? prio : undefined}
        >
          {deleted ? (
            <div className="italic text-muted-fg">This message was deleted</div>
          ) : (
            <>
              <PriorityFlag p={prio} />
              {m.reply_to && (
                <div className="mb-1.5 flex max-w-xl items-start gap-2 rounded-lg border-l-[3px] border-primary/50 bg-muted/70 px-2 py-1 text-[12.5px]">
                  <Reply className="mt-0.5 h-3 w-3 shrink-0 text-muted-fg" />
                  <span className="min-w-0">
                    <span className="font-medium">{m.reply_to.sender_id ? names(m.reply_to.sender_id) : "Someone"}</span>{" "}
                    <span className="line-clamp-2 text-muted-fg">{m.reply_to.deleted ? "Message deleted" : plainText(m.reply_to.preview, names)}</span>
                  </span>
                </div>
              )}
              {m.kind === "call" && <CallCard m={m} onCall={onCall} />}
              {m.kind === "meeting" && <MeetingCard m={m} who={mine ? "You" : sender} />}
              {m.body && (
                <div className="whitespace-pre-wrap break-words">
                  <MessageText body={m.body} names={names} myId={myId} onMention={onOpenProfile} />
                  {grouped && m.edited_at && <span className="ml-1 text-[11px] text-muted-fg">(edited)</span>}
                </div>
              )}
              {m.files.length > 0 && <Attachments files={m.files} tid={c.tid} cid={conv.id} />}
            </>
          )}
          {saved.has(m.id) && <span className="absolute -left-1.5 -top-1.5 h-3 w-3 rounded-full border-2 border-subtle bg-violet-500" title="Saved" aria-label="Saved" />}
        </div>
        <Reactions m={m} myId={myId} names={names} onReact={onReact} className={cn("-mt-1.5 px-2", mine ? "justify-end" : "")} />
        {m.pending === "sending" && <div className="px-1 text-[11px] text-muted-fg">Sending…</div>}
        {m.pending === "failed" && (
          <div className="px-1 text-[11.5px] text-danger">
            Not sent. <button className="font-medium underline" onClick={() => onRetry(m)}>Try again</button>
          </div>
        )}
        {!deleted && !m.pending && (
          <MessageActions
            m={m}
            names={names}
            canReply={canPost}
            replyLabel="Quote reply"
            canEdit={canEdit}
            canDelete={canDelete}
            saved={saved.has(m.id)}
            onReact={onReact}
            onReply={onReply}
            onEdit={onEdit}
            onDelete={onDelete}
            onSave={onSave}
            className={cn(
              "absolute -top-4 opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100 data-[open]:opacity-100",
              mine ? "right-2" : "left-2",
            )}
          />
        )}
      </div>
    </div>
  );
}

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
