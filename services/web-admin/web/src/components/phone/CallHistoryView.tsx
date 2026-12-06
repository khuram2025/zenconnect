import { useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ArrowDownLeft, ArrowUpRight, CalendarDays, Clock, Copy, Disc3, Download, Eraser, Filter, Hash, History, MessageCircle, MoreHorizontal,
  PhoneCall, PhoneMissed, PhoneOff, RefreshCw, Search, Star, Trash2, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Avatar, EmptyState, Skeleton } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { RecordingPlayer } from "@/components/RecordingPlayer";
import { cn } from "@/lib/cn";
import { ApiError, errorText } from "@/lib/api";
import { duration, phone as fmtPhone, shortDuration } from "@/lib/format";
import { useCollab } from "@/lib/collab";
import { PresenceDot, presenceText } from "@/components/collab/presence";
import { useOpenChat } from "@/components/collab/actions";
import {
  STATUS_LABEL, causeText, historyCsv, useCallSummary, useCallsWith, useClearHistory, useFavorites, useHideCall, useMarkSeen, useMyCalls,
  usePhonePrefs, type CallType, type HistoryFilters, type HistoryItem,
} from "@/lib/call-history";
import { usePresenceOf } from "./PeopleView";

const TYPES: Array<{ id: CallType; label: string; icon: typeof History }> = [
  { id: "all", label: "All", icon: History },
  { id: "missed", label: "Missed", icon: PhoneMissed },
  { id: "incoming", label: "Incoming", icon: ArrowDownLeft },
  { id: "outgoing", label: "Outgoing", icon: ArrowUpRight },
];

type DatePreset = "any" | "today" | "yesterday" | "7d" | "30d" | "custom";
const DATE_LABEL: Record<DatePreset, string> = { any: "Any time", today: "Today", yesterday: "Yesterday", "7d": "Last 7 days", "30d": "Last 30 days", custom: "Custom range" };

function range(p: DatePreset, from: string, to: string): { from: string | null; to: string | null } {
  const day = (offset: number) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offset); return d; };
  switch (p) {
    case "today": return { from: day(0).toISOString(), to: null };
    case "yesterday": return { from: day(-1).toISOString(), to: day(0).toISOString() };
    case "7d": return { from: day(-6).toISOString(), to: null };
    case "30d": return { from: day(-29).toISOString(), to: null };
    case "custom": {
      const f = from ? new Date(`${from}T00:00:00`) : null;
      const t = to ? new Date(`${to}T00:00:00`) : null;
      if (t) t.setDate(t.getDate() + 1);
      return { from: f?.toISOString() ?? null, to: t?.toISOString() ?? null };
    }
    default: return { from: null, to: null };
  }
}

function dayHeading(iso: string) {
  const d = new Date(iso);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Direction / result icon: green in, blue out, red missed, grey not reached. */
export function CallIcon({ item, size = "md" }: { item: Pick<HistoryItem, "direction" | "status">; size?: "sm" | "md" | "lg" }) {
  const missed = item.status === "missed";
  const failed = item.status === "no_answer" || item.status === "busy" || item.status === "failed";
  const Icon = missed ? PhoneMissed : failed ? PhoneOff : item.direction === "incoming" ? ArrowDownLeft : ArrowUpRight;
  const cls = missed ? "bg-danger/10 text-danger" : failed ? "bg-muted text-muted-fg" : item.direction === "incoming" ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" : "bg-sky-500/10 text-sky-600 dark:text-sky-400";
  return (
    <span className={cn("flex shrink-0 items-center justify-center rounded-full", cls, size === "sm" ? "h-6 w-6" : size === "lg" ? "h-10 w-10" : "h-8 w-8")} aria-hidden>
      <Icon className={size === "sm" ? "h-3 w-3" : size === "lg" ? "h-[18px] w-[18px]" : "h-4 w-4"} />
    </span>
  );
}

const who = (i: HistoryItem) => i.party.name ?? (i.party.number ? fmtPhone(i.party.number) : "Unknown caller");

export function CallHistoryView({ tid, ready, onCall, focusNumber, onFocusConsumed }: {
  tid: string;
  ready: boolean;
  onCall: (number: string, name?: string) => void;
  /** Show only calls with this number (from People: "Calls with ..."). */
  focusNumber: string | null;
  onFocusConsumed: () => void;
}) {
  const { prefs, save } = usePhonePrefs(tid);
  const [type, setType] = useState<CallType>(prefs.calls?.default_type ?? "all");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [preset, setPreset] = useState<DatePreset>("any");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [scope, setScope] = useState<HistoryFilters["scope"]>("all");
  const [minSeconds, setMinSeconds] = useState(0);
  const [recorded, setRecorded] = useState(false);
  const [withNumber, setWith] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showFilters, setShowFilters] = useState(false);

  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  useEffect(() => {
    if (focusNumber) { setWith(focusNumber); setType("all"); onFocusConsumed(); }
  }, [focusNumber, onFocusConsumed]);

  const dates = range(preset, customFrom, customTo);
  const filters: HistoryFilters = { type, scope, q: term, from: dates.from, to: dates.to, with: withNumber, min_seconds: minSeconds, recorded };
  const list = useMyCalls(tid, filters);
  const summary = useCallSummary(tid);
  const seen = useMarkSeen(tid);
  const hide = useHideCall(tid);
  const clear = useClearHistory(tid);
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const current = items.find((i) => i.id === selected) ?? null;

  // Looking at the list counts as seeing the missed calls.
  const missedNew = summary.data?.missed_new ?? 0;
  useEffect(() => {
    if (missedNew > 0 && list.isSuccess) { const t = setTimeout(() => seen.mutate(), 1500); return () => clearTimeout(t); }
  }, [missedNew, list.isSuccess]); // eslint-disable-line react-hooks/exhaustive-deps

  const noExtension = list.error instanceof ApiError && list.error.code === "no_extension";
  const active: Array<{ label: string; clear: () => void }> = [
    ...(withNumber ? [{ label: `With ${withNumber}`, clear: () => setWith(null) }] : []),
    ...(preset !== "any" ? [{ label: preset === "custom" ? `${customFrom || "…"} to ${customTo || "…"}` : DATE_LABEL[preset], clear: () => setPreset("any") }] : []),
    ...(scope !== "all" ? [{ label: scope === "internal" ? "Colleagues only" : "Outside numbers only", clear: () => setScope("all") }] : []),
    ...(minSeconds ? [{ label: `Talked ${shortDuration(minSeconds)}+`, clear: () => setMinSeconds(0) }] : []),
    ...(recorded ? [{ label: "Recorded", clear: () => setRecorded(false) }] : []),
  ];
  const clearAll = () => { setWith(null); setPreset("any"); setScope("all"); setMinSeconds(0); setRecorded(false); setQ(""); };

  const exportCsv = () => {
    const blob = new Blob(["﻿", historyCsv(items)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `my-calls-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  if (noExtension) {
    return <EmptyState icon={<History className="h-5 w-5" />} title="No call history" description="Your account has no extension, so it has no calls. Link one above to start." />;
  }

  // Group the rows by day.
  const groups: Array<{ day: string; items: HistoryItem[] }> = [];
  for (const i of items) {
    const d = dayHeading(i.started_at);
    if (groups.at(-1)?.day === d) groups.at(-1)!.items.push(i);
    else groups.push({ day: d, items: [i] });
  }

  return (
    <div className="space-y-3" data-testid="calls-view">
      {/* Type tabs + search + tools */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-xl bg-muted p-1" role="radiogroup" aria-label="Calls to show">
          {TYPES.map((t) => (
            <button key={t.id} type="button" role="radio" aria-checked={type === t.id} onClick={() => setType(t.id)} data-testid={`calls-type-${t.id}`}
              className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition",
                type === t.id ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
              <t.icon className={cn("h-3.5 w-3.5", t.id === "missed" && "text-danger")} />{t.label}
              {t.id === "missed" && missedNew > 0 && <span className="rounded-full bg-danger px-1.5 text-[11px] font-semibold text-white">{missedNew}</span>}
            </button>
          ))}
        </div>
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <label htmlFor="calls-search" className="sr-only">Search calls</label>
          <Input id="calls-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or number" className="h-10 pl-9" data-testid="calls-search" />
        </div>
        <Button variant={showFilters || active.length ? "subtle" : "secondary"} className="h-10" onClick={() => setShowFilters((v) => !v)} aria-expanded={showFilters} data-testid="calls-filters">
          <Filter className="h-4 w-4" />Filters{active.length > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] text-primary-fg">{active.length}</span>}
        </Button>
        <Menu>
          <MenuTrigger asChild><Button variant="secondary" size="icon" className="h-10 w-10" aria-label="More call history actions"><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
          <MenuContent>
            <MenuItem icon={<RefreshCw className="h-4 w-4" />} onSelect={() => void list.refetch()}>Refresh</MenuItem>
            <MenuItem icon={<Download className="h-4 w-4" />} onSelect={exportCsv}>Export shown calls (CSV)</MenuItem>
            <MenuSeparator />
            <MenuItem icon={<Star className="h-4 w-4" />} onSelect={() => void save({ calls: { default_type: type } })}>Open on "{TYPES.find((t) => t.id === type)!.label}" by default</MenuItem>
            <MenuSeparator />
            <MenuItem danger icon={<Eraser className="h-4 w-4" />} onSelect={() => { if (window.confirm("Clear your whole call history? Colleagues and reports keep their copies.")) clear.mutate(); }}>Clear my history</MenuItem>
          </MenuContent>
        </Menu>
      </div>

      {showFilters && (
        <div className="grid gap-3 rounded-xl border border-border bg-muted/30 p-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="calls-filter-panel">
          <FilterField label="When" icon={<CalendarDays className="h-3.5 w-3.5" />}>
            <select value={preset} onChange={(e) => setPreset(e.target.value as DatePreset)} className="h-9 w-full rounded-lg border border-input bg-card px-2 text-[13px]" aria-label="When" data-testid="calls-when">
              {(Object.keys(DATE_LABEL) as DatePreset[]).map((k) => <option key={k} value={k}>{DATE_LABEL[k]}</option>)}
            </select>
            {preset === "custom" && (
              <div className="mt-2 flex gap-2">
                <input type="date" aria-label="From" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-2 text-[12.5px]" />
                <input type="date" aria-label="To" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-2 text-[12.5px]" />
              </div>
            )}
          </FilterField>
          <FilterField label="Who" icon={<Hash className="h-3.5 w-3.5" />}>
            <select value={scope} onChange={(e) => setScope(e.target.value as HistoryFilters["scope"])} className="h-9 w-full rounded-lg border border-input bg-card px-2 text-[13px]" aria-label="Who">
              <option value="all">Everyone</option>
              <option value="internal">Colleagues (extensions)</option>
              <option value="external">Outside numbers</option>
            </select>
          </FilterField>
          <FilterField label="Talk time" icon={<Clock className="h-3.5 w-3.5" />}>
            <select value={minSeconds} onChange={(e) => setMinSeconds(Number(e.target.value))} className="h-9 w-full rounded-lg border border-input bg-card px-2 text-[13px]" aria-label="Talk time">
              <option value={0}>Any length</option>
              <option value={30}>30 seconds or more</option>
              <option value={60}>1 minute or more</option>
              <option value={300}>5 minutes or more</option>
              <option value={900}>15 minutes or more</option>
            </select>
          </FilterField>
          <FilterField label="Recording" icon={<Disc3 className="h-3.5 w-3.5" />}>
            <label className="flex h-9 items-center gap-2 text-[13px]">
              <input type="checkbox" checked={recorded} onChange={(e) => setRecorded(e.target.checked)} className="h-4 w-4 accent-[hsl(var(--primary))]" data-testid="calls-recorded" />
              Only recorded calls
            </label>
          </FilterField>
        </div>
      )}

      {active.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {active.map((a) => (
            <span key={a.label} className="inline-flex items-center gap-1 rounded-full bg-primary/10 py-0.5 pl-2.5 pr-1 text-[12px] font-medium text-primary">
              {a.label}
              <button type="button" onClick={a.clear} aria-label={`Remove filter ${a.label}`} className="rounded-full p-0.5 hover:bg-primary/15"><X className="h-3 w-3" /></button>
            </span>
          ))}
          <button type="button" onClick={clearAll} className="text-[12px] text-muted-fg hover:text-fg">Clear all</button>
        </div>
      )}

      <div className="grid min-h-[420px] gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,360px)]">
        {/* List */}
        <div className="min-w-0 rounded-xl border border-border">
          {list.isPending ? (
            <div className="space-y-2 p-3" role="status" aria-busy="true" aria-label="Loading calls">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : list.isError ? (
            <div role="alert" className="p-4 text-[13px] text-danger">{errorText(list.error)} <button type="button" className="font-medium underline" onClick={() => void list.refetch()}>Retry</button></div>
          ) : items.length === 0 ? (
            <EmptyState className="py-16" icon={type === "missed" ? <PhoneMissed className="h-5 w-5" /> : <History className="h-5 w-5" />}
              title={active.length || term ? "No calls match" : type === "missed" ? "No missed calls" : "No calls yet"}
              description={active.length || term ? "Try fewer filters." : "Calls you make and take on any of your phones show up here."}
              action={active.length || term ? <Button size="sm" variant="secondary" onClick={clearAll}>Clear filters</Button> : undefined} />
          ) : (
            <div className="max-h-[640px] overflow-y-auto" data-testid="calls-list">
              {groups.map((g) => (
                <section key={g.day} aria-label={g.day}>
                  <h3 className="sticky top-0 z-[1] border-b border-border bg-card/95 px-3 py-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg backdrop-blur">{g.day}</h3>
                  <ul className="divide-y divide-border">
                    {g.items.map((i) => (
                      <CallRow key={i.id} i={i} active={selected === i.id} ready={ready} onSelect={() => setSelected(i.id)} onCall={onCall}
                        onHide={() => { hide.mutate(i.id); if (selected === i.id) setSelected(null); }} onWith={() => i.party.number && setWith(i.party.number)} tid={tid} />
                    ))}
                  </ul>
                </section>
              ))}
              {list.hasNextPage && (
                <div className="p-3 text-center">
                  <Button size="sm" variant="secondary" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load older calls</Button>
                </div>
              )}
            </div>
          )}
        </div>
        {/* Detail */}
        <div className="min-w-0 rounded-xl border border-border bg-muted/20">
          {current ? (
            <CallDetail tid={tid} i={current} ready={ready} onCall={onCall} onClose={() => setSelected(null)} onSelect={setSelected} />
          ) : (
            <SummaryPanel tid={tid} />
          )}
        </div>
      </div>
    </div>
  );
}

function FilterField({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">{icon}{label}</div>
      {children}
    </div>
  );
}

function CallRow({ tid, i, active, ready, onSelect, onCall, onHide, onWith }: {
  tid: string; i: HistoryItem; active: boolean; ready: boolean; onSelect: () => void; onCall: (n: string, name?: string) => void; onHide: () => void; onWith: () => void;
}) {
  const c = useCollab();
  const presenceOf = usePresenceOf();
  const pr = i.party.extension ? presenceOf({ user_id: i.party.user_id, extension: i.party.extension }) : null;
  const fav = useFavorites(tid);
  const { open: openChat } = useOpenChat();
  const missed = i.status === "missed";
  const name = who(i);
  return (
    <li className={cn("group flex items-center gap-3 px-3 py-2 transition", active ? "bg-primary/5" : "hover:bg-muted/40")} data-testid="call-row">
      <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        <span className="sr-only">{STATUS_LABEL[i.status]} {i.direction} call: </span>
        <CallIcon item={i} size="lg" />
        <span className="min-w-0 flex-1">
          <span className={cn("flex items-center gap-1.5 truncate text-[13.5px] font-medium", missed && "text-danger")}>
            {name}
            {pr && <PresenceDot availability={pr.availability} size={7} />}
          </span>
          <span className="block truncate text-[12px] text-muted-fg">
            {i.party.name && i.party.number && <span className="font-mono">{i.party.extension ? i.party.number : fmtPhone(i.party.number)} · </span>}
            {i.status !== "answered" ? <span className={cn(missed && "text-danger")}>{STATUS_LABEL[i.status]}</span> : i.direction === "incoming" ? "Incoming" : "Outgoing"}
            {i.via && <> · via {i.via}</>}
          </span>
        </span>
        <span className="hidden shrink-0 flex-col items-end text-[12px] sm:flex">
          <span className="tabular text-muted-fg">{clock(i.started_at)}</span>
          <span className="flex items-center gap-1 text-muted-fg">
            {i.recorded && <Disc3 className="h-3 w-3 text-rose-500" aria-label="Recorded" />}
            {i.talk_seconds > 0 && <span className="tabular">{duration(i.talk_seconds)}</span>}
          </span>
        </span>
      </button>
      <Tip label={ready ? `Call ${i.party.number}` : "The phone is not connected"}>
        <span>
          <button type="button" disabled={!ready || !i.party.number} onClick={() => i.party.number && onCall(i.party.number, i.party.name ?? undefined)} aria-label={`Call ${name}`}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-success/10 text-success transition hover:bg-success hover:text-white disabled:opacity-40"><PhoneCall className="h-4 w-4" /></button>
        </span>
      </Tip>
      <Menu>
        <MenuTrigger asChild><button type="button" aria-label={`More for the call with ${name}`} className="flex h-8 w-8 items-center justify-center rounded-full text-muted-fg hover:bg-muted"><MoreHorizontal className="h-4 w-4" /></button></MenuTrigger>
        <MenuContent>
          {c?.enabled && i.party.user_id && <MenuItem icon={<MessageCircle className="h-4 w-4" />} onSelect={() => void openChat(i.party.user_id!)}>Chat</MenuItem>}
          <MenuItem icon={<History className="h-4 w-4" />} onSelect={onWith}>Only calls with {i.party.name?.split(" ")[0] ?? "this number"}</MenuItem>
          {i.party.number && <MenuItem icon={<Copy className="h-4 w-4" />} onSelect={() => { void navigator.clipboard?.writeText(i.party.number!); toast.success("Number copied"); }}>Copy number</MenuItem>}
          {i.party.number && !i.party.user_id && (
            <MenuItem icon={<Star className="h-4 w-4" />} onSelect={() => void fav.set(i.party.extension ? "extension" : "number", i.party.number!, !fav.has(i.party.extension ? "extension" : "number", i.party.number), i.party.name)}>
              {fav.has(i.party.extension ? "extension" : "number", i.party.number) ? "Remove from favourites" : "Add to favourites"}
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={onHide}>Remove from my history</MenuItem>
        </MenuContent>
      </Menu>
    </li>
  );
}

function Fact({ k, v }: { k: string; v: ReactNode }) {
  return <><dt className="text-muted-fg">{k}</dt><dd className="min-w-0 truncate">{v}</dd></>;
}

function CallDetail({ tid, i, ready, onCall, onClose, onSelect }: { tid: string; i: HistoryItem; ready: boolean; onCall: (n: string, name?: string) => void; onClose: () => void; onSelect: (id: string) => void }) {
  const c = useCollab();
  const presenceOf = usePresenceOf();
  const pr = i.party.extension ? presenceOf({ user_id: i.party.user_id, extension: i.party.extension }) : null;
  const { open: openChat } = useOpenChat();
  const others = useCallsWith(tid, i.party.number, 12);
  const ring = i.answered_at ? Math.max(0, Math.round((Date.parse(i.answered_at) - Date.parse(i.started_at)) / 1000)) : Math.max(0, i.duration_seconds - i.talk_seconds);
  const name = who(i);
  return (
    <div className="flex h-full flex-col" data-testid="call-detail">
      <div className="flex items-start gap-3 border-b border-border p-4">
        <Avatar name={i.party.name ?? "#"} size={48} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[16px] font-semibold">{name}</div>
          <div className="truncate text-[12.5px] text-muted-fg">
            {i.party.number && <span className="font-mono">{i.party.extension ? `Extension ${i.party.number}` : fmtPhone(i.party.number)}</span>}
            {!i.party.extension && <> · Outside number</>}
          </div>
          {pr && <div className="mt-1 inline-flex items-center gap-1.5 text-[12px]"><PresenceDot availability={pr.availability} size={8} />{presenceText(pr)}</div>}
        </div>
        <button type="button" onClick={onClose} aria-label="Close details" className="rounded-md p-1 text-muted-fg hover:bg-muted"><X className="h-4 w-4" /></button>
      </div>
      <div className="flex gap-2 border-b border-border p-3">
        <Button variant="success" className="flex-1" disabled={!ready || !i.party.number} onClick={() => i.party.number && onCall(i.party.number, i.party.name ?? undefined)} data-testid="detail-call"><PhoneCall className="h-4 w-4" />Call back</Button>
        {c?.enabled && i.party.user_id && <Button variant="secondary" onClick={() => void openChat(i.party.user_id!)}><MessageCircle className="h-4 w-4" />Chat</Button>}
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex items-center gap-2">
          <CallIcon item={i} />
          <div>
            <div className={cn("text-[13.5px] font-medium", i.status === "missed" && "text-danger")}>{i.direction === "incoming" ? "Incoming" : "Outgoing"} call · {STATUS_LABEL[i.status]}</div>
            <div className="text-[12px] text-muted-fg">{new Date(i.started_at).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
          </div>
        </div>
        <dl className="grid grid-cols-[110px_1fr] gap-y-1.5 text-[12.5px]">
          <Fact k="Talk time" v={i.talk_seconds ? duration(i.talk_seconds) : "—"} />
          <Fact k={i.answered_at ? "Rang for" : "Rang"} v={`${ring}s`} />
          {i.via && <Fact k="Dialled" v={<span className="font-mono">{i.via}</span>} />}
          {i.answered_by && <Fact k="Answered by" v={<span className="font-mono">{i.answered_by}</span>} />}
          <Fact k="Kind" v={i.scope === "internal" ? "Colleague" : "Outside call"} />
          {i.hangup_cause && i.status !== "answered" && <Fact k="Reason" v={causeText(i.hangup_cause)} />}
        </dl>
        {i.recorded && (
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg"><Disc3 className="h-3.5 w-3.5 text-rose-500" />Recording</div>
            <RecordingPlayer key={i.id} src={`/api/v1/tenants/${tid}/cdrs/${i.id}/recording`} fallbackSeconds={i.talk_seconds} />
          </div>
        )}
        <div>
          <div className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">History with {i.party.name?.split(" ")[0] ?? "this number"}</div>
          {others.isPending ? <Skeleton className="h-20" /> : (
            <ol className="relative space-y-0.5 border-l border-border pl-3">
              {(others.data?.items ?? []).map((o) => (
                <li key={o.id}>
                  <button type="button" onClick={() => onSelect(o.id)} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-muted/60", o.id === i.id && "bg-primary/5 font-medium")}>
                    <CallIcon item={o} size="sm" />
                    <span className={cn("flex-1", o.status === "missed" && "text-danger")}>{o.direction === "incoming" ? "Incoming" : "Outgoing"}{o.status !== "answered" ? ` · ${STATUS_LABEL[o.status]}` : ""}</span>
                    {o.talk_seconds > 0 && <span className="tabular text-muted-fg">{duration(o.talk_seconds)}</span>}
                    <span className="text-muted-fg">{new Date(o.started_at).toLocaleDateString(undefined, { day: "numeric", month: "short" })} {clock(o.started_at)}</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
}

/** Shown while no call is selected: today's numbers at a glance. */
function SummaryPanel({ tid }: { tid: string }) {
  const s = useCallSummary(tid);
  const t = s.data?.today;
  const max = Math.max(1, t?.incoming ?? 0, t?.outgoing ?? 0, t?.missed ?? 0);
  const bar = (label: string, n: number, cls: string) => (
    <div className="space-y-1">
      <div className="flex justify-between text-[12.5px]"><span>{label}</span><span className="tabular font-medium">{n}</span></div>
      <div className="h-2 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full", cls)} style={{ width: `${(n / max) * 100}%` }} /></div>
    </div>
  );
  return (
    <div className="flex h-full flex-col p-5" data-testid="calls-summary">
      <div className="text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">Today</div>
      {!t ? (s.isError ? <p className="mt-3 text-[13px] text-muted-fg">Today's numbers are not available.</p> : <Skeleton className="mt-3 h-32" />) : (
        <>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-[34px] font-semibold leading-none tabular">{t.total}</span>
            <span className="text-[13px] text-muted-fg">calls · {shortDuration(t.talk_seconds)} talking</span>
          </div>
          <div className="mt-5 space-y-3">
            {bar("Incoming", t.incoming, "bg-emerald-500")}
            {bar("Outgoing", t.outgoing, "bg-sky-500")}
            {bar("Missed", t.missed, "bg-rose-500")}
          </div>
        </>
      )}
      <div className="mt-auto flex items-center gap-2 pt-6 text-[12.5px] text-muted-fg">
        <Badge tone="neutral"><History className="h-3 w-3" /></Badge>Pick a call to see its details, recording and your history with that person.
      </div>
    </div>
  );
}
