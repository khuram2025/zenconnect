import { useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AtSign, Bell, BellOff, Bookmark, ChevronDown, ChevronRight, CircleHelp, Compass, Hash, Heart, Lock, MessageCircle, MessageSquareReply, MessagesSquare, MoreHorizontal, Phone, Pin,
  Plus, Search, Settings2, SquarePen, Star, UserPlus, Users, Video, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useInlineHelp } from "@/components/help/PageHelp";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { ServiceGate } from "@/lib/svc";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { rolesIn, useMe, useTenantId, tenantPath } from "@/lib/session";
import { useMeetNow } from "@/lib/meetings";
import {
  chatUrlNames, collab, collabKey, conversationTitle, enableDesktopNotifications, entryKey, linePresence, otherMember, plainText, urlName, useActivity, useCollab,
  useCollabMe, useConversations, useDirectory, useExtensionState, usePeople, usePresence, useRegistrationsKnown, useSaved, useTeams, useTyping,
  type ActivityItem, type Availability, type Conversation, type DirectoryEntry, type ExtensionState, type Message, type Person, type Presence, type Team,
} from "@/lib/collab";
import { ChatView, GroupAvatar } from "@/components/collab/ChatView";
import { ChannelView } from "@/components/collab/ChannelView";
import { PeoplePicker } from "@/components/collab/PeoplePicker";
import { PresenceAvatar, PresenceLabel, presenceText } from "@/components/collab/presence";
import { ProfileDialog, useCallPerson, useOpenChat, useToggleFavorite } from "@/components/collab/actions";
import { listTime } from "@/components/collab/text";
import { TeamAvatar } from "@/components/collab/bits";
import { AddChannelDialog, BrowseTeamsDialog, CreateTeamDialog, ManageTeamDialog } from "@/components/collab/teams";

/**
 * Team: chats and teams in one place, in the style of workplace chat apps. The left pane lists
 * Favourites, Chats and Teams (each team opens out into its channels) with unread and @mention counts,
 * plus Activity (mentions, replies, reactions) and People (who's free, with call and chat). The right
 * pane shows a chat or a channel. Addresses: /team/<chat>, /team/<team>/<channel>?thread=<post>.
 */

type View = "chat" | "activity" | "people";
type Filter = "all" | "unread" | "chats" | "channels";
const noop = () => () => {};
const ORDER: Record<Availability, number> = { available: 0, busy: 1, dnd: 2, away: 3, offline: 4 };

export function TeamPage() {
  return (
    <ServiceGate service="collab">
      <TeamHome />
    </ServiceGate>
  );
}

/** Readable, unique addresses for teams and, within each team, its channels. */
function teamUrlNames(teams: Team[], convs: Conversation[]) {
  const teamSlug = new Map<string, string>();
  const teamOf = new Map<string, string>();
  for (const t of [...teams].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))) {
    const base = urlName(t.name) || "team";
    let n = base;
    for (let i = 2; teamOf.has(n); i++) n = `${base}-${i}`;
    teamSlug.set(t.id, n);
    teamOf.set(n, t.id);
  }
  const chSlug = new Map<string, string>();
  const chOf = new Map<string, string>(); // "<team id>/<slug>" -> conversation id
  for (const c of [...convs].filter((x) => x.kind === "channel").sort((a, b) => Number(!!b.is_general) - Number(!!a.is_general) || a.created_at.localeCompare(b.created_at))) {
    const base = urlName(c.title ?? "") || "channel";
    let n = base;
    for (let i = 2; chOf.has(`${c.team_id}/${n}`); i++) n = `${base}-${i}`;
    chSlug.set(c.id, n);
    chOf.set(`${c.team_id}/${n}`, c.id);
  }
  return { teamSlug, teamOf, chSlug, chOf };
}

function TeamHome() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const c = useCollab();
  const { cid: param, channel: channelParam } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  const enabled = !!c?.enabled;
  useSyncExternalStore(c?.store.subscribe ?? noop, () => c?.store.version ?? 0);
  const convs = useConversations(tid, enabled);
  const teams = useTeams(tid, enabled);
  const people = usePeople(tid, enabled);
  const dir = useDirectory(tid, enabled);
  const activity = useActivity(tid, enabled);
  const savedQ = useSaved(tid, enabled);
  const saved = useMemo(() => new Set((savedQ.data ?? []).map((m) => m.id)), [savedQ.data]);
  const byId = useMemo(() => new Map((people.data ?? []).map((p) => [p.user_id, p])), [people.data]);
  const teamById = useMemo(() => new Map((teams.data ?? []).map((t) => [t.id, t])), [teams.data]);
  const myUserId = me?.user.id;
  const names = useMemo(() => (convs.data && people.data && myUserId ? chatUrlNames(convs.data, myUserId, byId) : null), [convs.data, people.data, myUserId, byId]);
  const tnames = useMemo(() => (convs.data && teams.data ? teamUrlNames(teams.data, convs.data) : null), [convs.data, teams.data]);

  // What the address points at: a channel (/team/<team>/<channel>), or a chat by name or id.
  let cid: string | undefined;
  if (param && channelParam) {
    const team = tnames?.teamOf.get(param);
    cid = team ? tnames?.chOf.get(`${team}/${channelParam}`) : undefined;
    if (!cid && /^[0-9a-f-]{36}$/i.test(channelParam)) cid = channelParam;
  } else if (param) {
    cid = names?.idOf.get(param) ?? param;
  }
  const pathOf = (conv: Conversation) => {
    if (conv.kind === "channel" && conv.team_id && tnames) {
      const ts = tnames.teamSlug.get(conv.team_id);
      const cs = tnames.chSlug.get(conv.id);
      if (ts && cs) return tenantPath(tid, `team/${ts}/${cs}`);
    }
    return tenantPath(tid, `team/${names?.slugOf.get(conv.id) ?? conv.id}`);
  };
  const threadId = search.get("thread");

  const [view, setView] = useState<View>("chat");
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const dq = useDeferredValue(q.trim());
  const [picker, setPicker] = useState(false);
  const [settings, setSettings] = useState(false);
  const [creating, setCreating] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [addChannelTo, setAddChannelTo] = useState<Team | null>(null);
  const [manage, setManage] = useState<string | null>(null);
  const [profile, setProfile] = useState<Person | null>(null);
  const [lineCard, setLineCard] = useState<DirectoryEntry | null>(null);
  const regKnown = c?.store.registrationsKnown ?? false;
  const roles = me ? rolesIn(me) : new Set<string>();
  const isSupervisor = roles.has("supervisor") || roles.has("tenant_admin");
  const meetNow = useMeetNow(tid);
  const openHelp = useInlineHelp();

  const active = convs.data?.find((x) => x.id === cid) ?? null;
  const single = useQuery({
    queryKey: collabKey(tid, "conversation", cid),
    queryFn: () => collab<Conversation>(tid, `conversations/${cid}`),
    enabled: enabled && !!cid && /^[0-9a-f-]{36}$/i.test(cid) && !!convs.data && !active,
    retry: false,
  });
  const conv = active ?? single.data ?? null;
  // Keep the address readable: a chat by its name, a channel by team and channel names.
  const canonical = active ? pathOf(active) : null;
  useEffect(() => {
    if (canonical && loc.pathname !== canonical && !(names === null || tnames === null)) navigate(`${canonical}${loc.search}`, { replace: true });
  }, [canonical, loc.pathname, loc.search, navigate, names, tnames]);

  const create = useMutation({
    mutationFn: (v: { user_ids: string[]; title?: string; announcement?: boolean }) =>
      collab<Conversation>(tid, "conversations", {
        method: "POST",
        body: v.user_ids.length === 1 && !v.announcement ? { kind: "direct", user_ids: v.user_ids } : { kind: v.announcement ? "announcement" : "group", user_ids: v.user_ids, title: v.title },
      }),
    onSuccess: (conv) => {
      qc.setQueryData<Conversation[]>(collabKey(tid, "conversations"), (old) => (old ? [conv, ...old.filter((x) => x.id !== conv.id)] : old));
      setPicker(false);
      setView("chat");
      navigate(tenantPath(tid, `team/${conv.id}`));
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const save = (m: Message, on: boolean) => {
    void collab(tid, `conversations/${m.conversation_id}/messages/${m.id}/saved`, { method: on ? "PUT" : "DELETE" })
      .then(() => {
        void qc.invalidateQueries({ queryKey: collabKey(tid, "saved") });
        toast.success(on ? "Saved. Find it under Activity > Saved." : "Removed from saved");
      })
      .catch((e) => toast.error(errorText(e)));
  };

  if (!enabled || !me) {
    return (
      <div className="p-6">
        <EmptyState icon={<MessagesSquare />} title="Team chat is for people in this tenant" description="Sign in with an account of this tenant to see colleagues and chat with them." />
      </div>
    );
  }

  const all = convs.data ?? [];
  const chatUnread = all.reduce((n, x) => n + (x.kind !== "channel" && !x.me.muted ? x.me.unread : 0), 0);
  const actUnread = activity.data?.unread ?? 0;
  const online = (dir.data?.items ?? []).filter((x) => !x.is_me && entryPresence(x, c?.store, regKnown).availability !== "offline").length;
  const openEntry = (x: DirectoryEntry) => (x.user_id ? setProfile(entryPerson(x, byId)) : setLineCard(x));
  const openConv = (id: string, thread?: string | null) => {
    const cv = all.find((x) => x.id === id);
    const path = cv ? pathOf(cv) : tenantPath(tid, `team/${id}`);
    navigate(thread ? `${path}?thread=${thread}` : path);
  };
  const setThread = (id: string | null) => {
    const next = new URLSearchParams(search);
    if (id) next.set("thread", id);
    else next.delete("thread");
    setSearch(next, { replace: !id });
  };
  const home = () => navigate(tenantPath(tid, "team"));

  return (
    <div className="grid h-[calc(100vh-56px)] grid-cols-1 md:grid-cols-[330px_1fr]" data-testid="team-page">
      <aside className={cn("flex min-h-0 flex-col border-r border-border bg-card", cid && "hidden md:flex")} aria-label="Chats and teams">
        <div className="space-y-2.5 border-b border-border px-3 pb-3 pt-3.5">
          <div className="flex items-center justify-between px-1">
            <h1 className="text-[18px] font-semibold tracking-tight">Team</h1>
            <div className="flex items-center gap-0.5">
              <Tip label="Meet now">
                <Button size="iconSm" variant="ghost" onClick={() => void meetNow({ title: "Meeting" })} aria-label="Meet now"><Video className="h-4 w-4" /></Button>
              </Tip>
              <Tip label="Chat settings">
                <Button size="iconSm" variant="ghost" onClick={() => setSettings(true)} aria-label="Chat settings"><Settings2 className="h-4 w-4" /></Button>
              </Tip>
              <Tip label="Help (?)">
                <Button size="iconSm" variant="ghost" onClick={openHelp} aria-label="Help" aria-keyshortcuts="?" data-testid="help-button"><CircleHelp className="h-4 w-4" /></Button>
              </Tip>
              <Menu>
                <Tip label="New chat, team or channel">
                  <MenuTrigger asChild>
                    <Button size="iconSm" aria-label="New" data-testid="team-new"><Plus className="h-4 w-4" /></Button>
                  </MenuTrigger>
                </Tip>
                <MenuContent>
                  <MenuItem icon={<SquarePen />} onSelect={() => setPicker(true)}>New chat</MenuItem>
                  <MenuItem icon={<Users />} onSelect={() => setCreating(true)}>Create a team</MenuItem>
                  <MenuItem icon={<Compass />} onSelect={() => setBrowsing(true)}>Join a team</MenuItem>
                </MenuContent>
              </Menu>
            </div>
          </div>
          <div className="grid grid-cols-3 rounded-lg bg-muted p-1" role="tablist" aria-label="Team views">
            {([
              ["chat", "Chat", <MessageCircle key="i" className="h-3.5 w-3.5" />, chatUnread],
              ["activity", "Activity", <Bell key="i" className="h-3.5 w-3.5" />, actUnread],
              ["people", "People", <Users key="i" className="h-3.5 w-3.5" />, 0],
            ] as const).map(([v, label, icon, n]) => (
              <button
                key={v}
                role="tab"
                aria-selected={view === v}
                onClick={() => setView(v)}
                className={cn("relative inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 text-[12.5px] font-medium transition-colors", view === v ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}
              >
                {icon}{label}
                {n > 0 && <span className="rounded-full bg-primary px-1.5 text-[10.5px] font-semibold leading-[16px] text-primary-fg" aria-label={`${n} new`}>{n > 99 ? "99+" : n}</span>}
              </button>
            ))}
          </div>
          {view !== "activity" && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={view === "chat" ? "Search chats, channels and messages" : "Search people, extension, team"} className="h-8 pl-8 pr-8" aria-label="Search" />
              {q && (
                <button className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-fg hover:text-fg" onClick={() => setQ("")} aria-label="Clear search">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
          {view === "chat" && !q && (
            <div className="flex gap-1" role="group" aria-label="Show">
              {(["all", "unread", "chats", "channels"] as const).map((f) => (
                <button key={f} onClick={() => setFilter(f)} aria-pressed={filter === f} className={cn("rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors", filter === f ? "border-primary bg-primary/10 text-primary dark:text-blue-200" : "border-border text-muted-fg hover:bg-muted hover:text-fg")}>
                  {f === "all" ? "All" : f === "unread" ? "Unread" : f === "chats" ? "Chats" : "Channels"}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
          {view === "chat" && (
            <Rail
              tid={tid} myId={me.user.id} convs={convs.data} teams={teams.data ?? []} loading={convs.isLoading || teams.isLoading} people={byId} q={dq} filter={filter}
              activeId={cid ?? null} pathOf={pathOf} onNewChat={() => setPicker(true)} onCreateTeam={() => setCreating(true)} onBrowse={() => setBrowsing(true)}
              onAddChannel={setAddChannelTo} onManage={setManage}
            />
          )}
          {view === "activity" && (
            <ActivityList tid={tid} items={activity.data?.items} loading={activity.isLoading} saved={savedQ.data} convs={all} teams={teamById} people={byId} myId={me.user.id} onOpen={openConv} />
          )}
          {view === "people" && (
            <>
              <div className="px-4 pt-2 text-[11.5px] text-muted-fg">{online} online now</div>
              <PeopleList entries={dir.data?.items} truncated={!!dir.data?.truncated} loading={dir.isLoading} error={dir.error} q={dq} isAdmin={roles.has("tenant_admin")} onOpen={openEntry} />
            </>
          )}
        </div>
      </aside>

      <section className={cn("min-h-0 min-w-0 bg-subtle", !cid && "hidden md:block")}>
        {conv && conv.kind === "channel" ? (
          <ChannelView
            key={conv.id}
            conv={conv}
            team={conv.team_id ? teamById.get(conv.team_id) : undefined}
            people={byId}
            onBack={home}
            onOpenProfile={(uid) => setProfile(byId.get(uid) ?? null)}
            isSupervisor={isSupervisor}
            saved={saved}
            onSave={save}
            onManageTeam={() => conv.team_id && setManage(conv.team_id)}
            threadId={threadId}
            onThread={setThread}
          />
        ) : conv ? (
          <ChatView key={conv.id} conv={conv} people={byId} onBack={home} onOpenProfile={(uid) => setProfile(byId.get(uid) ?? null)} isSupervisor={isSupervisor} saved={saved} onSave={save} />
        ) : cid && (single.isError || (convs.data && !single.isLoading && !active && !single.data)) ? (
          <div className="flex h-full items-center justify-center p-6">
            <EmptyState icon={<MessagesSquare />} title="This chat isn't available" description="It may have been removed, or you are no longer a member." action={<Button variant="secondary" onClick={home}>Back to chats</Button>} />
          </div>
        ) : cid ? (
          <div className="p-6"><Skeleton className="h-full min-h-64" /></div>
        ) : (
          <Welcome name={me.user.display_name} teams={teams.data ?? []} onNew={() => setPicker(true)} onCreateTeam={() => setCreating(true)} onPeople={() => setView("people")} onMeet={() => void meetNow({ title: "Meeting" })} />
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
      <CreateTeamDialog open={creating} onOpenChange={setCreating} people={(people.data ?? []).filter((p) => p.user_id !== me.user.id)} onCreated={() => setView("chat")} />
      <BrowseTeamsDialog open={browsing} onOpenChange={setBrowsing} onJoined={() => setView("chat")} />
      <AddChannelDialog team={addChannelTo} onOpenChange={(v) => !v && setAddChannelTo(null)} onCreated={(cv) => openConv(cv.id)} />
      <ManageTeamDialog teamId={manage} onOpenChange={(v) => !v && setManage(null)} people={byId} onOpenProfile={(uid) => setProfile(byId.get(uid) ?? null)} onLeft={home} />
      <ProfileDialog person={profile} onOpenChange={(v) => !v && setProfile(null)} />
      <LineDialog entry={lineCard} isAdmin={roles.has("tenant_admin")} onOpenChange={(v) => !v && setLineCard(null)} />
      <NotificationSettings tid={tid} open={settings} onOpenChange={setSettings} />
    </div>
  );
}

// ---- the rail: favourites, chats, teams -----------------------------------------------------

function Rail({
  tid, myId, convs, teams, loading, people, q, filter, activeId, pathOf, onNewChat, onCreateTeam, onBrowse, onAddChannel, onManage,
}: {
  tid: string; myId: string; convs: Conversation[] | undefined; teams: Team[]; loading: boolean; people: Map<string, Person>; q: string; filter: Filter;
  activeId: string | null; pathOf: (c: Conversation) => string; onNewChat: () => void; onCreateTeam: () => void; onBrowse: () => void;
  onAddChannel: (t: Team) => void; onManage: (id: string) => void;
}) {
  const navigate = useNavigate();
  const [closed, setClosed] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem("zc.team.closed") ?? "[]") as string[]));
  const toggle = (k: string) =>
    setClosed((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      localStorage.setItem("zc.team.closed", JSON.stringify([...n]));
      return n;
    });
  const teamById = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);
  const s = q.toLowerCase();
  const recent = (a: Conversation, b: Conversation) => (b.last_message_at ?? b.created_at).localeCompare(a.last_message_at ?? a.created_at);
  const all = convs ?? [];
  const isUnread = (x: Conversation) => x.me.unread > 0 || x.me.mention_unread > 0;
  const matchesQ = (x: Conversation) => !s || conversationTitle(x, myId, people).toLowerCase().includes(s) || (x.team_id ? (teamById.get(x.team_id)?.name ?? "").toLowerCase().includes(s) : false);
  const visible = all.filter((x) => (s ? matchesQ(x) : !x.me.hidden || x.id === activeId)).filter((x) => filter !== "unread" || isUnread(x) || x.id === activeId);
  const favs = visible.filter((x) => x.me.pinned && (filter === "all" || filter === "unread" || (filter === "chats") === (x.kind !== "channel"))).sort(recent);
  const chats = visible.filter((x) => x.kind !== "channel" && !x.me.pinned).sort(recent);
  const channelsOf = (team: string) =>
    visible.filter((x) => x.kind === "channel" && x.team_id === team && !x.me.pinned).sort((a, b) => Number(!!b.is_general) - Number(!!a.is_general) || (a.title ?? "").localeCompare(b.title ?? ""));
  const hits = useQuery({
    queryKey: collabKey(tid, "search", q),
    queryFn: () => collab<{ items: Message[] }>(tid, `search?q=${encodeURIComponent(q)}&limit=20`).then((r) => r.items),
    enabled: q.length >= 2,
    staleTime: 10_000,
  });
  const byConv = useMemo(() => new Map(all.map((x) => [x.id, x])), [all]);

  if (loading) return <div className="space-y-2 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-11" />)}</div>;
  if (!all.length && !teams.length && !q) {
    return (
      <EmptyState
        className="py-14"
        icon={<MessageCircle />}
        title="No chats or teams yet"
        description="Message a colleague, or create a team with channels for each topic."
        action={<div className="flex flex-wrap justify-center gap-2"><Button size="sm" onClick={onNewChat}><SquarePen className="h-3.5 w-3.5" />New chat</Button><Button size="sm" variant="secondary" onClick={onCreateTeam}><Users className="h-3.5 w-3.5" />Create a team</Button></div>}
      />
    );
  }
  const row = (x: Conversation) =>
    x.kind === "channel"
      ? <ChannelRow key={x.id} conv={x} team={x.team_id ? teamById.get(x.team_id) : undefined} showTeam={x.me.pinned || !!s} active={x.id === activeId} onClick={() => navigate(pathOf(x))} />
      : <ChatRow key={x.id} conv={x} myId={myId} people={people} active={x.id === activeId} onClick={() => navigate(pathOf(x))} />;
  const showChats = filter !== "channels";
  const showTeams = filter !== "chats";
  const teamList = teams.filter((t) => !s || channelsOf(t.id).length > 0 || t.name.toLowerCase().includes(s));
  return (
    <nav aria-label="Chats and channels" className="pb-6" data-testid="team-rail">
      {favs.length > 0 && (
        <Section id="favs" title="Favourites" closed={closed} toggle={toggle}>
          <ul>{favs.map(row)}</ul>
        </Section>
      )}
      {showChats && (
        <Section id="chats" title="Chats" closed={closed} toggle={toggle} action={<Tip label="New chat"><button onClick={onNewChat} className="rounded p-0.5 text-muted-fg hover:bg-muted hover:text-fg" aria-label="New chat"><SquarePen className="h-3.5 w-3.5" /></button></Tip>}>
          {chats.length ? <ul>{chats.map(row)}</ul> : <p className="px-4 py-2 text-[12.5px] text-muted-fg">{filter === "unread" ? "No unread chats." : s ? "No chats match." : "No chats yet."}</p>}
        </Section>
      )}
      {showTeams && (
        <Section id="teams" title="Teams and channels" closed={closed} toggle={toggle} action={<Tip label="Create or join a team"><button onClick={onCreateTeam} className="rounded p-0.5 text-muted-fg hover:bg-muted hover:text-fg" aria-label="Create a team"><Plus className="h-3.5 w-3.5" /></button></Tip>}>
          {teamList.length === 0 && (
            <div className="px-4 py-2 text-[12.5px] text-muted-fg">
              {s ? "No channels match." : <>You're not in a team yet. <button className="font-medium text-primary hover:underline" onClick={onCreateTeam}>Create one</button> or <button className="font-medium text-primary hover:underline" onClick={onBrowse}>join one</button>.</>}
            </div>
          )}
          <ul>
            {teamList.map((t) => {
              const chs = channelsOf(t.id);
              if (filter === "unread" && !chs.length) return null;
              const open = !closed.has(`t:${t.id}`) || !!s;
              const unread = chs.some((x) => isUnread(x) && !x.me.muted);
              const mentions = chs.reduce((n, x) => n + x.me.mention_unread, 0);
              return (
                <li key={t.id} data-testid="rail-team">
                  <div className="group flex items-center pr-2 hover:bg-muted/60">
                    <button onClick={() => toggle(`t:${t.id}`)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left">
                      {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-fg" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-fg" />}
                      <TeamAvatar name={t.name} color={t.color} size={26} />
                      <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", unread && !open ? "font-semibold" : "font-medium")}>{t.name}</span>
                      {t.visibility === "private" && <Lock className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Private" />}
                      {!open && mentions > 0 && <MentionBadge />}
                    </button>
                    <Menu>
                      <MenuTrigger aria-label={`${t.name} options`} className="rounded p-1 text-muted-fg opacity-0 hover:bg-muted hover:text-fg focus:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100">
                        <MoreHorizontal className="h-4 w-4" />
                      </MenuTrigger>
                      <MenuContent>
                        <MenuItem icon={<Hash />} onSelect={() => onAddChannel(t)}>Add a channel</MenuItem>
                        <MenuItem icon={<UserPlus />} onSelect={() => onManage(t.id)}>{t.my_role === "owner" ? "Add people and manage" : "Members"}</MenuItem>
                        <MenuSeparator />
                        <MenuItem icon={<Settings2 />} onSelect={() => onManage(t.id)}>Manage team</MenuItem>
                      </MenuContent>
                    </Menu>
                  </div>
                  {open && <ul>{chs.map(row)}</ul>}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {q.length >= 2 && (hits.data?.length ?? 0) > 0 && (
        <Section id="hits" title="Messages" closed={new Set()} toggle={() => undefined}>
          <ul>
            {hits.data!.map((h) => {
              const cv = byConv.get(h.conversation_id);
              const sender = h.sender_id === myId ? "You" : people.get(h.sender_id ?? "")?.display_name ?? "Someone";
              return (
                <li key={h.id}>
                  <button className="block w-full px-4 py-2 text-left hover:bg-muted/60" onClick={() => cv && navigate(`${pathOf(cv)}${cv.kind === "channel" ? `?thread=${h.thread_root ?? h.id}` : ""}`)}>
                    <div className="flex items-baseline gap-2 text-[11.5px] text-muted-fg">
                      <span className="min-w-0 flex-1 truncate">{sender}{cv ? ` in ${conversationTitle(cv, myId, people)}` : ""}</span>
                      <span>{listTime(h.created_at)}</span>
                    </div>
                    <div className="line-clamp-2 text-[13px]"><Highlight text={plainText(h.body, (id) => people.get(id)?.display_name ?? "someone")} q={q} /></div>
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
    </nav>
  );
}

function Section({ id, title, closed, toggle, action, children }: { id: string; title: string; closed: Set<string>; toggle: (k: string) => void; action?: ReactNode; children: ReactNode }) {
  const open = !closed.has(id);
  return (
    <div className="pt-2">
      <div className="flex items-center pr-3">
        <button onClick={() => toggle(id)} aria-expanded={open} className="flex flex-1 items-center gap-1 px-3 py-1 text-left text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-fg hover:text-fg">
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}{title}
        </button>
        {action}
      </div>
      {open && children}
    </div>
  );
}

const MentionBadge = () => (
  <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-danger text-white" aria-label="You were mentioned"><AtSign className="h-3 w-3" /></span>
);

function rowClass(active: boolean) {
  return cn(
    "relative flex w-full items-center gap-2.5 py-1.5 pr-3 text-left transition-colors",
    active ? "bg-primary/[0.09] before:absolute before:inset-y-1 before:left-0 before:w-[3px] before:rounded-r before:bg-primary" : "hover:bg-muted/60",
  );
}

/** Highlights the searched words in a result (as text, never HTML). */
function Highlight({ text, q }: { text: string; q: string }) {
  const words = q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.join("|")})`, "gi");
  return <>{text.split(re).map((p, i) => (i % 2 ? <mark key={i} className="rounded bg-warning/25 px-0.5 text-fg">{p}</mark> : <span key={i}>{p}</span>))}</>;
}

function ChannelRow({ conv, team, showTeam, active, onClick }: { conv: Conversation; team: Team | undefined; showTeam: boolean; active: boolean; onClick: () => void }) {
  const unread = conv.me.unread > 0 && !conv.me.muted;
  return (
    <li>
      <button type="button" onClick={onClick} className={cn(rowClass(active), showTeam ? "pl-3" : "pl-[46px]")} aria-current={active ? "true" : undefined} data-testid="rail-channel">
        {showTeam ? <TeamAvatar name={team?.name ?? "Team"} color={team?.color} size={28} /> : <Hash className="h-3.5 w-3.5 shrink-0 text-muted-fg" />}
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-[13px]", unread ? "font-semibold text-fg" : "text-fg/90")}>{conv.title}</span>
          {showTeam && <span className="block truncate text-[11.5px] text-muted-fg">{team?.name}</span>}
        </span>
        {conv.me.muted && <BellOff className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Muted" />}
        {conv.me.mention_unread > 0 ? <MentionBadge /> : unread ? <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-label="New posts" /> : null}
      </button>
    </li>
  );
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
    const body = lm.deleted ? "Message deleted" : lm.preview ? plainText(lm.preview, (id) => people.get(id)?.display_name ?? "someone") : lm.has_files ? "📎 File" : lm.kind === "call" ? "📞 Call" : lm.kind === "meeting" ? "🎥 Meeting" : "";
    preview = who + body;
  } else preview = conv.kind === "direct" ? "Say hello 👋" : conv.topic ?? "New group";
  return (
    <li>
      <button type="button" onClick={onClick} className={cn(rowClass(active), "pl-3")} aria-current={active ? "true" : undefined} data-testid="rail-chat">
        {other ? <PresenceAvatar userId={other} name={title} size={34} /> : <GroupAvatar conv={conv} title={title} size={34} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", unread ? "font-semibold" : "font-medium")}>{title}</span>
            {conv.me.muted && <BellOff className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Muted" />}
            {conv.me.pinned && <Pin className="h-3 w-3 shrink-0 text-muted-fg" aria-label="Pinned" />}
            <span className={cn("shrink-0 text-[11px]", unread && !conv.me.muted ? "font-medium text-primary dark:text-blue-200" : "text-muted-fg")}>{listTime(conv.last_message_at)}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[12.5px]", typing.length ? "italic text-primary dark:text-blue-200" : unread ? "text-fg" : "text-muted-fg")}>{preview}</span>
            {conv.me.mention_unread > 0 && <MentionBadge />}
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

// ---- activity -----------------------------------------------------------------------

function ActivityList({ tid, items, loading, saved, convs, teams, people, myId, onOpen }: {
  tid: string; items: ActivityItem[] | undefined; loading: boolean; saved: Message[] | undefined; convs: Conversation[]; teams: Map<string, Team>;
  people: Map<string, Person>; myId: string; onOpen: (cid: string, thread?: string | null) => void;
}) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<"feed" | "saved">("feed");
  const unread = (items ?? []).filter((x) => x.unread).length;
  // Opening the feed marks it seen (after a moment, so the new items stay marked while you look).
  useEffect(() => {
    if (!unread || tab !== "feed") return;
    const t = setTimeout(() => {
      void collab(tid, "activity/seen", { method: "POST" }).then(() => {
        void qc.invalidateQueries({ queryKey: collabKey(tid, "activity") });
      }).catch(() => {});
    }, 4000);
    return () => clearTimeout(t);
  }, [unread, tab, tid, qc]);
  const byConv = new Map(convs.map((c) => [c.id, c]));
  const names = (id: string) => people.get(id)?.display_name ?? "Someone";
  const where = (cid: string) => {
    const cv = byConv.get(cid);
    if (!cv) return "";
    if (cv.kind === "channel") return `${cv.team_id ? teams.get(cv.team_id)?.name ?? "Team" : "Team"} › ${cv.title}`;
    return conversationTitle(cv, myId, people);
  };
  const open = (m: Message) => {
    const cv = byConv.get(m.conversation_id);
    onOpen(m.conversation_id, cv?.kind === "channel" ? m.thread_root ?? m.id : null);
  };
  return (
    <div data-testid="activity-list">
      <div className="flex gap-1 px-3 pt-2.5" role="group" aria-label="Activity views">
        {(["feed", "saved"] as const).map((x) => (
          <button key={x} onClick={() => setTab(x)} aria-pressed={tab === x} className={cn("rounded-full border px-2.5 py-0.5 text-[12px] font-medium", tab === x ? "border-primary bg-primary/10 text-primary dark:text-blue-200" : "border-border text-muted-fg hover:bg-muted")}>
            {x === "feed" ? "Feed" : "Saved"}
          </button>
        ))}
      </div>
      {tab === "saved" ? (
        !saved?.length ? (
          <EmptyState className="py-12" icon={<Bookmark />} title="Nothing saved yet" description="Use Save this message in a message's menu to keep it here." />
        ) : (
          <ul className="pt-1">
            {saved.map((m) => (
              <li key={m.id}>
                <button onClick={() => open(m)} className="flex w-full gap-2.5 px-3 py-2.5 text-left hover:bg-muted/60">
                  <PresenceAvatar userId={m.sender_id} name={m.sender_id ? names(m.sender_id) : "Someone"} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2 text-[12px] text-muted-fg"><span className="min-w-0 flex-1 truncate"><b className="font-semibold text-fg">{m.sender_id ? names(m.sender_id) : "Someone"}</b> in {where(m.conversation_id)}</span>{listTime(m.created_at)}</span>
                    <span className="line-clamp-2 text-[13px]">{m.subject ? <b className="font-semibold">{m.subject} · </b> : null}{plainText(m.body, names) || "Attachment"}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : loading ? (
        <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14" />)}</div>
      ) : !items?.length ? (
        <EmptyState className="py-12" icon={<Bell />} title="You're all caught up" description="@mentions, replies to your posts and reactions to your messages show up here." />
      ) : (
        <ul className="pt-1">
          {items.map((it) => {
            const actor = it.actor_id ? names(it.actor_id) : "Someone";
            const Icon = it.type === "mention" ? AtSign : it.type === "reply" ? MessageSquareReply : Heart;
            const tone = it.type === "mention" ? "bg-rose-500" : it.type === "reply" ? "bg-sky-500" : "bg-amber-500";
            const verb = it.type === "mention" ? "mentioned you" : it.type === "reply" ? "replied" : `reacted ${it.emoji ?? ""}`;
            return (
              <li key={`${it.type}-${it.message.id}-${it.actor_id}-${it.at}`}>
                <button onClick={() => open(it.message)} className={cn("relative flex w-full gap-2.5 px-3 py-2.5 text-left hover:bg-muted/60", it.unread && "bg-primary/[0.05]")} data-testid="activity-item">
                  {it.unread && <span className="absolute left-1 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary" aria-label="New" />}
                  <span className="relative shrink-0">
                    <PresenceAvatar userId={it.actor_id} name={actor} size={34} />
                    <span className={cn("absolute -left-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full text-white ring-2 ring-card", tone)} aria-hidden><Icon className="h-2.5 w-2.5" /></span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2 text-[12px] text-muted-fg">
                      <span className="min-w-0 flex-1 truncate"><b className="font-semibold text-fg">{actor}</b> {verb}</span>
                      <span className="shrink-0">{listTime(it.at)}</span>
                    </span>
                    <span className="block truncate text-[11.5px] text-muted-fg">{where(it.conversation_id)}</span>
                    <span className={cn("line-clamp-2 text-[13px]", it.unread ? "text-fg" : "text-fg/80")}>{plainText(it.message.body, names) || (it.message.files.length ? "📎 File" : "Message")}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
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

function Welcome({ name, teams, onNew, onCreateTeam, onPeople, onMeet }: { name: string; teams: Team[]; onNew: () => void; onCreateTeam: () => void; onPeople: () => void; onMeet: () => void }) {
  const c = useCollab()!;
  const p = usePresence(c.myId);
  const tiles: Array<{ icon: ReactNode; title: string; text: string; onClick: () => void; tone: string }> = [
    { icon: <SquarePen className="h-5 w-5" />, title: "New chat", text: "Message one person or start a group.", onClick: onNew, tone: "bg-primary/10 text-primary dark:text-blue-200" },
    { icon: <Users className="h-5 w-5" />, title: teams.length ? "Create another team" : "Create a team", text: "Channels for each topic, with threaded posts.", onClick: onCreateTeam, tone: "bg-violet-500/10 text-violet-700 dark:text-violet-300" },
    { icon: <Video className="h-5 w-5" />, title: "Meet now", text: "Start a video meeting and invite people.", onClick: onMeet, tone: "bg-sky-500/10 text-sky-700 dark:text-sky-300" },
    { icon: <Phone className="h-5 w-5" />, title: "Who's available", text: "See presence and call a colleague.", onClick: onPeople, tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  ];
  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 p-8 text-center">
      <PresenceAvatar userId={c.myId} name={name} size={72} presence={p} />
      <div>
        <div className="text-[20px] font-semibold tracking-tight">Welcome, {name.split(" ")[0]}</div>
        <p className="mt-1 max-w-md text-[13.5px] text-muted-fg">
          You're {p ? presenceText(p).toLowerCase() : "connecting"}. Pick a chat or channel on the left, or start something new.
        </p>
      </div>
      <div className="grid w-full max-w-2xl gap-3 sm:grid-cols-2">
        {tiles.map((t) => (
          <button key={t.title} onClick={t.onClick} className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 text-left shadow-sm transition hover:border-primary/40 hover:shadow-md">
            <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl", t.tone)}>{t.icon}</span>
            <span>
              <span className="block text-[14px] font-semibold">{t.title}</span>
              <span className="block text-[12.5px] text-muted-fg">{t.text}</span>
            </span>
          </button>
        ))}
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
