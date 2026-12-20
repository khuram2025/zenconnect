import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowLeft, Bell, BellOff, Hash, Info, Loader2, Lock, MessageSquareReply, MoreHorizontal, Pencil, Pin, PinOff, Settings, SquarePen, Trash2, Users, Video, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { Avatar } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import {
  collab, collabKey, useCollab, useTyping, type Conversation, type Message, type MessagePage, type Person, type SharedFile, type Team,
} from "@/lib/collab";
import { PresenceAvatar } from "./presence";
import { MessageText, clock, dayLabel, listTime } from "./text";
import { Composer, type ComposerHandle } from "./Composer";
import {
  Attachments, CallCard, FilesTable, HeaderTab, MeetingCard, MessageActions, PriorityFlag, Reactions, SystemLine, TeamAvatar, TypingDots,
} from "./bits";
import { DeleteDialog } from "./ChatView";
import { useConversationCalls } from "./calls";

/**
 * A team's channel: posts as cards with a subject, importance, reactions and a thread of replies under
 * each (the newest two shown, the rest in the thread panel); a post with a new reply moves to the bottom.
 * Tabs for Posts, Files and About; Meet now posts a Join card for the whole channel.
 */
export function ChannelView({
  conv, team, people, onBack, onOpenProfile, isSupervisor, saved, onSave, onManageTeam, threadId, onThread,
}: {
  conv: Conversation;
  team: Team | undefined;
  people: Map<string, Person>;
  onBack?: () => void;
  onOpenProfile: (uid: string) => void;
  isSupervisor: boolean;
  saved: Set<string>;
  onSave: (m: Message, on: boolean) => void;
  onManageTeam: () => void;
  /** The open thread (from the address), and how to open or close one. */
  threadId: string | null;
  onThread: (id: string | null) => void;
}) {
  const c = useCollab()!;
  const tid = c.tid;
  const myId = c.myId;
  const qc = useQueryClient();
  const key = collabKey(tid, "messages", conv.id);
  const names = useCallback((id: string) => people.get(id)?.display_name ?? "Former colleague", [people]);
  const title = conv.title ?? "Channel";
  const owner = conv.me.role === "owner";
  const moderator = owner || isSupervisor;
  const [tab, setTab] = useState<"posts" | "files" | "about">("posts");
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState<Message | null>(null);
  const [replyIn, setReplyIn] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Message | null>(null);
  const [editInfo, setEditInfo] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const calls = useConversationCalls(conv, people, title);

  useEffect(() => {
    c.activeConversation.current = conv.id;
    return () => {
      if (c.activeConversation.current === conv.id) c.activeConversation.current = null;
    };
  }, [c.activeConversation, conv.id]);
  useEffect(() => {
    setTab("posts");
    setComposing(false);
    setEditing(null);
    setReplyIn(null);
  }, [conv.id]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: key,
    queryFn: () => collab<MessagePage>(tid, `conversations/${conv.id}/messages?posts=true&limit=30`),
    staleTime: Infinity,
  });
  const posts = data?.items ?? [];
  const files = useQuery({
    queryKey: collabKey(tid, "files", conv.id),
    queryFn: () => collab<{ items: SharedFile[] }>(tid, `conversations/${conv.id}/files`).then((r) => r.items),
    enabled: tab === "files",
    staleTime: 15_000,
  });

  // ---- scrolling: newest activity at the bottom ----
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const restore = useRef<number | null>(null);
  const initial = useRef(true);
  const prevLast = useRef<string | null>(null);
  useEffect(() => {
    initial.current = true;
    prevLast.current = null;
  }, [conv.id]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !posts.length) return;
    if (restore.current !== null) {
      el.scrollTop = el.scrollHeight - restore.current;
      restore.current = null;
      return;
    }
    const last = posts[posts.length - 1]!;
    if (initial.current) {
      initial.current = false;
      el.scrollTop = el.scrollHeight;
    } else if (prevLast.current !== last.id && (atBottom || last.sender_id === myId)) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
    prevLast.current = last.id;
  }, [posts, atBottom, myId, tab]);
  const loadingOlder = useRef(false);
  const [olderBusy, setOlderBusy] = useState(false);
  async function loadOlder() {
    const first = posts.find((m) => !m.pending);
    if (!first) return;
    loadingOlder.current = true;
    setOlderBusy(true);
    try {
      const page = await collab<MessagePage>(tid, `conversations/${conv.id}/messages?posts=true&before=${first.activity_seq ?? first.seq}&limit=30`);
      restore.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
      qc.setQueryData<MessagePage>(key, (old) => (old ? { items: [...page.items.filter((m) => !old.items.some((x) => x.id === m.id)), ...old.items], has_more: page.has_more } : old));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      loadingOlder.current = false;
      setOlderBusy(false);
    }
  }
  const onScroll = () => {
    const el = scroller.current!;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    if (el.scrollTop < 120 && data?.has_more && !loadingOlder.current) void loadOlder();
  };

  // Seeing the channel reads everything in it (replies included).
  const sentRead = useRef(0);
  useEffect(() => {
    const mark = () => {
      if (tab !== "posts" || document.visibilityState !== "visible" || !document.hasFocus()) return;
      const seq = conv.last_seq;
      if (seq <= conv.me.last_read_seq || seq <= sentRead.current) return;
      sentRead.current = seq;
      void collab(tid, `conversations/${conv.id}/read`, { method: "POST", body: { seq } }).catch(() => (sentRead.current = 0));
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [conv.last_seq, conv.me.last_read_seq, conv.id, tid, tab]);

  const patchMe = useMutation({
    mutationFn: (body: { muted?: boolean; pinned?: boolean }) => collab<Conversation>(tid, `conversations/${conv.id}/me`, { method: "PATCH", body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: collabKey(tid, "conversations") }),
    onError: (e) => toast.error(errorText(e)),
  });
  const removeChannel = useMutation({
    mutationFn: () => collab(tid, `conversations/${conv.id}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirmRemove(false);
      void qc.invalidateQueries({ queryKey: collabKey(tid, "conversations") });
      onBack?.();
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
  const copyLink = (m: Message) => {
    const root = m.thread_root ?? m.id;
    void navigator.clipboard?.writeText(`${location.origin}${location.pathname}?thread=${root}`);
    toast.success("Link copied");
  };

  const typing = useTyping(conv.id).filter((u) => u !== myId);
  const thread = threadId ? posts.find((p) => p.id === threadId) ?? null : null;
  const cardProps = {
    conv, myId, names, moderator, saved, onSave, onReact: react, onOpenProfile, onCall: calls.dial, onDelete: setConfirmDelete,
    onEdit: setEditing, onCopyLink: copyLink,
  };

  return (
    <div className="relative flex h-full min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <div className="shrink-0 border-b border-border bg-card px-4">
          <div className="flex h-[58px] items-center gap-3">
            {onBack && (
              <button onClick={onBack} className="-ml-1 rounded-md p-1.5 text-muted-fg hover:bg-muted md:hidden" aria-label="Back to chats">
                <ArrowLeft className="h-5 w-5" />
              </button>
            )}
            <TeamAvatar name={team?.name ?? title} color={team?.color} size={36} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 truncate text-[15px] font-semibold" data-testid="channel-title">
                {title}
                {conv.me.muted && <BellOff className="h-3.5 w-3.5 text-muted-fg" aria-label="Muted" />}
              </div>
              <button className="flex max-w-full items-center gap-1 truncate text-[12px] text-muted-fg hover:text-fg" onClick={onManageTeam}>
                {team?.visibility === "private" && <Lock className="h-3 w-3 shrink-0" aria-label="Private team" />}
                <span className="truncate">{team?.name ?? "Team"}{conv.topic ? ` · ${conv.topic}` : ""}</span>
              </button>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {calls.meet && (
                <Button variant="secondary" size="sm" onClick={calls.meet} data-testid="channel-meet" className="hidden sm:inline-flex">
                  <Video className="h-4 w-4" /> Meet now
                </Button>
              )}
              <Tip label="Team members" side="bottom">
                <Button variant="ghost" size="sm" onClick={onManageTeam} aria-label={`Team members, ${conv.members.length} people`}>
                  <Users className="h-4 w-4" /><span className="tabular">{conv.members.length}</span>
                </Button>
              </Tip>
              <Menu>
                <MenuTrigger aria-label="Channel options" className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-fg hover:bg-muted hover:text-fg">
                  <MoreHorizontal className="h-[18px] w-[18px]" />
                </MenuTrigger>
                <MenuContent>
                  {calls.meet && <MenuItem icon={<Video />} onSelect={calls.meet}>Meet now</MenuItem>}
                  <MenuItem icon={conv.me.pinned ? <PinOff /> : <Pin />} onSelect={() => patchMe.mutate({ pinned: !conv.me.pinned })}>{conv.me.pinned ? "Remove from favourites" : "Add to favourites"}</MenuItem>
                  <MenuItem icon={conv.me.muted ? <Bell /> : <BellOff />} onSelect={() => patchMe.mutate({ muted: !conv.me.muted })}>{conv.me.muted ? "Show notifications" : "Hide notifications"}</MenuItem>
                  <MenuItem icon={<Pencil />} onSelect={() => setEditInfo(true)}>{owner && !conv.is_general ? "Edit channel" : "Edit description"}</MenuItem>
                  <MenuItem icon={<Settings />} onSelect={onManageTeam}>Manage team</MenuItem>
                  {owner && !conv.is_general && (
                    <>
                      <MenuSeparator />
                      <MenuItem icon={<Trash2 />} danger onSelect={() => setConfirmRemove(true)}>Delete channel</MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            </div>
          </div>
          <div className="-mt-1 flex gap-5" role="tablist" aria-label="Channel views">
            <HeaderTab active={tab === "posts"} onClick={() => setTab("posts")}>Posts</HeaderTab>
            <HeaderTab active={tab === "files"} onClick={() => setTab("files")}>Files</HeaderTab>
            <HeaderTab active={tab === "about"} onClick={() => setTab("about")}>About</HeaderTab>
          </div>
        </div>

        {tab === "files" && (
          <div className="min-h-0 flex-1 overflow-y-auto bg-subtle scroll-thin" role="tabpanel" aria-label="Files">
            <FilesTable files={files.data} loading={files.isLoading} tid={tid} cid={conv.id} names={names} />
          </div>
        )}
        {tab === "about" && <About conv={conv} team={team} names={names} onOpenProfile={onOpenProfile} onManageTeam={onManageTeam} onEdit={() => setEditInfo(true)} />}
        {tab === "posts" && (
          <>
            <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto bg-subtle px-3 py-4 scroll-thin sm:px-6" role="region" aria-label={`Posts in ${title}`} aria-busy={isLoading} tabIndex={0}>
              {isLoading && <div className="flex h-full items-center justify-center text-muted-fg"><Loader2 className="h-5 w-5 animate-spin" /></div>}
              {isError && (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-muted-fg">
                  Couldn't load posts.
                  <Button size="sm" variant="secondary" onClick={() => refetch()}>Try again</Button>
                </div>
              )}
              {!isLoading && !isError && (
                <div className="mx-auto max-w-[900px] space-y-4">
                  {data?.has_more ? (
                    <div className="flex justify-center">
                      <Button size="sm" variant="ghost" loading={olderBusy} onClick={() => loadOlder()}>Load earlier posts</Button>
                    </div>
                  ) : (
                    <ChannelStart conv={conv} team={team} />
                  )}
                  <PostList posts={posts} {...cardProps} replyIn={replyIn} setReplyIn={setReplyIn} onOpenThread={onThread} people={people} />
                </div>
              )}
            </div>
            <div className="h-5 shrink-0 bg-subtle px-6 text-[12px] text-muted-fg" aria-live="polite">
              {typing.length > 0 && (
                <span className="inline-flex items-center gap-1.5"><TypingDots />{typing.length === 1 ? `${names(typing[0]!)} is typing…` : "Several people are typing…"}</span>
              )}
            </div>
            <div className="shrink-0 bg-subtle">
              <div className="mx-auto max-w-[948px]">
                {composing || editing ? (
                  <Composer
                    key={editing?.id ?? "new"}
                    mode="post"
                    conv={conv}
                    people={people}
                    myId={myId}
                    placeholder={`Post in ${title}. Type @ to mention someone.`}
                    names={names}
                    editing={editing}
                    onCancelEdit={() => setEditing(null)}
                    onSent={() => setComposing(false)}
                    onCancel={() => setComposing(false)}
                    autoFocus
                  />
                ) : (
                  <div className="px-4 pb-4 pt-2">
                    <Button onClick={() => setComposing(true)} className="rounded-xl" data-testid="start-post">
                      <SquarePen className="h-4 w-4" /> Start a post
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {threadId && (
        <ThreadPanel
          key={threadId}
          conv={conv}
          post={thread}
          postId={threadId}
          people={people}
          names={names}
          cardProps={cardProps}
          onClose={() => onThread(null)}
        />
      )}

      <DeleteDialog m={confirmDelete} names={names} busy={del.isPending} onCancel={() => setConfirmDelete(null)} onConfirm={(m) => del.mutate(m)} />
      <EditChannelDialog open={editInfo} onOpenChange={setEditInfo} conv={conv} canRename={owner && !conv.is_general} />
      <Dialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={`Delete the channel “${title}”?`}
        description="Its posts, replies and files are removed for everyone in the team. This can't be undone."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmRemove(false)}>Cancel</Button>
            <Button variant="danger" loading={removeChannel.isPending} onClick={() => removeChannel.mutate()}>Delete channel</Button>
          </>
        }
      />
    </div>
  );
}

// ---- posts ------------------------------------------------------------------------------

interface CardProps {
  conv: Conversation;
  myId: string;
  names: (id: string) => string;
  moderator: boolean;
  saved: Set<string>;
  onSave: (m: Message, on: boolean) => void;
  onReact: (m: Message, e: string) => void;
  onOpenProfile: (uid: string) => void;
  onCall: (n: string) => void;
  onDelete: (m: Message) => void;
  onEdit: (m: Message) => void;
  onCopyLink: (m: Message) => void;
}

function PostList({ posts, replyIn, setReplyIn, onOpenThread, people, ...p }: CardProps & {
  posts: Message[]; replyIn: string | null; setReplyIn: (id: string | null) => void; onOpenThread: (id: string) => void; people: Map<string, Person>;
}) {
  let lastDay = "";
  return (
    <>
      {posts.map((m) => {
        if (m.kind === "system") return <SystemLine key={m.id} m={m} names={p.names} myId={p.myId} conv={p.conv} />;
        const day = dayLabel(m.created_at);
        const sep = day !== lastDay;
        lastDay = day;
        return (
          <div key={m.client_id && m.pending ? `p-${m.client_id}` : m.id}>
            {sep && <div className="mb-3 flex items-center gap-3 text-[11.5px] font-medium text-muted-fg"><span className="h-px flex-1 bg-border" />{day}<span className="h-px flex-1 bg-border" /></div>}
            <PostCard m={m} {...p} replying={replyIn === m.id} onReply={() => setReplyIn(m.id)} onCloseReply={() => setReplyIn(null)} onOpenThread={() => onOpenThread(m.id)} people={people} />
          </div>
        );
      })}
    </>
  );
}

function PostCard({ m, conv, myId, names, moderator, saved, onSave, onReact, onOpenProfile, onCall, onDelete, onEdit, onCopyLink, replying, onReply, onCloseReply, onOpenThread, people }: CardProps & {
  m: Message; replying: boolean; onReply: () => void; onCloseReply: () => void; onOpenThread: () => void; people: Map<string, Person>;
}) {
  const c = useCollab()!;
  const mine = m.sender_id === myId;
  const deleted = !!m.deleted_at;
  const sender = m.sender_id ? names(m.sender_id) : "Former colleague";
  const th = m.thread;
  const count = th?.count ?? 0;
  const latest = th?.latest ?? [];
  const hidden = Math.max(0, count - latest.length);
  const mention = m.mentions.includes(myId) && !mine;
  const prio = m.priority ?? "normal";
  return (
    <article
      className={cn(
        "group/post relative rounded-xl border border-border bg-card shadow-sm",
        prio === "urgent" && "border-l-[3px] border-l-rose-500",
        prio === "important" && "border-l-[3px] border-l-amber-500",
        mention && "ring-2 ring-amber-400/60",
      )}
      aria-label={`Post by ${sender}${m.subject ? `: ${m.subject}` : ""}`}
      data-testid="channel-post"
    >
      <div className="flex gap-3 px-4 pb-2 pt-3.5">
        <button onClick={() => m.sender_id && onOpenProfile(m.sender_id)} tabIndex={-1} aria-hidden="true" className="shrink-0 self-start">
          <PresenceAvatar userId={m.sender_id} name={sender} size={36} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 text-[12px] text-muted-fg">
            <button className="text-[13.5px] font-semibold text-fg hover:underline" onClick={() => m.sender_id && onOpenProfile(m.sender_id)}>{sender}</button>
            <span title={new Date(m.created_at).toLocaleString()}>{listTime(m.created_at)} {clock(m.created_at) !== listTime(m.created_at) ? clock(m.created_at) : ""}</span>
            {m.edited_at && !deleted && <span>Edited</span>}
            {saved.has(m.id) && <span className="font-medium text-violet-700 dark:text-violet-300">Saved</span>}
          </div>
          {deleted ? (
            <div className="mt-1 text-[13.5px] italic text-muted-fg">This post was deleted</div>
          ) : (
            <>
              <div className="mt-0.5"><PriorityFlag p={prio} /></div>
              {m.subject && <h3 className="mt-0.5 text-[16px] font-semibold leading-snug tracking-tight">{m.subject}</h3>}
              {m.kind === "call" && <CallCard m={m} onCall={onCall} />}
              {m.kind === "meeting" && <MeetingCard m={m} who={mine ? "You" : sender} />}
              {m.body && (
                <div className="mt-1 whitespace-pre-wrap break-words text-[14px] leading-[1.5]">
                  <MessageText body={m.body} names={names} myId={myId} onMention={onOpenProfile} />
                </div>
              )}
              {m.files.length > 0 && <Attachments files={m.files} tid={c.tid} cid={conv.id} />}
            </>
          )}
          <Reactions m={m} myId={myId} names={names} onReact={onReact} className="mt-2" />
          {m.pending === "sending" && <div className="mt-1 text-[11px] text-muted-fg">Posting…</div>}
          {m.pending === "failed" && <div className="mt-1 text-[11.5px] text-danger">Not posted. Copy your text and try again.</div>}
        </div>
      </div>
      {!deleted && !m.pending && (
        <MessageActions
          m={m}
          names={names}
          canReply
          canEdit={mine && m.kind === "text"}
          canDelete={mine || moderator}
          saved={saved.has(m.id)}
          onReact={onReact}
          onReply={onReply}
          onEdit={onEdit}
          onDelete={onDelete}
          onSave={onSave}
          onCopyLink={onCopyLink}
          className="absolute -top-4 right-3 opacity-0 transition-opacity focus-within:opacity-100 group-hover/post:opacity-100 data-[open]:opacity-100"
        />
      )}

      {/* Thread */}
      {(count > 0 || replying) && (
        <div className="border-t border-border bg-subtle/60 px-4 py-2">
          {hidden > 0 && (
            <button onClick={onOpenThread} className="mb-1 flex items-center gap-2 rounded-md px-1 py-1 text-[12.5px] font-medium text-primary hover:underline" data-testid="open-thread">
              <span className="flex -space-x-1.5">{(th?.user_ids ?? []).slice(0, 3).map((u) => <Avatar key={u} name={names(u)} size={18} className="ring-2 ring-card" />)}</span>
              {hidden} more {hidden === 1 ? "reply" : "replies"} from {(th?.user_ids ?? []).slice(0, 2).map((u) => names(u).split(" ")[0]).join(", ")}{(th?.user_ids.length ?? 0) > 2 ? " and others" : ""}
            </button>
          )}
          <ul className="space-y-1">
            {latest.map((r) => <ReplyRow key={r.id} r={r} conv={conv} myId={myId} names={names} moderator={moderator} saved={saved} onSave={onSave} onReact={onReact} onOpenProfile={onOpenProfile} onCall={onCall} onDelete={onDelete} onEdit={onEdit} onCopyLink={onCopyLink} />)}
          </ul>
          {count > 0 && hidden === 0 && (
            <button onClick={onOpenThread} className="mt-0.5 px-1 text-[12px] text-muted-fg hover:text-primary hover:underline">Open thread</button>
          )}
          {replying && (
            <div className="mt-2">
              <Composer mode="reply" conv={conv} people={people} myId={myId} placeholder="Reply" names={names} threadRoot={m.id} autoFocus compact onCancel={onCloseReply} onSent={() => undefined} />
            </div>
          )}
        </div>
      )}
      {!replying && (
        <div className={cn("px-4 py-1.5", count > 0 ? "bg-subtle/60" : "border-t border-border")}>
          <button onClick={onReply} className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-[12.5px] font-medium text-muted-fg hover:text-primary" data-testid="post-reply">
            <MessageSquareReply className="h-4 w-4" /> Reply
          </button>
        </div>
      )}
    </article>
  );
}

function ReplyRow({ r, conv, myId, names, moderator, saved, onSave, onReact, onOpenProfile, onCall, onDelete, onEdit, onCopyLink }: CardProps & { r: Message }) {
  const c = useCollab()!;
  const mine = r.sender_id === myId;
  const deleted = !!r.deleted_at;
  const sender = r.sender_id ? names(r.sender_id) : "Former colleague";
  return (
    <li className="group/reply relative flex gap-2.5 rounded-lg px-1 py-1.5 hover:bg-card" data-testid="thread-reply">
      <PresenceAvatar userId={r.sender_id} name={sender} size={28} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 text-[11.5px] text-muted-fg">
          <button className="text-[13px] font-semibold text-fg hover:underline" onClick={() => r.sender_id && onOpenProfile(r.sender_id)}>{sender}</button>
          <span title={new Date(r.created_at).toLocaleString()}>{listTime(r.created_at)}</span>
          {r.edited_at && !deleted && <span>Edited</span>}
        </div>
        {deleted ? (
          <div className="text-[13px] italic text-muted-fg">This reply was deleted</div>
        ) : (
          <>
            {r.kind === "meeting" && <MeetingCard m={r} who={mine ? "You" : sender} />}
            {r.kind === "call" && <CallCard m={r} onCall={onCall} />}
            {r.body && <div className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.45]"><MessageText body={r.body} names={names} myId={myId} onMention={onOpenProfile} /></div>}
            {r.files.length > 0 && <Attachments files={r.files} tid={c.tid} cid={conv.id} />}
          </>
        )}
        <Reactions m={r} myId={myId} names={names} onReact={onReact} className="mt-1" />
        {r.pending === "sending" && <div className="text-[11px] text-muted-fg">Sending…</div>}
      </div>
      {!deleted && !r.pending && (
        <MessageActions
          m={r}
          names={names}
          canReply={false}
          canEdit={mine && r.kind === "text"}
          canDelete={mine || moderator}
          saved={saved.has(r.id)}
          onReact={onReact}
          onReply={() => undefined}
          onEdit={onEdit}
          onDelete={onDelete}
          onSave={onSave}
          onCopyLink={onCopyLink}
          className="absolute -top-3 right-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/reply:opacity-100 data-[open]:opacity-100"
        />
      )}
    </li>
  );
}

function ThreadPanel({ conv, post: given, postId, people, names, cardProps, onClose }: {
  conv: Conversation; post: Message | null; postId: string; people: Map<string, Person>; names: (id: string) => string; cardProps: CardProps; onClose: () => void;
}) {
  const c = useCollab()!;
  const tid = c.tid;
  const replies = useQuery({
    queryKey: collabKey(tid, "thread", conv.id, postId),
    queryFn: () => collab<MessagePage>(tid, `conversations/${conv.id}/messages?thread=${postId}&limit=200`),
    staleTime: Infinity,
  });
  // A post that is not on the loaded page (opened from a link or the Activity feed).
  const single = useQuery({
    queryKey: collabKey(tid, "post", conv.id, postId),
    queryFn: () => collab<Message>(tid, `conversations/${conv.id}/messages/${postId}`),
    enabled: !given,
    retry: false,
  });
  const post = given ?? single.data ?? null;
  const end = useRef<HTMLDivElement>(null);
  const n = replies.data?.items.length ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [n]);
  const [editing, setEditing] = useState<Message | null>(null);
  const sender = post?.sender_id ? names(post.sender_id) : "Someone";
  return (
    <aside
      className="absolute inset-0 z-30 flex flex-col border-l border-border bg-card lg:static lg:z-auto lg:w-[400px] lg:shrink-0 xl:w-[440px]"
      aria-label="Thread"
      data-testid="thread-panel"
    >
      <div className="flex h-[58px] shrink-0 items-center gap-2 border-b border-border px-4">
        <Hash className="h-4 w-4 text-muted-fg" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold">{post?.subject || "Thread"}</div>
          <div className="truncate text-[11.5px] text-muted-fg">{conv.title} · {post ? `${sender}'s post` : "Loading"}</div>
        </div>
        <button onClick={onClose} className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label="Close thread"><X className="h-4 w-4" /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 scroll-thin">
        {post && (
          <div className="mb-3 rounded-xl border border-border bg-subtle/60 p-3">
            <div className="flex items-center gap-2">
              <PresenceAvatar userId={post.sender_id} name={sender} size={28} />
              <span className="text-[13px] font-semibold">{sender}</span>
              <span className="text-[11.5px] text-muted-fg">{listTime(post.created_at)}</span>
            </div>
            <PriorityFlag p={post.priority} />
            {post.subject && <div className="mt-1 text-[15px] font-semibold">{post.subject}</div>}
            {post.deleted_at ? <div className="text-[13px] italic text-muted-fg">This post was deleted</div> : post.body && (
              <div className="mt-1 whitespace-pre-wrap break-words text-[13.5px]"><MessageText body={post.body} names={names} myId={cardProps.myId} onMention={cardProps.onOpenProfile} /></div>
            )}
            {post.kind === "meeting" && <MeetingCard m={post} who={sender} />}
            {post.files.length > 0 && <Attachments files={post.files} tid={tid} cid={conv.id} />}
            <Reactions m={post} myId={cardProps.myId} names={names} onReact={cardProps.onReact} className="mt-1.5" />
          </div>
        )}
        <div className="mb-1 px-1 text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">{n} {n === 1 ? "reply" : "replies"}</div>
        {replies.isLoading && <div className="flex justify-center py-6 text-muted-fg"><Loader2 className="h-5 w-5 animate-spin" /></div>}
        <ul className="space-y-0.5">
          {(replies.data?.items ?? []).map((r) => <ReplyRow key={r.client_id && r.pending ? `p-${r.client_id}` : r.id} r={r} {...cardProps} onEdit={setEditing} />)}
        </ul>
        <div ref={end} />
      </div>
      <div className="shrink-0 border-t border-border bg-card">
        <Composer
          key={editing?.id ?? "reply"}
          mode="reply"
          conv={conv}
          people={people}
          myId={cardProps.myId}
          placeholder="Reply in thread"
          names={names}
          threadRoot={postId}
          editing={editing}
          onCancelEdit={() => setEditing(null)}
          autoFocus
        />
      </div>
    </aside>
  );
}

function ChannelStart({ conv, team }: { conv: Conversation; team: Team | undefined }) {
  return (
    <div className="flex flex-col items-center px-4 pb-2 pt-6 text-center">
      <TeamAvatar name={team?.name ?? conv.title ?? "Team"} color={team?.color} size={56} />
      <div className="mt-2 text-[16px] font-semibold">Welcome to {conv.title}</div>
      <div className="mt-0.5 max-w-md text-[12.5px] text-muted-fg">
        {conv.topic || (conv.is_general ? `Everyone in ${team?.name ?? "the team"} is here. Start a post, reply in threads, and @mention people to bring them in.` : "Start a post to begin a conversation. Replies stay together under each post.")}
      </div>
    </div>
  );
}

function About({ conv, team, names, onOpenProfile, onManageTeam, onEdit }: {
  conv: Conversation; team: Team | undefined; names: (id: string) => string; onOpenProfile: (id: string) => void; onManageTeam: () => void; onEdit: () => void;
}) {
  const owners = conv.members.filter((m) => m.role === "owner");
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-subtle p-4 scroll-thin sm:p-6" role="tabpanel" aria-label="About">
      <div className="mx-auto max-w-[760px] space-y-4">
        <section className="rounded-xl border border-border bg-card p-5 shadow-sm">
          <div className="flex items-start gap-4">
            <TeamAvatar name={team?.name ?? "Team"} color={team?.color} size={56} />
            <div className="min-w-0 flex-1">
              <h2 className="text-[17px] font-semibold tracking-tight">{conv.title}</h2>
              <p className="text-[12.5px] text-muted-fg">
                Channel in {team?.name ?? "the team"} · {team?.visibility === "public" ? "Public team" : "Private team"} · created {dayLabel(conv.created_at).toLowerCase()}
              </p>
              <p className="mt-2 text-[13.5px]">{conv.topic || <span className="text-muted-fg">No description yet.</span>}</p>
            </div>
            <Button size="sm" variant="secondary" onClick={onEdit}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
          </div>
          {team?.description && <p className="mt-4 border-t border-border pt-3 text-[13px] text-muted-fg"><span className="font-medium text-fg">About the team: </span>{team.description}</p>}
        </section>
        <section className="rounded-xl border border-border bg-card p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold"><Users className="h-4 w-4 text-muted-fg" /> {conv.members.length} people</h3>
            <Button size="sm" variant="ghost" onClick={onManageTeam}><Info className="h-3.5 w-3.5" /> Manage team</Button>
          </div>
          <ul className="grid gap-1 sm:grid-cols-2">
            {[...owners, ...conv.members.filter((m) => m.role !== "owner")].slice(0, 40).map((m) => (
              <li key={m.user_id}>
                <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-muted" onClick={() => onOpenProfile(m.user_id)}>
                  <PresenceAvatar userId={m.user_id} name={names(m.user_id)} size={30} />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{names(m.user_id)}</span>
                  {m.role === "owner" && <span className="rounded bg-primary/10 px-1.5 text-[10.5px] font-medium text-primary dark:text-blue-200">Owner</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function EditChannelDialog({ open, onOpenChange, conv, canRename }: { open: boolean; onOpenChange: (v: boolean) => void; conv: Conversation; canRename: boolean }) {
  const c = useCollab()!;
  const qc = useQueryClient();
  const [name, setName] = useState(conv.title ?? "");
  const [topic, setTopic] = useState(conv.topic ?? "");
  useEffect(() => {
    if (open) {
      setName(conv.title ?? "");
      setTopic(conv.topic ?? "");
    }
  }, [open, conv.title, conv.topic]);
  const save = useMutation({
    mutationFn: () => collab(c.tid, `conversations/${conv.id}`, {
      method: "PATCH",
      body: { ...(canRename && name.trim() !== conv.title ? { title: name.trim() } : {}), ...(topic.trim() !== (conv.topic ?? "") ? { topic: topic.trim() } : {}) },
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: collabKey(c.tid, "conversations") });
      onOpenChange(false);
      toast.success("Channel updated");
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const dirty = (canRename && name.trim() !== (conv.title ?? "")) || topic.trim() !== (conv.topic ?? "");
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={canRename ? "Edit channel" : "Edit description"}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={save.isPending} disabled={!dirty || !name.trim()} onClick={() => save.mutate()}>Save</Button>
        </>
      }
    >
      <div className="space-y-3">
        {canRename && (
          <Field label="Channel name" htmlFor="ch-name">
            <Input id="ch-name" value={name} maxLength={50} onChange={(e) => setName(e.target.value)} />
          </Field>
        )}
        <Field label="Description" htmlFor="ch-topic" hint="Tell people what this channel is for.">
          <Input id="ch-topic" value={topic} maxLength={250} onChange={(e) => setTopic(e.target.value)} placeholder="What's this channel about?" />
        </Field>
      </div>
    </Dialog>
  );
}
