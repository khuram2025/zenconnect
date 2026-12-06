import { useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AtSign, BellOff, MessageCircle, MessagesSquare, Phone, Pin, Search, Settings2, SquarePen, Star, UserPlus, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { Tip } from "@/components/ui/tooltip";
import { ServiceGate } from "@/lib/svc";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { rolesIn, useMe, useTenantId, tenantPath } from "@/lib/session";
import {
  chatUrlNames, collab, collabKey, conversationTitle, enableDesktopNotifications, entryKey, linePresence, otherMember, plainText, useCollab, useCollabMe, useConversations,
  useDirectory, useExtensionState, usePeople, usePresence, useRegistrationsKnown, useTyping, type Availability, type Conversation, type DirectoryEntry,
  type ExtensionState, type Message, type Person, type Presence,
} from "@/lib/collab";
import { ChatView, GroupAvatar } from "@/components/collab/ChatView";
import { PeoplePicker } from "@/components/collab/PeoplePicker";
import { PresenceAvatar, PresenceLabel, presenceText } from "@/components/collab/presence";
import { ProfileDialog, useCallPerson, useOpenChat, useToggleFavorite } from "@/components/collab/actions";
import { listTime } from "@/components/collab/text";

type Tab = "chats" | "people";
const noop = () => () => {};
const ORDER: Record<Availability, number> = { available: 0, busy: 1, dnd: 2, away: 3, offline: 4 };

export function TeamPage() {
  return (
    <ServiceGate service="collab">
      <Team />
    </ServiceGate>
  );
}

function Team() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const c = useCollab();
  const { cid: param } = useParams();
  const navigate = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  const enabled = !!c?.enabled;
  // Re-render on presence changes (for the online count).
  useSyncExternalStore(c?.store.subscribe ?? noop, () => c?.store.version ?? 0);
  const convs = useConversations(tid, enabled);
  const people = usePeople(tid, enabled);
  const dir = useDirectory(tid, enabled);
  const byId = useMemo(() => new Map((people.data ?? []).map((p) => [p.user_id, p])), [people.data]);
  // Chats open at readable addresses (/acme/team/sara-khan); links by chat id still work.
  const myUserId = me?.user.id;
  const names = useMemo(() => (convs.data && people.data && myUserId ? chatUrlNames(convs.data, myUserId, byId) : null), [convs.data, people.data, myUserId, byId]);
  const cid = param ? names?.idOf.get(param) ?? param : undefined;
  const chatPath = (id: string) => tenantPath(tid, `team/${names?.slugOf.get(id) ?? id}`);
  const [tab, setTab] = useState<Tab>("chats");
  const [q, setQ] = useState("");
  const dq = useDeferredValue(q.trim());
  const [picker, setPicker] = useState(false);
  const [settings, setSettings] = useState(false);
  const [profile, setProfile] = useState<Person | null>(null);
  const [lineCard, setLineCard] = useState<DirectoryEntry | null>(null);
  const regKnown = c?.store.registrationsKnown ?? false;
  const roles = me ? rolesIn(me) : new Set<string>();
  const isSupervisor = roles.has("supervisor") || roles.has("tenant_admin");

  const active = convs.data?.find((x) => x.id === cid) ?? null;
  // A chat that is not in the list (opened from a link or a pop-up before the list refreshed).
  const single = useQuery({
    queryKey: collabKey(tid, "conversation", cid),
    queryFn: () => collab<Conversation>(tid, `conversations/${cid}`),
    enabled: enabled && !!cid && /^[0-9a-f-]{36}$/i.test(cid) && !!convs.data && !active,
    retry: false,
  });
  const conv = active ?? single.data ?? null;
  const canonical = active && names?.slugOf.get(active.id);
  useEffect(() => {
    if (canonical && param !== canonical) navigate(`${tenantPath(tid, `team/${canonical}`)}${loc.search}`, { replace: true });
  }, [canonical, param, tid, loc.search, navigate]);

  const create = useMutation({
    mutationFn: (v: { user_ids: string[]; title?: string; announcement?: boolean }) =>
      collab<Conversation>(tid, "conversations", {
        method: "POST",
        body: v.user_ids.length === 1 && !v.announcement ? { kind: "direct", user_ids: v.user_ids } : { kind: v.announcement ? "announcement" : "group", user_ids: v.user_ids, title: v.title },
      }),
    onSuccess: (conv) => {
      qc.setQueryData<Conversation[]>(collabKey(tid, "conversations"), (old) => (old ? [conv, ...old.filter((x) => x.id !== conv.id)] : old));
      setPicker(false);
      setTab("chats");
      navigate(tenantPath(tid, `team/${conv.id}`));
    },
    onError: (e) => toast.error(errorText(e)),
  });

  if (!enabled || !me) {
    return (
      <div className="p-6">
        <EmptyState icon={<MessagesSquare />} title="Team chat is for people in this tenant" description="Sign in with an account of this tenant to see colleagues and chat with them." />
      </div>
    );
  }

  const unread = (convs.data ?? []).reduce((n, x) => n + (x.me.muted ? 0 : x.me.unread), 0);
  const online = (dir.data?.items ?? []).filter((x) => !x.is_me && entryPresence(x, c?.store, regKnown).availability !== "offline").length;
  const openEntry = (x: DirectoryEntry) => (x.user_id ? setProfile(entryPerson(x, byId)) : setLineCard(x));

  return (
    <div className="grid h-[calc(100vh-56px)] grid-cols-1 md:grid-cols-[340px_1fr]">
      <aside className={cn("flex min-h-0 flex-col border-r border-border bg-card", cid && "hidden md:flex")}>
        <div className="space-y-3 border-b border-border px-4 pb-3 pt-4">
          <div className="flex items-center justify-between">
            <h1 className="text-[17px] font-semibold tracking-tight">Team</h1>
            <div className="flex items-center gap-1">
              <Tip label="Chat notifications">
                <Button size="iconSm" variant="ghost" onClick={() => setSettings(true)} aria-label="Chat notifications"><Settings2 className="h-4 w-4" /></Button>
              </Tip>
              <Tip label="New chat or group">
                <Button size="iconSm" onClick={() => setPicker(true)} aria-label="New chat"><SquarePen className="h-4 w-4" /></Button>
              </Tip>
            </div>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={tab === "chats" ? "Search chats and messages" : "Search people, extension, team"} className="pl-8 pr-8" aria-label="Search" />
            {q && (
              <button className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-fg hover:text-fg" onClick={() => setQ("")} aria-label="Clear search">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 rounded-lg bg-muted p-1" role="tablist">
            {(["chats", "people"] as const).map((t) => (
              <button
                key={t}
                role="tab"
                aria-selected={tab === t}
                onClick={() => setTab(t)}
                className={cn("inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 text-[13px] font-medium transition-colors", tab === t ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}
              >
                {t === "chats" ? <MessageCircle className="h-3.5 w-3.5" /> : <Users className="h-3.5 w-3.5" />}
                {t === "chats" ? "Chats" : "People"}
                {t === "chats" && unread > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-[18px] text-primary-fg">{unread > 99 ? "99+" : unread}</span>}
                {t === "people" && <span className="text-[11.5px] text-muted-fg">{online} online</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
          {tab === "chats" ? (
            <ChatList tid={tid} myId={me.user.id} convs={convs.data} loading={convs.isLoading} people={byId} q={dq} activeId={cid ?? null} chatPath={chatPath} onNew={() => setPicker(true)} onPeople={() => setTab("people")} />
          ) : (
            <PeopleList entries={dir.data?.items} truncated={!!dir.data?.truncated} loading={dir.isLoading} error={dir.error} q={dq} isAdmin={roles.has("tenant_admin")} onOpen={openEntry} />
          )}
        </div>
      </aside>

      <section className={cn("min-h-0 min-w-0 bg-subtle", !cid && "hidden md:block")}>
        {conv ? (
          <ChatView key={conv.id} conv={conv} people={byId} onBack={() => navigate(tenantPath(tid, `team`))} onOpenProfile={(uid) => setProfile(byId.get(uid) ?? null)} isSupervisor={isSupervisor} />
        ) : cid && (single.isError || (convs.data && !single.isLoading && !active && !single.data)) ? (
          <div className="flex h-full items-center justify-center p-6">
            <EmptyState icon={<MessagesSquare />} title="This chat isn't available" description="It may have been removed, or you are no longer a member." action={<Button variant="secondary" onClick={() => navigate(tenantPath(tid, `team`))}>Back to chats</Button>} />
          </div>
        ) : cid ? (
          <div className="p-6"><Skeleton className="h-full min-h-64" /></div>
        ) : (
          <Welcome name={me.user.display_name} onNew={() => setPicker(true)} onPeople={() => setTab("people")} />
        )}
      </section>

      <PeoplePicker
        open={picker}
        onOpenChange={setPicker}
        people={(people.data ?? []).filter((p) => p.user_id !== me.user.id)}
        mode="new"
        canAnnounce={isSupervisor}
        busy={create.isPending}
        onDone={(v) => create.mutate(v)}
      />
      <ProfileDialog person={profile} onOpenChange={(v) => !v && setProfile(null)} />
      <LineDialog entry={lineCard} isAdmin={roles.has("tenant_admin")} onOpenChange={(v) => !v && setLineCard(null)} />
      <NotificationSettings tid={tid} open={settings} onOpenChange={setSettings} />
    </div>
  );
}

// ---- chats ----------------------------------------------------------------------------

function ChatList({
  tid, myId, convs, loading, people, q, activeId, chatPath, onNew, onPeople,
}: {
  tid: string; myId: string; convs: Conversation[] | undefined; loading: boolean; people: Map<string, Person>; q: string; activeId: string | null; chatPath: (id: string) => string; onNew: () => void; onPeople: () => void;
}) {
  const navigate = useNavigate();
  const list = useMemo(() => {
    const s = q.toLowerCase();
    return (convs ?? [])
      .filter((x) => (s ? conversationTitle(x, myId, people).toLowerCase().includes(s) : !x.me.hidden || x.id === activeId))
      .sort((a, b) => Number(b.me.pinned) - Number(a.me.pinned) || (b.last_message_at ?? b.created_at).localeCompare(a.last_message_at ?? a.created_at));
  }, [convs, q, myId, people, activeId]);
  const hits = useQuery({
    queryKey: collabKey(tid, "search", q),
    queryFn: () => collab<{ items: Message[] }>(tid, `search?q=${encodeURIComponent(q)}&limit=20`).then((r) => r.items),
    enabled: q.length >= 2,
    staleTime: 10_000,
  });
  const byConv = useMemo(() => new Map((convs ?? []).map((x) => [x.id, x])), [convs]);

  if (loading) {
    return <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-14" />)}</div>;
  }
  if (!list.length && !q) {
    return (
      <EmptyState
        className="py-14"
        icon={<MessageCircle />}
        title="No chats yet"
        description="Message a colleague, or start a group for your team."
        action={<div className="flex gap-2"><Button size="sm" onClick={onNew}><SquarePen className="h-3.5 w-3.5" />New chat</Button><Button size="sm" variant="secondary" onClick={onPeople}>See people</Button></div>}
      />
    );
  }
  const pinned = list.filter((x) => x.me.pinned);
  const rest = list.filter((x) => !x.me.pinned);
  const row = (x: Conversation) => <ChatRow key={x.id} conv={x} myId={myId} people={people} active={x.id === activeId} onClick={() => navigate(chatPath(x.id))} />;
  return (
    <div>
      {pinned.length > 0 && (
        <>
          <SectionLabel>Pinned</SectionLabel>
          <ul>{pinned.map(row)}</ul>
          {rest.length > 0 && <SectionLabel>Recent</SectionLabel>}
        </>
      )}
      <ul>{rest.map(row)}</ul>
      {q && !list.length && !hits.data?.length && !hits.isLoading && <p className="px-4 py-8 text-center text-[13px] text-muted-fg">Nothing matches "{q}".</p>}
      {q.length >= 2 && (hits.data?.length ?? 0) > 0 && (
        <>
          <SectionLabel>Messages</SectionLabel>
          <ul>
            {hits.data!.map((h) => {
              const cv = byConv.get(h.conversation_id);
              const sender = h.sender_id === myId ? "You" : people.get(h.sender_id ?? "")?.display_name ?? "Someone";
              return (
                <li key={h.id}>
                  <button className="block w-full border-b border-border px-4 py-2.5 text-left hover:bg-muted/60" onClick={() => navigate(chatPath(h.conversation_id))}>
                    <div className="flex items-baseline gap-2 text-[12px] text-muted-fg">
                      <span className="min-w-0 flex-1 truncate">{sender}{cv ? ` in ${conversationTitle(cv, myId, people)}` : ""}</span>
                      <span>{listTime(h.created_at)}</span>
                    </div>
                    <div className="line-clamp-2 text-[13px]"><Highlight text={plainText(h.body, (id) => people.get(id)?.display_name ?? "someone")} q={q} /></div>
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

/** Marks the searched words in a result (as text, never HTML). */
function Highlight({ text, q }: { text: string; q: string }) {
  const words = q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.join("|")})`, "gi");
  return <>{text.split(re).map((p, i) => (i % 2 ? <mark key={i} className="rounded bg-warning/25 px-0.5 text-fg">{p}</mark> : <span key={i}>{p}</span>))}</>;
}

function ChatRow({ conv, myId, people, active, onClick }: { conv: Conversation; myId: string; people: Map<string, Person>; active: boolean; onClick: () => void }) {
  const title = conversationTitle(conv, myId, people);
  const other = otherMember(conv, myId);
  const typing = useTyping(conv.id).filter((u) => u !== myId);
  const lm = conv.last_message;
  const unread = conv.me.unread;
  let preview = "";
  if (typing.length) preview = conv.kind === "direct" ? "typing…" : `${people.get(typing[0])?.display_name.split(" ")[0] ?? "Someone"} is typing…`;
  else if (lm) {
    const who = lm.kind === "system" || lm.sender_id === null ? "" : lm.sender_id === myId ? "You: " : conv.kind !== "direct" ? `${people.get(lm.sender_id)?.display_name.split(" ")[0] ?? "Someone"}: ` : "";
    const body = lm.deleted ? "Message deleted" : lm.preview ? plainText(lm.preview, (id) => people.get(id)?.display_name ?? "someone") : lm.has_files ? "📎 File" : lm.kind === "call" ? "📞 Call" : "";
    preview = who + body;
  } else preview = conv.kind === "direct" ? "Say hello 👋" : conv.topic ?? "New group";
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className={cn("flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors", active ? "bg-primary/[0.07]" : "hover:bg-muted/60")}
        aria-current={active ? "true" : undefined}
      >
        {other ? <PresenceAvatar userId={other} name={title} size={40} /> : <GroupAvatar conv={conv} title={title} size={40} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", unread ? "font-semibold" : "font-medium")}>{title}</span>
            {conv.me.muted && <BellOff className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Muted" />}
            {conv.me.pinned && <Pin className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Pinned" />}
            <span className={cn("shrink-0 text-[11px]", unread && !conv.me.muted ? "font-medium text-primary" : "text-muted-fg")}>{listTime(conv.last_message_at)}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[12.5px]", typing.length ? "italic text-primary" : unread ? "text-fg" : "text-muted-fg")}>{preview}</span>
            {conv.me.mention_unread > 0 && <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-danger text-white" aria-label="You were mentioned"><AtSign className="h-3 w-3" /></span>}
            {unread > 0 && (
              <span className={cn("min-w-[18px] shrink-0 rounded-full px-1.5 text-center text-[11px] font-semibold leading-[18px]", conv.me.muted ? "bg-muted-fg/30 text-fg" : "bg-primary text-primary-fg")}>
                {unread > 99 ? "99+" : unread}
              </span>
            )}
          </div>
        </div>
      </button>
    </li>
  );
}

// ---- people ---------------------------------------------------------------------------

/** Live presence of a directory entry: the person's presence, or the line of an extension nobody signs in with. */
function entryPresence(x: DirectoryEntry, store: { presence: Map<string, Presence>; extensions: Map<string, ExtensionState> } | undefined, regKnown: boolean): Presence {
  if (x.user_id) return store?.presence.get(x.user_id) ?? x.presence ?? linePresence(x.extension ?? "", null, false);
  return linePresence(x.extension ?? "", store?.extensions.get(x.extension ?? "") ?? x.line, regKnown);
}

/** The profile card's Person for a directory entry with a user. */
function entryPerson(x: DirectoryEntry, byId: Map<string, Person>): Person {
  return byId.get(x.user_id!) ?? {
    user_id: x.user_id!, display_name: x.name, email: x.email ?? "", extension: x.extension, roles: x.roles,
    title: x.title, department: x.department, favorite: x.favorite, presence: x.presence,
  };
}

function matches(x: DirectoryEntry, s: string) {
  return (
    x.name.toLowerCase().includes(s) || (x.label ?? "").toLowerCase().includes(s) || (x.email ?? "").toLowerCase().includes(s) ||
    (x.extension ?? "").startsWith(s) || (x.department ?? "").toLowerCase().includes(s) || (x.title ?? "").toLowerCase().includes(s)
  );
}

function PeopleList({
  entries, truncated, loading, error, q, isAdmin, onOpen,
}: { entries: DirectoryEntry[] | undefined; truncated: boolean; loading: boolean; error: unknown; q: string; isAdmin: boolean; onOpen: (x: DirectoryEntry) => void }) {
  const c = useCollab()!;
  // Read live presence for ordering; the store changes on every presence and line event.
  const version = useSyncExternalStore(c.store.subscribe, () => c.store.version);
  const list = useMemo(() => {
    const s = q.toLowerCase();
    const avail = (x: DirectoryEntry) => ORDER[entryPresence(x, c.store, c.store.registrationsKnown).availability];
    return (entries ?? [])
      .filter((x) => !x.is_me)
      .filter((x) => !s || matches(x, s))
      .sort((a, b) => avail(a) - avail(b) || a.name.localeCompare(b.name) || (a.extension ?? "").localeCompare(b.extension ?? ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, c.store, version]);
  if (loading) return <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}</div>;
  if (error && !entries) return <p className="px-4 py-8 text-center text-[13px] text-danger">{errorText(error)}</p>;
  if (!list.length) return <p className="px-4 py-8 text-center text-[13px] text-muted-fg">{q ? `Nobody matches "${q}".` : "No colleagues or extensions yet."}</p>;
  const favs = list.filter((x) => x.favorite);
  const rest = list.filter((x) => !x.favorite);
  const row = (x: DirectoryEntry) => <EntryRow key={entryKey(x)} x={x} isAdmin={isAdmin} onOpen={onOpen} />;
  return (
    <div data-testid="team-directory">
      {favs.length > 0 && (
        <>
          <SectionLabel>Favourites</SectionLabel>
          <ul>{favs.map(row)}</ul>
        </>
      )}
      {rest.length > 0 && <SectionLabel>{favs.length > 0 ? "Everyone" : `Everyone · ${list.length}`}</SectionLabel>}
      <ul>{rest.map(row)}</ul>
      {truncated && <p className="px-4 py-3 text-[12px] text-muted-fg">Showing the first {entries?.length}. Search to find others.</p>}
    </div>
  );
}

function EntryRow({ x, isAdmin, onOpen }: { x: DirectoryEntry; isAdmin: boolean; onOpen: (x: DirectoryEntry) => void }) {
  const person = usePresence(x.user_id);
  const line = useExtensionState(x.extension);
  const regKnown = useRegistrationsKnown();
  const live = x.user_id ? person ?? x.presence : linePresence(x.extension ?? "", line ?? x.line, regKnown);
  const { open, busy } = useOpenChat();
  const call = useCallPerson();
  const fav = useToggleFavorite();
  const callable = !!x.extension && live?.activity !== "on_call" && live?.activity !== "ringing";
  const sub = [live ? presenceText(live) : "Offline", x.label, x.title].filter(Boolean).join(" · ");
  return (
    <li className="group flex items-center gap-3 px-4 py-2 hover:bg-muted/60" data-testid="team-entry" data-extension={x.extension ?? undefined}>
      <button className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => onOpen(x)}>
        <PresenceAvatar userId={x.user_id ?? `x:${x.extension}`} name={x.name} size={36} presence={live} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate text-[13.5px] font-medium">{x.name}</span>
            {x.extension && <span className="shrink-0 font-mono text-[11.5px] text-muted-fg">{x.extension}</span>}
            {!x.user_id && <span className="shrink-0 rounded bg-muted px-1 text-[10.5px] font-medium text-muted-fg">Phone only</span>}
          </div>
          <div className="truncate text-[12px] text-muted-fg">{sub}</div>
        </div>
      </button>
      <div className="flex shrink-0 items-center gap-0.5 md:hidden md:group-hover:flex md:group-focus-within:flex">
        {x.user_id ? (
          <Tip label="Chat"><Button size="iconSm" variant="ghost" loading={busy} onClick={() => void open(x.user_id!)} aria-label={`Chat with ${x.name}`}><MessageCircle className="h-4 w-4" /></Button></Tip>
        ) : (
          <Tip label={isAdmin ? "No one signs in with this extension. Link it to a user to chat." : "No one signs in with this extension, so chat is off"}>
            <span><Button size="iconSm" variant="ghost" disabled aria-label={`Chat with ${x.name} (not available)`}><MessageCircle className="h-4 w-4" /></Button></span>
          </Tip>
        )}
        {x.extension && <Tip label={callable ? `Call ${x.extension}` : live?.activity === "ringing" ? "Ringing" : "On a call"}><Button size="iconSm" variant="ghost" disabled={!callable} onClick={() => call(x.extension)} aria-label={`Call ${x.name}`}><Phone className="h-4 w-4" /></Button></Tip>}
        {x.user_id && (
          <Tip label={x.favorite ? "Remove favourite" : "Add to favourites"}>
            <Button size="iconSm" variant="ghost" onClick={() => void fav(entryPersonLite(x))} aria-label={x.favorite ? "Remove favourite" : "Add to favourites"}>
              <Star className={cn("h-4 w-4", x.favorite && "fill-amber-400 text-amber-400")} />
            </Button>
          </Tip>
        )}
      </div>
    </li>
  );
}

const entryPersonLite = (x: DirectoryEntry): Person => ({
  user_id: x.user_id!, display_name: x.name, email: x.email ?? "", extension: x.extension, roles: x.roles,
  title: x.title, department: x.department, favorite: x.favorite, presence: x.presence,
});

/** Card for an extension nobody signs in with: line state and a call button. */
function LineDialog({ entry, isAdmin, onOpenChange }: { entry: DirectoryEntry | null; isAdmin: boolean; onOpenChange: (v: boolean) => void }) {
  const tid = useTenantId();
  const line = useExtensionState(entry?.extension);
  const regKnown = useRegistrationsKnown();
  const call = useCallPerson();
  const navigate = useNavigate();
  if (!entry) return null;
  const p = linePresence(entry.extension ?? "", line ?? entry.line, regKnown);
  return (
    <Dialog open={!!entry} onOpenChange={onOpenChange} title={entry.name} description={`Extension ${entry.extension}`}>
      <div className="space-y-4">
        <div className="flex items-center gap-4">
          <PresenceAvatar userId={`x:${entry.extension}`} name={entry.name} size={64} presence={p} />
          <div className="min-w-0 space-y-1">
            <PresenceLabel p={p} className="text-[14px]" />
            <div className="text-[12.5px] text-muted-fg">No one signs in to ZenConnect with this extension, so it can be called but not chatted with.</div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 border-t border-border pt-4">
          <Button disabled={p.activity === "on_call" || p.activity === "ringing"} onClick={() => { call(entry.extension); onOpenChange(false); }}>
            <Phone className="h-4 w-4" />Call {entry.extension}
          </Button>
          {isAdmin && (
            <Button variant="secondary" onClick={() => { onOpenChange(false); navigate(tenantPath(tid, "users")); }}>
              <UserPlus className="h-4 w-4" />Link to a user
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="px-4 pb-1 pt-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-fg">{children}</div>;
}

function Welcome({ name, onNew, onPeople }: { name: string; onNew: () => void; onPeople: () => void }) {
  const c = useCollab()!;
  const p = usePresence(c.myId);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
      <PresenceAvatar userId={c.myId} name={name} size={72} presence={p} />
      <div>
        <div className="text-[18px] font-semibold tracking-tight">Hi {name.split(" ")[0]}</div>
        <p className="mt-1 max-w-sm text-[13.5px] text-muted-fg">
          You're {p ? presenceText(p).toLowerCase() : "connecting"}. Pick a chat on the left, see who's free, or start a new conversation.
        </p>
      </div>
      <div className="flex gap-2">
        <Button onClick={onNew}><SquarePen className="h-4 w-4" />New chat</Button>
        <Button variant="secondary" onClick={onPeople}><Users className="h-4 w-4" />Who's available</Button>
      </div>
    </div>
  );
}

// ---- notification settings -----------------------------------------------------------

function NotificationSettings({ tid, open, onOpenChange }: { tid: string; open: boolean; onOpenChange: (v: boolean) => void }) {
  const qc = useQueryClient();
  const { data } = useCollabMe(tid);
  const prefs = data?.profile.prefs ?? {};
  const [perm, setPerm] = useState(() => ("Notification" in window ? Notification.permission : "denied"));
  const [title, setTitle] = useState<string | null>(null);
  const [dept, setDept] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => collab(tid, "me", { method: "PATCH", body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: collabKey(tid, "me") });
      void qc.invalidateQueries({ queryKey: collabKey(tid, "people") });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const toggle = (k: string) => save.mutate({ prefs: { [k]: prefs[k] === false } });
  const rows: Array<[string, string, string]> = [
    ["sound", "Sound", "A short chime for new messages."],
    ["desktop", "Desktop pop-ups", "Show new messages outside the browser while you work elsewhere."],
    ["previews", "Message previews", "Show the message text in pop-ups. Turn off on shared screens."],
  ];
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        setTitle(null);
        setDept(null);
      }}
      title="Chat settings"
      description="Do not disturb silences everything except @mentions."
      footer={
        <Button
          loading={save.isPending}
          disabled={title === null && dept === null}
          onClick={() => save.mutate({ ...(title !== null ? { title } : {}), ...(dept !== null ? { department: dept } : {}) }, { onSuccess: () => toast.success("Profile saved") })}
        >
          Save profile
        </Button>
      }
    >
      <div className="space-y-4">
        <ul className="divide-y divide-border rounded-xl border border-border">
          {rows.map(([k, label, hint]) => (
            <li key={k} className="flex items-center gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <label htmlFor={`pref-${k}`} className="text-[13.5px] font-medium">{label}</label>
                <p className="text-[12.5px] text-muted-fg">{hint}</p>
              </div>
              <Switch id={`pref-${k}`} checked={prefs[k] !== false} onCheckedChange={() => toggle(k)} />
            </li>
          ))}
        </ul>
        {perm !== "granted" && prefs.desktop !== false && (
          <div className="flex items-center gap-3 rounded-xl bg-info/10 px-3.5 py-3 text-[13px]">
            <span className="flex-1">{perm === "denied" ? "Pop-ups are blocked for this site in the browser's settings." : "Allow the browser to show pop-ups for new messages."}</span>
            {perm !== "denied" && <Button size="sm" variant="secondary" onClick={() => void enableDesktopNotifications().then(() => setPerm(Notification.permission))}>Allow</Button>}
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Job title" htmlFor="prof-title">
            <Input id="prof-title" maxLength={80} value={title ?? data?.profile.title ?? ""} onChange={(e) => setTitle(e.target.value)} placeholder="Team lead" />
          </Field>
          <Field label="Team or department" htmlFor="prof-dept">
            <Input id="prof-dept" maxLength={80} value={dept ?? data?.profile.department ?? ""} onChange={(e) => setDept(e.target.value)} placeholder="Billing" />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}
