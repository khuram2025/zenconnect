import {usePhone} from "@/lib/phone";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowDownAZ, BookUser, Copy, History, LayoutGrid, List, Mail, MessageCircle, MoreHorizontal, PhoneCall, Plus, Search,
  SlidersHorizontal, Star, UserRound, Users, Video, CalendarPlus, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Avatar, EmptyState, Skeleton } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";
import { api } from "@/lib/api";
import { duration, phone as fmtPhone, relative } from "@/lib/format";
import { useNow } from "@/lib/live";
import {
  linePresence, useCollab, useDirectory, type Availability, type DirectoryEntry as CollabEntry, type Presence,
} from "@/lib/collab";
import { PresenceDot, presenceText, AVAILABILITY_LABEL } from "@/components/collab/presence";
import { useOpenChat, useToggleFavorite } from "@/components/collab/actions";
import { STATUS_LABEL, useCallsWith, useFavorites, usePhonePrefs, type Favorite, type PhonePrefs } from "@/lib/call-history";
import { CallIcon } from "./CallHistoryView";
import { useMeetNow } from "@/lib/meetings";
import { ScheduleDialog } from "@/components/meet/MeetView";

/** One colleague or line, from collab's directory (presence, department) or web-admin's (basic). */
export interface PersonRow {
  key: string;
  extension: string | null;
  name: string;
  label: string | null;
  user_id: string | null;
  title: string | null;
  department: string | null;
  email: string | null;
  /** Favourite: collab favourite (people with an account) or phone favourite (lines). */
  favorite: boolean;
  is_me: boolean;
}

type Filter = "all" | "favorites" | Availability | "on_call";
const STATUS_ORDER: Record<Availability, number> = { available: 0, busy: 1, away: 2, dnd: 3, offline: 4 };

/** Re-renders when anyone's presence or line changes (one subscription for the whole list). */
function useLiveVersion() {
  const c = useCollab();
  const get = () => c?.store.version ?? 0;
  return useSyncExternalStore(c?.store.subscribe ?? (() => () => {}), get, get);
}

export function usePresenceOf() {
  const c = useCollab();
  useLiveVersion();
  const regKnown = !!c?.store.registrationsKnown;
  return (p: Pick<PersonRow, "user_id" | "extension">): Presence | null => {
    if (!c?.enabled) return null;
    if (p.user_id) {
      const live = c.store.presence.get(p.user_id) ?? null;
      if (live) return live;
    }
    if (p.extension) {
      const line = c.store.extensions.get(p.extension) ?? null;
      if (!p.user_id) return linePresence(p.extension, line, regKnown);
      if (line && line.state !== "idle") return linePresence(p.extension, line, regKnown);
    }
    return null;
  };
}

/** The people list for this tenant: collab's directory when collab runs, else the phone directory. */
export function usePeopleRows(tid: string) {
  const c = useCollab();
  const collabDir = useDirectory(tid, !!c?.enabled);
  const fav = useFavorites(tid);
  const basic = useQuery({
    queryKey: ["directory", tid, ""],
    queryFn: () => api<{ items: Array<{ extension: string; name: string; label: string | null; is_me: boolean; user_id: string | null }>; truncated: boolean }>(`/tenants/${tid}/directory?limit=500`),
    enabled: !c?.enabled || collabDir.isError,
    retry: false,
  });
  const rows = useMemo<PersonRow[]>(() => {
    const fromCollab = c?.enabled && collabDir.data;
    if (fromCollab) {
      return collabDir.data!.items.map((e: CollabEntry) => ({
        key: e.user_id ? `u:${e.user_id}` : `x:${e.extension}`,
        extension: e.extension, name: e.name, label: e.label, user_id: e.user_id, title: e.title, department: e.department,
        email: e.email, is_me: e.is_me,
        favorite: e.user_id ? e.favorite : fav.has("extension", e.extension),
      }));
    }
    return (basic.data?.items ?? []).map((e) => ({
      key: `x:${e.extension}`, extension: e.extension, name: e.name, label: e.label, user_id: e.user_id, title: null, department: null,
      email: null, is_me: e.is_me, favorite: fav.has("extension", e.extension),
    }));
  }, [c?.enabled, collabDir.data, basic.data, fav]);
  const loading = c?.enabled ? collabDir.isPending && !collabDir.isError && basic.isPending : basic.isPending;
  const error = c?.enabled ? (collabDir.isError && basic.isError ? basic.error : null) : basic.error;
  return { rows, loading, error, refetch: () => { void collabDir.refetch(); void basic.refetch(); }, fav };
}

export function PeopleView({ tid, ready, onCall, onHistory, initialSearch = "" }: {
  initialSearch?: string;
  tid: string;
  /** The phone can place a call now. */
  ready: boolean;
  onCall: (number: string, name?: string, opts?: { video?: boolean }) => void;
  /** Open the Calls view filtered to this number. */
  onHistory: (number: string) => void;
}) {
  const c = useCollab();
  const { prefs, save } = usePhonePrefs(tid);
  const pp = prefs.people ?? {};
  const view = pp.view ?? "grid";
  const sort = pp.sort ?? "status";
  const showOffline = pp.show_offline ?? true;
  const showPhoneOnly = pp.show_phone_only ?? true;
  const group = pp.group ?? "";
  const setPeople = (p: NonNullable<PhonePrefs["people"]>) => void save({ people: p });

  const [q, setQ] = useState(initialSearch);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<PersonRow | null>(null);
  const [addSpeed, setAddSpeed] = useState(false);
  const { rows, loading, error, refetch, fav } = usePeopleRows(tid);
  const presenceOf = usePresenceOf();
  const toggleCollabFav = useToggleFavorite();
  const { open: openChat } = useOpenChat();
  const meetNow = useMeetNow(tid);
  const [scheduleWith, setScheduleWith] = useState<PersonRow | null>(null);
  // Video: a one-to-one SIP video call to their extension when my browser phone is ready, otherwise
  // a video meeting that rings them (people with an account).
  const {phone:line}=usePhone();
  const canVideo = (p: PersonRow | null) => !line?.call && !!p && !p.is_me && ((ready && !!p.extension) || !!p.user_id);
  const videoCall = (p: PersonRow) => {
    setOpen(null);
    if (ready && p.extension) onCall(p.extension, p.name, { video: true });
    else if (p.user_id) void meetNow({ userIds: [p.user_id], title: `Video call with ${p.name}` });
  };

  const toggleFav = (p: PersonRow) => {
    if (p.user_id && c?.enabled) {
      void toggleCollabFav({ user_id: p.user_id, favorite: p.favorite } as Parameters<typeof toggleCollabFav>[0]);
    } else if (p.extension) {
      void fav.set("extension", p.extension, !p.favorite);
    }
  };

  const departments = useMemo(() => [...new Set(rows.map((r) => r.department).filter((d): d is string => !!d))].sort(), [rows]);
  const people = rows.filter((r) => !r.is_me);

  const avail = (p: PersonRow): Availability => presenceOf(p)?.availability ?? "offline";
  const counts = (() => {
    const n = { available: 0, busy: 0, away: 0, dnd: 0, offline: 0, on_call: 0, favorites: 0 };
    for (const p of people) {
      const pr = presenceOf(p);
      n[pr?.availability ?? "offline"]++;
      if (pr?.activity === "on_call" || pr?.activity === "on_hold") n.on_call++;
      if (p.favorite) n.favorites++;
    }
    return n;
  })(); // every render: presence changes re-render through useLiveVersion

  const term = q.trim().toLowerCase();
  const shown = people
    .filter((p) => {
      if (term && ![p.name, p.extension, p.label, p.department, p.title, p.email].some((v) => v?.toLowerCase().includes(term))) return false;
      if (group === "__phone_only" ? !!p.user_id : group && p.department !== group) return false;
      if (!showPhoneOnly && !p.user_id && group !== "__phone_only") return false;
      const a = avail(p);
      if (!showOffline && a === "offline" && filter !== "offline" && !term) return false;
      if (filter === "favorites") return p.favorite;
      if (filter === "on_call") { const act = presenceOf(p)?.activity; return act === "on_call" || act === "on_hold"; }
      if (filter !== "all") return a === filter;
      return true;
    })
    .sort((a, b) => {
      if (sort === "status") {
        const d = STATUS_ORDER[avail(a)] - STATUS_ORDER[avail(b)];
        if (d) return d;
      }
      if (sort === "extension") return (a.extension ?? "~").localeCompare(b.extension ?? "~", undefined, { numeric: true });
      return a.name.localeCompare(b.name);
    });
  const favs = filter === "all" && !term ? shown.filter((p) => p.favorite) : [];
  const speedDials = fav.items.filter((f) => f.kind === "number");

  const chips: Array<{ id: Filter; label: string; n: number; dot?: Availability; icon?: ReactNode }> = [
    { id: "all", label: "Everyone", n: people.length, icon: <Users className="h-3.5 w-3.5" /> },
    { id: "favorites", label: "Favourites", n: counts.favorites + speedDials.length, icon: <Star className="h-3.5 w-3.5" /> },
    ...(c?.enabled ? ([
      { id: "available", label: "Available", n: counts.available, dot: "available" },
      { id: "on_call", label: "On a call", n: counts.on_call, dot: "busy" },
      { id: "away", label: "Away", n: counts.away, dot: "away" },
      { id: "dnd", label: "Do not disturb", n: counts.dnd, dot: "dnd" },
      { id: "offline", label: "Offline", n: counts.offline, dot: "offline" },
    ] as const) : []),
  ];

  const card = (p: PersonRow) => (
    <li key={p.key} className="list-none"><PersonCard p={p} presence={presenceOf(p)} view={view} ready={ready} chat={!!(c?.enabled && p.user_id)}
      onOpen={() => setOpen(p)} onCall={() => p.extension && onCall(p.extension, p.name)} onChat={() => p.user_id && void openChat(p.user_id)}
      onFav={() => toggleFav(p)} onHistory={() => p.extension && onHistory(p.extension)}
      onVideo={canVideo(p) ? () => videoCall(p) : undefined} onSchedule={p.user_id ? () => setScheduleWith(p) : undefined} /></li>
  );

  return (
    <div className="space-y-3" data-testid="people-view">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <label htmlFor="people-search" className="sr-only">Search people</label>
          <Input id="people-search" type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                (document.querySelector("[data-testid=dir-list] [data-dir-call]:not(:disabled)") as HTMLElement | null)?.focus();
                return;
              }
              if (e.key !== "Enter") return;
              e.preventDefault();
              const first = shown[0];
              if (first?.extension) onCall(first.extension, first.name);
              else if (/^\+?[0-9*#]{2,20}$/.test(q.trim())) onCall(q.trim());
            }}
            placeholder="Search name, extension, department, or type a number (Enter calls)" className="h-10 pl-9" data-testid="dir-search" />
        </div>
        {(departments.length > 0 || rows.some((r) => !r.user_id)) && (
          <select aria-label="Group" value={group} onChange={(e) => setPeople({ group: e.target.value })} data-testid="people-group"
            className="h-10 rounded-lg border border-input bg-card px-3 text-[13px] focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15">
            <option value="">All departments</option>
            {departments.map((d) => <option key={d} value={d}>{d}</option>)}
            {rows.some((r) => !r.user_id) && <option value="__phone_only">Phones without a user</option>}
          </select>
        )}
        <div className="flex rounded-lg border border-border p-0.5" role="group" aria-label="Layout">
          {([["grid", LayoutGrid, "Cards"], ["list", List, "List"]] as const).map(([v, I, l]) => (
            <Tip key={v} label={l}>
              <button type="button" aria-pressed={view === v} aria-label={l} onClick={() => setPeople({ view: v })}
                className={cn("flex h-8 w-8 items-center justify-center rounded-md", view === v ? "bg-primary/10 text-primary" : "text-muted-fg hover:text-fg")}>
                <I className="h-4 w-4" />
              </button>
            </Tip>
          ))}
        </div>
        <Menu>
          <MenuTrigger asChild>
            <Button variant="secondary" size="sm" className="h-10" aria-label="View options" data-testid="people-options"><SlidersHorizontal className="h-4 w-4" />View</Button>
          </MenuTrigger>
          <MenuContent>
            <MenuLabel>Sort by</MenuLabel>
            {([["status", "Status (available first)"], ["name", "Name"], ["extension", "Extension"]] as const).map(([v, l]) => (
              <MenuItem key={v} onSelect={() => setPeople({ sort: v })} icon={<ArrowDownAZ className={cn("h-4 w-4", sort !== v && "opacity-0")} />}>{l}</MenuItem>
            ))}
            <MenuSeparator />
            <div className="space-y-2 px-2.5 py-1.5 text-[13px]" onClick={(e) => e.stopPropagation()}>
              <label className="flex items-center justify-between gap-6">Show offline people<Switch checked={showOffline} onCheckedChange={(v) => setPeople({ show_offline: v })} /></label>
              <label className="flex items-center justify-between gap-6">Show phones without a user<Switch checked={showPhoneOnly} onCheckedChange={(v) => setPeople({ show_phone_only: v })} /></label>
            </div>
          </MenuContent>
        </Menu>
      </div>

      {/* Presence summary: each chip is a filter */}
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Show">
        {chips.map((ch) => (
          <button key={ch.id} type="button" role="radio" aria-checked={filter === ch.id} onClick={() => setFilter(ch.id)} data-testid={`people-filter-${ch.id}`}
            className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors",
              filter === ch.id ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-card text-muted-fg hover:text-fg")}>
            {ch.dot ? <PresenceDot availability={ch.dot} size={8} /> : ch.icon}
            {ch.label}
            <span className="tabular rounded-full bg-muted px-1.5 text-[11px] text-muted-fg">{ch.n}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <div className={cn(view === "grid" ? "grid gap-3 sm:grid-cols-2 xl:grid-cols-3" : "space-y-2")} role="status" aria-busy="true" aria-label="Loading people">
          {[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className={view === "grid" ? "h-40" : "h-14"} />)}
        </div>
      ) : error ? (
        <div role="alert" className="rounded-lg border border-danger/25 bg-danger/5 p-3 text-[13px] text-danger">
          Couldn't load the directory. <button type="button" className="font-medium underline" onClick={refetch}>Retry</button>
        </div>
      ) : (
        <>
          {(filter === "favorites" || (filter === "all" && !term)) && speedDials.length > 0 && (
            <Section title="Speed dial" count={speedDials.length}>
              <div className="flex flex-wrap gap-2">
                {speedDials.map((f) => <SpeedDial key={f.value} f={f} ready={ready} onCall={onCall} onRemove={() => void fav.set("number", f.value, false)} />)}
                <button type="button" onClick={() => setAddSpeed(true)} className="inline-flex items-center gap-1.5 rounded-xl border border-dashed border-border px-3 py-2 text-[12.5px] text-muted-fg hover:border-primary/40 hover:text-primary">
                  <Plus className="h-3.5 w-3.5" />Add number
                </button>
              </div>
            </Section>
          )}
          {favs.length > 0 && (
            <Section title="Favourites" count={favs.length}>
              <ul aria-label="Favourites" onKeyDown={(e) => rowKeys(e)} className={cn(view === "grid" ? "grid gap-3 sm:grid-cols-2 xl:grid-cols-3" : "divide-y divide-border rounded-xl border border-border")}>{favs.map(card)}</ul>
            </Section>
          )}
          <Section title={filter === "all" ? (favs.length ? "Everyone else" : null) : chips.find((x) => x.id === filter)?.label ?? null} count={shown.length - favs.length}
            action={filter === "favorites" || speedDials.length === 0 ? <Button size="sm" variant="ghost" onClick={() => setAddSpeed(true)}><Plus className="h-3.5 w-3.5" />Speed dial</Button> : undefined}>
            {shown.length - favs.length === 0 && favs.length ? (
              <p className="text-[12.5px] text-muted-fg">Everyone here is a favourite.</p>
            ) : shown.length === 0 ? (
              <EmptyState icon={<BookUser className="h-5 w-5" />}
                title={term ? "No one matches" : filter === "favorites" ? "No favourites yet" : people.length ? "Nobody here right now" : "No colleagues yet"}
                description={term ? `Nothing for "${q.trim()}". Press Enter to dial it as a number.` : filter === "favorites" ? "Star people to keep them at the top. Add outside numbers as speed dials." : people.length ? "Try another filter." : "Extensions your admin adds show up here."} />
            ) : (
              <ul aria-label="People" onKeyDown={(e) => rowKeys(e)} className={cn(view === "grid" ? "grid gap-3 sm:grid-cols-2 xl:grid-cols-3" : "divide-y divide-border rounded-xl border border-border")} data-testid="dir-list">
                {(favs.length ? shown.filter((p) => !p.favorite) : shown).map(card)}
              </ul>
            )}
          </Section>
        </>
      )}

      <PersonDialog tid={tid} p={open} presence={open ? presenceOf(open) : null} ready={ready} onOpenChange={(v) => !v && setOpen(null)}
        onCall={(n,name)=>{setOpen(null);onCall(n,name)}} onChat={(id) => void openChat(id)} onFav={() => { if (open) { toggleFav(open); setOpen({ ...open, favorite: !open.favorite }); } }}
        onHistory={(n) => { setOpen(null); onHistory(n); }} chat={!!(c?.enabled && open?.user_id)}
        onVideo={open && canVideo(open) ? () => videoCall(open) : undefined} onSchedule={open?.user_id ? () => { setScheduleWith(open); setOpen(null); } : undefined} />
      {scheduleWith?.user_id && (
        <ScheduleDialog tid={tid} meeting={null} onClose={() => setScheduleWith(null)} preset={[{ user_id: scheduleWith.user_id, name: scheduleWith.name, role: "attendee" }]} />
      )}
      <SpeedDialDialog open={addSpeed} onOpenChange={setAddSpeed} onSave={(n, l) => { void fav.set("number", n, true, l); setAddSpeed(false); toast.success("Speed dial added"); }} />
    </div>
  );
}

/** Up / Down (and Home / End) move between the Call buttons of a list. */
function rowKeys(e: React.KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-dir-call]:not(:disabled)"));
  const i = items.indexOf(document.activeElement as HTMLElement);
  if (!items.length || i < 0) return;
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
  e.preventDefault();
  items[next]?.focus();
}

function Section({ title, count, action, children }: { title: string | null; count?: number; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      {(title || action) && (
        <div className="flex items-center justify-between">
          {title ? <h3 className="text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">{title}{count !== undefined && <span className="ml-1.5 font-normal">{count}</span>}</h3> : <span />}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

const RING: Record<Availability, string> = {
  available: "ring-emerald-500/70",
  busy: "ring-rose-500/70",
  dnd: "ring-rose-600/70",
  away: "ring-amber-400/80",
  offline: "ring-slate-300 dark:ring-slate-600",
};

function OnCallFor({ since }: { since: string }) {
  const now = useNow();
  return <span className="tabular">{duration(Math.max(0, Math.floor((now - Date.parse(since)) / 1000)))}</span>;
}

function PersonCard({ p, presence, view, ready, chat, onOpen, onCall, onChat, onFav, onHistory, onVideo, onSchedule }: {
  p: PersonRow; presence: Presence | null; view: "grid" | "list"; ready: boolean; chat: boolean;
  onOpen: () => void; onCall: () => void; onChat: () => void; onFav: () => void; onHistory: () => void;
  onVideo?: () => void; onSchedule?: () => void;
}) {
  const a = presence?.availability ?? "offline";
  const busy = presence?.activity === "on_call" || presence?.activity === "on_hold";
  const status = presence ? presenceText(presence) : p.user_id ? "Offline" : null;
  const sub = [p.title, p.department].filter(Boolean).join(" · ") || p.label;
  const more = (
    <Menu>
      <MenuTrigger asChild>
        <button type="button" aria-label={`More for ${p.name}`} className="flex h-8 w-8 items-center justify-center rounded-full text-muted-fg hover:bg-muted hover:text-fg"><MoreHorizontal className="h-4 w-4" /></button>
      </MenuTrigger>
      <MenuContent>
        <MenuItem icon={<UserRound className="h-4 w-4" />} onSelect={onOpen}>Open profile</MenuItem>
        {onVideo && <MenuItem icon={<Video className="h-4 w-4" />} onSelect={onVideo}>Video call</MenuItem>}
        {onSchedule && <MenuItem icon={<CalendarPlus className="h-4 w-4" />} onSelect={onSchedule}>Schedule a meeting</MenuItem>}
        {p.extension && <MenuItem icon={<History className="h-4 w-4" />} onSelect={onHistory}>Calls with {p.name.split(" ")[0]}</MenuItem>}
        {p.extension && <MenuItem icon={<Copy className="h-4 w-4" />} onSelect={() => { void navigator.clipboard?.writeText(p.extension!); toast.success("Extension copied"); }}>Copy extension</MenuItem>}
        {p.email && <MenuItem icon={<Mail className="h-4 w-4" />} onSelect={() => { window.location.href = `mailto:${p.email}`; }}>Send e-mail</MenuItem>}
        <MenuSeparator />
        <MenuItem icon={<Star className="h-4 w-4" />} onSelect={onFav}>{p.favorite ? "Remove from favourites" : "Add to favourites"}</MenuItem>
      </MenuContent>
    </Menu>
  );
  const actions = (
    <div className="flex items-center justify-center gap-1">
      <Tip label={ready ? `Call ${p.extension}` : "The phone is not connected"}>
        <span>
          <button type="button" data-dir-call="" disabled={!ready || !p.extension} onClick={onCall} aria-label={`Call ${p.name}, extension ${p.extension}`}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-success/10 text-success transition hover:bg-success hover:text-white disabled:opacity-40 disabled:hover:bg-success/10 disabled:hover:text-success">
            <PhoneCall className="h-4 w-4" />
          </button>
        </span>
      </Tip>
      {onVideo && (
        <Tip label="Video call">
          <button type="button" onClick={onVideo} aria-label={`Video call ${p.name}`} data-testid="person-video" className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-500/10 text-sky-600 transition hover:bg-sky-500 hover:text-white dark:text-sky-400">
            <Video className="h-4 w-4" />
          </button>
        </Tip>
      )}
      {chat && (
        <Tip label="Chat">
          <button type="button" onClick={onChat} aria-label={`Chat with ${p.name}`} className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-primary transition hover:bg-primary hover:text-primary-fg">
            <MessageCircle className="h-4 w-4" />
          </button>
        </Tip>
      )}
      <Tip label={p.favorite ? "Remove from favourites" : "Add to favourites"}>
        <button type="button" onClick={onFav} aria-pressed={p.favorite} aria-label={p.favorite ? `Remove ${p.name} from favourites` : `Add ${p.name} to favourites`}
          className={cn("flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-amber-400/15", p.favorite ? "text-amber-500" : "text-muted-fg")}>
          <Star className={cn("h-4 w-4", p.favorite && "fill-current")} />
        </button>
      </Tip>
      {view==="list" && more}
    </div>
  );

  if (view === "list") {
    return (
      <div className="flex flex-col items-stretch gap-3 px-3 py-2.5 hover:bg-muted/40 sm:flex-row sm:items-center" data-testid="person-row">
        <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <span className={cn("relative rounded-full ring-2 ring-offset-2 ring-offset-card", RING[a])}><Avatar name={p.name} size={34} /></span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 truncate text-[13.5px] font-medium">{p.name}{p.favorite && <Star className="h-3 w-3 fill-amber-400 text-amber-400" />}</span>
            <span className="block truncate text-[12px] text-muted-fg">
              <span className="font-mono">{p.extension ?? "No extension"}</span>{sub && <> · {sub}</>}
            </span>
          </span>
          {status && (
            <span className={cn("hidden max-w-[220px] items-center gap-1.5 truncate text-[12px] sm:inline-flex", busy ? "text-rose-600 dark:text-rose-400" : "text-muted-fg")}>
              <PresenceDot availability={a} size={8} />{status}{busy && presence?.on_call_since && <> · <OnCallFor since={presence.on_call_since} /></>}
            </span>
          )}
        </button>
        {actions}
      </div>
    );
  }
  return (
    <div className={cn("group relative flex flex-col items-center rounded-2xl border bg-card px-3 pb-3 pt-4 text-center shadow-card transition hover:-translate-y-0.5 hover:shadow-pop",
      busy ? "border-rose-300/60 dark:border-rose-500/30" : "border-border")} data-testid="person-card">
      <div className="absolute right-2 top-2">{more}</div>
      {p.favorite && <Star className="absolute left-3 top-3 h-3.5 w-3.5 fill-amber-400 text-amber-400" aria-label="Favourite" />}
      <button type="button" onClick={onOpen} className="flex flex-col items-center gap-1.5">
        <span className={cn("relative rounded-full ring-[3px] ring-offset-2 ring-offset-card", RING[a])}>
          <Avatar name={p.name} size={52} />
          <span className="absolute -bottom-0.5 -right-0.5 flex rounded-full bg-card p-[2px]"><PresenceDot availability={a} size={13} pulse={presence?.activity === "ringing"} /></span>
        </span>
        <span className="mt-1 max-w-full truncate text-[14px] font-semibold">{p.name}</span>
      </button>
      <div className="flex max-w-full items-center gap-1.5 truncate text-[12px] text-muted-fg">
        <span className="rounded bg-muted px-1.5 font-mono text-[11.5px] text-fg">{p.extension ?? "—"}</span>
        {sub && <span className="truncate">{sub}</span>}
      </div>
      <div className={cn("mt-1 flex h-5 max-w-full items-center gap-1 truncate text-[12px]", busy ? "font-medium text-rose-600 dark:text-rose-400" : a === "available" ? "text-emerald-600 dark:text-emerald-400" : "text-muted-fg")}>
        {status ?? " "}{busy && presence?.on_call_since && <> · <OnCallFor since={presence.on_call_since} /></>}
      </div>
      <div className="mt-2">{actions}</div>
    </div>
  );
}

function SpeedDial({ f, ready, onCall, onRemove }: { f: Favorite; ready: boolean; onCall: (n: string, name?: string) => void; onRemove: () => void }) {
  return (
    <div className="group flex items-center gap-2 rounded-xl border border-border bg-card py-1.5 pl-3 pr-1.5 shadow-card">
      <div className="min-w-0">
        <div className="truncate text-[13px] font-medium">{f.label ?? fmtPhone(f.value)}</div>
        {f.label && <div className="font-mono text-[11.5px] text-muted-fg">{fmtPhone(f.value)}</div>}
      </div>
      <button type="button" disabled={!ready} onClick={() => onCall(f.value, f.label ?? undefined)} aria-label={`Call ${f.label ?? f.value}`}
        className="flex h-8 w-8 items-center justify-center rounded-full bg-success/10 text-success hover:bg-success hover:text-white disabled:opacity-40"><PhoneCall className="h-4 w-4" /></button>
      <button type="button" onClick={onRemove} aria-label={`Remove speed dial ${f.label ?? f.value}`} className="flex h-8 w-6 items-center justify-center text-muted-fg opacity-0 hover:text-danger group-hover:opacity-100 focus:opacity-100"><X className="h-3.5 w-3.5" /></button>
    </div>
  );
}

function SpeedDialDialog({ open, onOpenChange, onSave, initial }: { open: boolean; onOpenChange: (v: boolean) => void; onSave: (n: string, label: string | null) => void; initial?: string }) {
  const [n, setN] = useState(initial ?? "");
  const [l, setL] = useState("");
  useEffect(() => { if (open) { setN(initial ?? ""); setL(""); } }, [open, initial]);
  const ok = /^\+?[0-9*#]{2,20}$/.test(n.trim());
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Add a speed dial" description="An outside number you call often. It shows under Favourites."
      footer={<><Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={!ok} onClick={() => onSave(n.trim(), l.trim() || null)} data-testid="speed-save">Save</Button></>}>
      <div className="space-y-3">
        <label className="block space-y-1 text-[13px] font-medium">Name<Input value={l} onChange={(e) => setL(e.target.value)} maxLength={80} placeholder="e.g. Head office" /></label>
        <label className="block space-y-1 text-[13px] font-medium">Number<Input value={n} inputMode="tel" onChange={(e) => setN(e.target.value.replace(/[^0-9*#+]/g, ""))} placeholder="+971 4 555 0000" className="font-mono" data-testid="speed-number" /></label>
      </div>
    </Dialog>
  );
}

export { SpeedDialDialog };

function PersonDialog({ tid, p, presence, ready, chat, onOpenChange, onCall, onChat, onFav, onHistory, onVideo, onSchedule }: {
  tid: string; p: PersonRow | null; presence: Presence | null; ready: boolean; chat: boolean;
  onOpenChange: (v: boolean) => void; onCall: (n: string, name?: string) => void; onChat: (id: string) => void; onFav: () => void; onHistory: (n: string) => void;
  onVideo?: () => void; onSchedule?: () => void;
}) {
  const calls = useCallsWith(tid, p?.extension, 6);
  if (!p) return null;
  const a = presence?.availability ?? "offline";
  return (
    <Dialog open={!!p} onOpenChange={onOpenChange} title={<span className="sr-only">{p.name}</span>}>
      <div className="-mt-4 flex flex-col items-center text-center" data-testid="person-dialog">
        <span className={cn("relative rounded-full ring-4 ring-offset-2 ring-offset-card", RING[a])}><Avatar name={p.name} size={76} /></span>
        <div className="mt-3 text-[18px] font-semibold">{p.name}</div>
        <div className="text-[13px] text-muted-fg">{[p.title, p.department].filter(Boolean).join(" · ") || p.label || " "}</div>
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-[12.5px]">
          <PresenceDot availability={a} size={9} />{presence ? presenceText(presence) : p.user_id ? AVAILABILITY_LABEL.offline : "Phone line"}
        </div>
        {presence?.last_seen_at && a === "offline" && <div className="mt-1 text-[12px] text-muted-fg">Last seen {relative(presence.last_seen_at)}</div>}
        <div className="mt-4 flex gap-2">
          <Button variant="success" disabled={!ready || !p.extension} onClick={() => p.extension && onCall(p.extension, p.name)}><PhoneCall className="h-4 w-4" />Call {p.extension}</Button>
          {onVideo && <Button variant="secondary" onClick={onVideo} data-testid="person-dialog-video"><Video className="h-4 w-4" />Video</Button>}
          {chat && <Button variant="secondary" onClick={() => p.user_id && onChat(p.user_id)}><MessageCircle className="h-4 w-4" />Chat</Button>}
          {onSchedule && <Button variant="secondary" onClick={onSchedule} aria-label={`Schedule a meeting with ${p.name}`}><CalendarPlus className="h-4 w-4" /></Button>}
          <Button variant="secondary" onClick={onFav} aria-pressed={p.favorite}><Star className={cn("h-4 w-4", p.favorite && "fill-amber-400 text-amber-400")} />{p.favorite ? "Favourite" : "Add to favourites"}</Button>
        </div>
      </div>
      <dl className="mt-5 grid grid-cols-[110px_1fr] gap-y-2 rounded-xl bg-muted/50 p-3 text-[13px]">
        <dt className="text-muted-fg">Extension</dt><dd className="font-mono">{p.extension ?? "None"}</dd>
        {p.email && <><dt className="text-muted-fg">E-mail</dt><dd className="truncate"><a className="text-primary hover:underline" href={`mailto:${p.email}`}>{p.email}</a></dd></>}
        {presence?.clients?.length ? <><dt className="text-muted-fg">Signed in on</dt><dd>{presence.clients.join(", ")}</dd></> : null}
        {presence?.phone_online !== undefined && presence?.phone_online !== null && <><dt className="text-muted-fg">Phone</dt><dd>{presence.phone_online ? "Online" : "Offline"}</dd></>}
      </dl>
      {p.extension && (
        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between">
            <h4 className="text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">Recent calls with {p.name.split(" ")[0]}</h4>
            <button type="button" className="text-[12px] font-medium text-primary hover:underline" onClick={() => onHistory(p.extension!)}>See all</button>
          </div>
          {calls.isPending ? <Skeleton className="h-16" /> : !calls.data?.items.length ? (
            <p className="text-[12.5px] text-muted-fg">{calls.isError ? "Call history is not available." : "No calls yet."}</p>
          ) : (
            <ul className="space-y-1">
              {calls.data.items.map((i) => (
                <li key={i.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] hover:bg-muted/60">
                  <CallIcon item={i} size="sm" />
                  <span className="flex-1">{i.direction === "incoming" ? "Incoming" : "Outgoing"} · <span className={cn(i.status === "missed" && "text-danger")}>{STATUS_LABEL[i.status]}</span></span>
                  {i.talk_seconds > 0 && <Badge>{duration(i.talk_seconds)}</Badge>}
                  <span className="text-muted-fg">{relative(i.started_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Dialog>
  );
}

