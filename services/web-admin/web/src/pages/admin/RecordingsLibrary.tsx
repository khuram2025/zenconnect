import { word } from "@/lib/words";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle, ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Clock3, Disc3, FileText, Frown, Gauge, Gavel, Link2, ListChecks, Lock, Meh,
  MessageSquareText, RefreshCw, Search, Smile, SlidersHorizontal, Trash2, X,
} from "lucide-react";
import { api, errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { duration } from "@/lib/format";
import { displayZone, ymd } from "@/lib/zone";
import { tenantPath, rolesIn, useMe, useTenantId } from "@/lib/session";
import { marks, scoreTone } from "@/lib/quality";
import {
  activeFilters, customerLabel, DEFAULT_FILTERS, hoursMinutes, libraryQuery, MOOD_LABEL, readFilters, retentionLeft, writeFilters,
  type Filters, type LibraryItem, type LibraryPage, type LibrarySummary, type Mood, type Period,
} from "@/lib/recordingLibrary";
import type { Cdr } from "@/lib/types";
import { CallDetail } from "@/components/CallDetail";
import { CallRecord } from "@/components/intel/CallRecord";
import { ExampleReviews } from "@/components/AiCallReview";
import { DeleteRecordingDialog } from "@/components/DeleteRecordingDialog";
import { AvatarChip, KpiTile, SegmentedControl, StatusPill } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";

/**
 * Calls > Recordings: find a recorded call fast and review it in place.
 *
 * Left, the library: server-side filters (period, people, queue, mood, AI score, topic, flags), search by
 * caller or by words said on the call, sorting, and for each call what matters at a glance (who, when, how
 * long, the AI summary or the transcript line that matched, mood, score, review and legal-hold flags).
 * Right, the selected call: the player with waveform and speaker timeline, transcript, summary, insights,
 * quality and the recording's retention and legal hold. Filters and the open call live in the address bar,
 * so a filtered list or one recording can be shared as a link (the link still needs the right access).
 */
export function RecordingsLibrary() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor") || roles.has("quality");
  const [params, setParams] = useSearchParams();
  const f = readFilters(params);
  const selected = params.get("call");
  const update = (patch: Partial<Filters>) => setParams(writeFilters(params, { ...f, ...patch }), { replace: true });
  const select = (id: string | null) => {
    const p = new URLSearchParams(params);
    if (id) p.set("call", id);
    else p.delete("call");
    setParams(p, { replace: true });
  };
  // "Now" is taken once per filter change, so the period does not drift between the list and its totals.
  const filterKey = writeFilters(new URLSearchParams(), f).toString();
  const qs = useMemo(() => libraryQuery(f), [filterKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useInfiniteQuery({
    queryKey: ["rec-library", tid, qs],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<LibraryPage>(`/tenants/${tid}/recordings/library?${qs}&limit=40${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    enabled: privileged,
  });
  const summary = useQuery({
    queryKey: ["rec-library-summary", tid, qs],
    queryFn: () => api<LibrarySummary>(`/tenants/${tid}/recordings/library/summary?${qs}`),
    enabled: privileged,
  });
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const canPlay = list.data?.pages[0]?.can_play ?? me?.user.recording_playback_allowed === true;
  const canDelete = admin && canPlay && me?.user.recording_delete_allowed === true;

  // An open call that is not on the loaded pages (a shared link): load it on its own.
  const inList = items.find((i) => i.cdr_id === selected);
  const single = useQuery({
    queryKey: ["rec-library-one", tid, selected],
    enabled: privileged && !!selected && !inList && !list.isLoading,
    queryFn: () => api<LibraryPage>(`/tenants/${tid}/recordings/library?cdr=${selected}&from=2000-01-01T00:00:00Z&to=${encodeURIComponent(new Date(Date.now() + 86_400_000).toISOString())}`),
  });
  const current = inList ?? single.data?.items[0];

  // Open the first call when nothing is open yet on a wide screen, so the page never starts empty.
  const wide = useWide();
  useEffect(() => {
    if (wide && !selected && items[0] && canPlay) select(items[0].cdr_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wide, items[0]?.cdr_id, canPlay]);

  const [deleting, setDeleting] = useState<LibraryItem | null>(null);
  const s = summary.data;
  const unavailable = !privileged;

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-6 sm:px-6">
      {canDelete && deleting && (
        <DeleteRecordingDialog key={deleting.cdr_id} tid={tid} call={asCdr(deleting)} close={() => { setDeleting(null); void list.refetch(); void summary.refetch(); }} />
      )}
      <PageHeader
        title="Recordings"
        description="Find any recorded call by who, how it went or what was said. Every playback and download is audited."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<Period> label="Period" value={f.period} onChange={(period) => update({ period })}
              options={[{ value: "today", label: "Today" }, { value: "7d", label: "7D", title: "Last 7 days" }, { value: "30d", label: "30D", title: "Last 30 days" },
                { value: "90d", label: "90D", title: "Last 90 days" }, { value: "custom", label: "Custom" }]} />
            {f.period === "custom" && (
              <span className="flex items-center gap-1.5 text-[12px] text-muted-fg">
                <input type="date" aria-label="From" className="zc-select" value={f.from} max={f.to || undefined} onChange={(e) => update({ from: e.target.value })} />
                <span aria-hidden>–</span>
                <input type="date" aria-label="To" className="zc-select" value={f.to} min={f.from || undefined} onChange={(e) => update({ to: e.target.value })} />
              </span>
            )}
            <Button variant="secondary" onClick={() => { void list.refetch(); void summary.refetch(); }} loading={list.isRefetching && !list.isFetchingNextPage} aria-label="Refresh">
              <RefreshCw className="h-4 w-4" /><span className="hidden sm:inline">Refresh</span>
            </Button>
          </div>
        }
      />

      {unavailable ? (
        <Card><EmptyState icon={<Lock />} title="Recordings are for administrators, supervisors and quality reviewers" description="Your own calls are on your Phone page." /></Card>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <KpiTile label="Recordings" value={s?.recordings ?? null} icon={<Disc3 />} loading={summary.isLoading}
              hint={s ? `${hoursMinutes(s.seconds)} of audio` : undefined} />
            <KpiTile label="Transcribed" value={s && s.recordings ? Math.round((s.transcribed / s.recordings) * 1000) / 10 : null} unit="percent" icon={<FileText />} loading={summary.isLoading}
              hint={s ? `${s.transcribed.toLocaleString()} with a transcript` : undefined} />
            <KpiTile label="Average AI score" value={s?.avg_score_pct ?? null} unit="score" icon={<Gauge />} loading={summary.isLoading}
              hint={s ? `${s.scored.toLocaleString()} scored · low under 70` : undefined} onClick={() => update({ score: f.score === "low" ? "" : "low" })} active={f.score === "low"} />
            <KpiTile label="Unhappy customers" value={s && s.with_mood ? Math.round((s.negative / s.with_mood) * 1000) / 10 : null} unit="percent" icon={<Frown />} loading={summary.isLoading}
              hint={s ? `${s.negative.toLocaleString()} calls · from their words` : undefined} onClick={() => update({ mood: f.mood === "negative" ? "" : "negative" })} active={f.mood === "negative"} />
            <KpiTile label="Needs review" value={s?.needs_review ?? null} icon={<ListChecks />} loading={summary.isLoading}
              hint={s ? `flagged by AI scoring · ${s.legal_hold.toLocaleString()} on legal hold` : "flagged by AI scoring"} onClick={() => toggleFlag("needs_review")} active={f.flags.includes("needs_review")} />
            <KpiTile label="Follow-ups promised" value={s?.follow_up ?? null} icon={<MessageSquareText />} loading={summary.isLoading}
              hint="callbacks and next steps agreed" onClick={() => toggleFlag("follow_up")} active={f.flags.includes("follow_up")} />
          </div>

          {me && !canPlay && (
            <div role="status" className="mb-4 flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm">
              <Lock size={17} className="mt-0.5 shrink-0" />
              <div><strong>Playback is locked for {me.user.extension ? `extension ${me.user.extension}` : "this account"}</strong>
                <p className="mt-1">You can search and filter recordings, but listening, transcripts and summaries need the recording playback permission. {admin && me.user.tenant_id === tid ? <a className="font-medium underline" href={tenantPath(tid,"users/roles?user="+me.user.id)}>Manage my playback permission</a> : "Ask an administrator to enable playback in Roles & permissions."}</p></div>
            </div>
          )}

          {canPlay && me?.user.extension === "1001" && <ExampleReviews tid={tid} />}
          <Toolbar f={f} update={update} summary={s} />

          <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(340px,420px)_minmax(0,1fr)] 2xl:grid-cols-[460px_minmax(0,1fr)]">
            <Card className="min-w-0 overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5 text-[12px] text-muted-fg" aria-live="polite">
                <span>{list.isLoading ? "Loading recordings…" : s ? `${s.recordings.toLocaleString()} recording${s.recordings === 1 ? "" : "s"}` : `${items.length} loaded`}{f.text.trim() ? ` mentioning “${f.text.trim()}”` : ""}</span>
                <label className="flex items-center gap-1.5">
                  <span className="sr-only sm:not-sr-only">Sort</span>
                  <select className="zc-select h-7 py-0 text-[12px]" value={f.sort} onChange={(e) => update({ sort: e.target.value })} aria-label="Sort recordings">
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                    <option value="longest">Longest first</option>
                    <option value="score_low">Lowest AI score</option>
                    <option value="mood_low">Unhappiest customer</option>
                  </select>
                </label>
              </div>
              <RecordingList items={items} loading={list.isLoading} error={list.error} retry={() => void list.refetch()} selected={selected} onSelect={select} canPlay={canPlay}
                emptyHint={activeFilters(f) ? <Button variant="secondary" size="sm" onClick={() => setParams(writeFilters(params, { ...DEFAULT_FILTERS, period: f.period, from: f.from, to: f.to }), { replace: true })}>Clear filters</Button> : null} />
              {list.hasNextPage && (
                <div className="flex justify-center border-t border-border p-3">
                  <Button variant="ghost" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load more</Button>
                </div>
              )}
            </Card>

            <div className={cn("min-w-0", selected ? "max-lg:fixed max-lg:inset-0 max-lg:z-40 max-lg:overflow-y-auto max-lg:bg-bg max-lg:p-3" : "max-lg:hidden")}>
              {current ? (
                <RecordingPane key={current.cdr_id} tid={tid} item={current} find={f.text.trim()} canPlay={canPlay} privileged={privileged} admin={admin}
                  canDelete={canDelete} onDelete={() => setDeleting(current)} onClose={() => select(null)} />
              ) : selected && (single.isLoading || list.isLoading) ? (
                <Card className="p-5"><Skeleton className="mb-3 h-8 w-2/3" /><Skeleton className="mb-3 h-24" /><Skeleton className="h-64" /></Card>
              ) : selected ? (
                <Card><EmptyState icon={<AlertTriangle />} title="This recording is not available" description="It may have been deleted, or it is outside what you are allowed to see." action={<Button variant="secondary" onClick={() => select(null)}>Back to the list</Button>} /></Card>
              ) : (
                <Card className="max-lg:hidden"><EmptyState icon={<Disc3 />} title="Choose a recording" description="Its player, transcript, summary and scores open here." /></Card>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );

  function toggleFlag(flag: string) {
    update({ flags: f.flags.includes(flag) ? f.flags.filter((x) => x !== flag) : [...f.flags, flag] });
  }
}

/** Matches the lg breakpoint: the list and the open call side by side. */
function useWide() {
  const q = "(min-width: 1024px)";
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia?.(q).matches);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return;
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/** The fields the delete dialog reads, from a library row. */
function asCdr(i: LibraryItem): Cdr {
  return { id: i.cdr_id, call_uuid: i.call_id, caller_id_number: i.customer.number, destination_number: i.dialled ?? "", start_stamp: i.started_at,
    billsec: i.seconds ?? 0, recorded: i.recording.playable } as unknown as Cdr;
}

// ---- toolbar ----

function Toolbar({ f, update, summary }: { f: Filters; update: (p: Partial<Filters>) => void; summary?: LibrarySummary }) {
  const [mode, setMode] = useState<"people" | "words">(f.text ? "words" : "people");
  const [draft, setDraft] = useState(mode === "words" ? f.text : f.q);
  const [more, setMore] = useState(false);
  useEffect(() => { setDraft(mode === "words" ? f.text : f.q); }, [f.q, f.text]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = activeFilters(f);
  const flag = (k: string) => f.flags.includes(k);
  const toggle = (k: string) => update({ flags: flag(k) ? f.flags.filter((x) => x !== k) : [...f.flags, k] });
  const agents = summary?.agents ?? [];
  const queues = summary?.queues ?? [];
  const sel = "zc-select h-9 max-w-[200px]";

  return (
    <Card className="p-3">
      <form className="flex flex-wrap items-center gap-2" role="search" onSubmit={(e) => {
        e.preventDefault();
        update(mode === "words" ? { text: draft.trim(), q: "" } : { q: draft.trim(), text: "" });
      }}>
        <SegmentedControl<"people" | "words"> label="Search in" size="sm" value={mode} onChange={(m) => { setMode(m); setDraft(m === "words" ? f.text : f.q); }}
          options={[{ value: "people", label: "Caller or agent" }, { value: "words", label: "Words said", title: "Search the transcripts" }]} />
        <div className="relative min-w-[200px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
          <input value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={mode === "words" ? "Words said on the call" : "Caller number or name, or agent"}
            placeholder={mode === "words" ? "e.g. refund, cancel, استرداد" : "Number, customer name or agent"}
            className="h-9 w-full rounded-lg border border-input bg-card pl-9 pr-8 text-[13.5px] shadow-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/15" />
          {draft && <button type="button" aria-label="Clear search" onClick={() => { setDraft(""); update({ q: "", text: "" }); }} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-fg hover:text-fg"><X className="h-4 w-4" /></button>}
        </div>
        <Button type="submit" variant="secondary">Search</Button>
        <select className={sel} aria-label="Agent" value={f.agent} onChange={(e) => update({ agent: e.target.value })}>
          <option value="">All agents</option>
          {f.agent && !agents.some((a) => a.extension === f.agent) && <option value={f.agent}>Extension {f.agent}</option>}
          {agents.map((a) => <option key={a.extension} value={a.extension}>{a.name ?? `Extension ${a.extension}`} ({a.calls})</option>)}
        </select>
        <select className={sel} aria-label="Queue" value={f.queue} onChange={(e) => update({ queue: e.target.value })}>
          <option value="">All queues</option>
          {f.queue && !queues.some((q) => q.id === f.queue) && <option value={f.queue}>Selected queue</option>}
          {queues.map((q) => <option key={q.id} value={q.id}>{q.name ?? "Queue"} ({q.calls})</option>)}
        </select>
        <select className={sel} aria-label="Customer mood" value={f.mood} onChange={(e) => update({ mood: e.target.value })}>
          <option value="">Any mood</option><option value="negative">Negative</option><option value="neutral">Neutral</option><option value="positive">Positive</option>
        </select>
        <select className={sel} aria-label="AI score" value={f.score} onChange={(e) => update({ score: e.target.value })}>
          <option value="">Any AI score</option><option value="low">Low (under 70)</option><option value="mid">Fair (70-84)</option><option value="high">Good (85+)</option><option value="none">Not scored</option>
        </select>
        <Button type="button" variant={more ? "subtle" : "ghost"} aria-expanded={more} onClick={() => setMore((m) => !m)}>
          <SlidersHorizontal className="h-4 w-4" />More
        </Button>
        {n > 0 && <Button type="button" variant="ghost" onClick={() => { setDraft(""); update({ ...DEFAULT_FILTERS, period: f.period, from: f.from, to: f.to, sort: f.sort }); }}>Clear {n}</Button>}
      </form>
      {more && (
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border pt-2">
          <select className={sel} aria-label="Direction" value={f.direction} onChange={(e) => update({ direction: e.target.value })}>
            <option value="">All directions</option><option value="inbound">Inbound</option><option value="outbound">Outbound</option><option value="internal">Internal</option>
          </select>
          <select className={sel} aria-label="Recording status" value={f.status} onChange={(e) => update({ status: e.target.value })}>
            <option value="available">Available recordings</option><option value="deleted">Deleted or missing</option><option value="all">All, including deleted</option>
          </select>
          <Chip on={flag("transcript")} onClick={() => update({ flags: [...f.flags.filter((x) => x !== "no_transcript" && x !== "transcript"), ...(flag("transcript") ? [] : ["transcript"])] })}>Has a transcript</Chip>
          <Chip on={flag("no_transcript")} onClick={() => update({ flags: [...f.flags.filter((x) => x !== "no_transcript" && x !== "transcript"), ...(flag("no_transcript") ? [] : ["no_transcript"])] })}>No transcript</Chip>
          <Chip on={flag("legal_hold")} onClick={() => toggle("legal_hold")}><Gavel className="h-3 w-3" />On legal hold</Chip>
        </div>
      )}
      {(summary?.topics.length ?? 0) > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2" role="group" aria-label="Why customers called">
          <span className="mr-1 text-[11.5px] font-medium text-muted-fg">Why they called</span>
          {summary!.topics.map((t) => (
            <Chip key={t.label} on={f.topic === t.label} onClick={() => update({ topic: f.topic === t.label ? "" : t.label })}>
              {t.label} <span className="tabular text-muted-fg">{t.calls.toLocaleString()}</span>
            </Chip>
          ))}
          {f.topic && !summary!.topics.some((t) => t.label === f.topic) && <Chip on onClick={() => update({ topic: "" })}>{f.topic}</Chip>}
        </div>
      )}
    </Card>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors",
        on ? "border-primary bg-primary/10 text-primary dark:text-fg" : "border-border bg-card text-fg hover:bg-muted")}>
      {children}
    </button>
  );
}

// ---- the list ----

function RecordingList({ items, loading, error, retry, selected, onSelect, canPlay, emptyHint }: {
  items: LibraryItem[]; loading: boolean; error: unknown; retry: () => void; selected: string | null; onSelect: (id: string) => void; canPlay: boolean; emptyHint: ReactNode;
}) {
  const box = useRef<HTMLUListElement>(null);
  // A shared link or a refresh opens a call further down: bring it into view once.
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current || !selected || !items.length) return;
    shown.current = true;
    box.current?.querySelector(`[data-id="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected, items.length]);
  if (loading) return <div className="space-y-2 p-4">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>;
  if (error && !items.length) return <div role="alert" className="p-5 text-[13px] text-danger">{errorText(error)} <button onClick={retry} className="underline">Retry</button></div>;
  if (!items.length) return <EmptyState icon={<Disc3 />} title="No recordings match" description="Try a longer period or fewer filters." action={emptyHint} />;
  const move = (d: number) => {
    const i = items.findIndex((x) => x.cdr_id === selected);
    const next = items[Math.max(0, Math.min(items.length - 1, (i < 0 ? -1 : i) + d))];
    if (next) {
      onSelect(next.cdr_id);
      box.current?.querySelector<HTMLElement>(`[data-id="${next.cdr_id}"]`)?.focus();
    }
  };
  return (
    <ul ref={box} className="divide-y divide-border" data-testid="recording-library" aria-label="Recordings"
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); move(1); }
        if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); move(-1); }
      }}>
      {items.map((i) => <Row key={i.cdr_id} i={i} on={i.cdr_id === selected} onSelect={() => onSelect(i.cdr_id)} canPlay={canPlay} />)}
    </ul>
  );
}

const DIR_ICON = { inbound: ArrowDownLeft, outbound: ArrowUpRight, internal: ArrowLeftRight } as const;
const MOOD_ICON = { positive: Smile, neutral: Meh, negative: Frown } as const;
const MOOD_TONE = { positive: "success", neutral: "neutral", negative: "danger" } as const;

function Row({ i, on, onSelect, canPlay }: { i: LibraryItem; on: boolean; onSelect: () => void; canPlay: boolean }) {
  const Dir = DIR_ICON[i.direction as keyof typeof DIR_ICON] ?? ArrowDownLeft;
  const when = new Date(i.started_at);
  return (
    <li>
      <button type="button" data-id={i.cdr_id} onClick={onSelect} aria-current={on ? "true" : undefined}
        className={cn("group relative block w-full px-4 py-3 text-left outline-none transition-colors focus-visible:bg-muted",
          on ? "bg-primary/[0.06]" : "hover:bg-subtle/70")}>
        {on && <span className="absolute inset-y-2 left-0 w-1 rounded-r bg-primary" aria-hidden />}
        <div className="flex items-start gap-3">
          <span className={cn("mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
            !i.recording.playable ? "bg-muted text-muted-fg" : on ? "bg-primary text-primary-fg" : "bg-primary/10 text-primary")} aria-hidden>
            {!i.recording.playable ? <Trash2 className="h-3.5 w-3.5" /> : canPlay ? <Dir className="h-4 w-4" /> : <Lock className="h-3.5 w-3.5" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate text-[13.5px] font-semibold">{customerLabel(i)}</span>
              <span className="shrink-0 font-mono text-[12px] tabular text-muted-fg">{i.seconds != null ? duration(i.seconds) : "–"}</span>
            </div>
            <div className="mt-0.5 truncate text-[11.5px] text-muted-fg">
              <span className="sr-only">{word(i.direction)} call, </span>
              {when.toLocaleDateString(undefined, { timeZone: displayZone(), day: "numeric", month: "short" })} {when.toLocaleTimeString(undefined, { timeZone: displayZone(), hour: "2-digit", minute: "2-digit" })}
              {i.agent && <> · {i.agent.name ?? `Ext ${i.agent.extension}`}</>}
              {i.queue?.name && <> · {i.queue.name}</>}
              {i.customer.name && i.customer.number && <> · {i.customer.number}</>}
            </div>
            {i.match ? (
              <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-snug" dir="auto">
                <span className="mr-1 font-mono text-[11px] text-muted-fg">{duration(i.match.start_ms / 1000)}</span>
                {marks(i.match.text).map((m, k) => (m.hit ? <mark key={k} className="rounded-sm bg-warning/30 px-0.5 text-fg">{m.t}</mark> : <span key={k}>{m.t}</span>))}
              </p>
            ) : i.summary ? (
              <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-snug text-fg/90">{i.summary}</p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {i.reason && <StatusPill tone="info">{i.reason}</StatusPill>}
              {i.mood && <MoodPill mood={i.mood} />}
              {i.score_pct != null && <ScorePill v={i.score_pct} />}
              {i.needs_review && <StatusPill tone="warning">Needs review</StatusPill>}
              {i.recording.legal_hold && <StatusPill tone="warning" icon={<Gavel />}>Legal hold</StatusPill>}
              {i.follow_ups > 0 && <StatusPill tone="neutral">{i.follow_ups} follow-up{i.follow_ups === 1 ? "" : "s"}</StatusPill>}
              {i.transcript === "pending" && <StatusPill tone="neutral">Transcribing</StatusPill>}
              {!i.recording.playable && <StatusPill tone="neutral">{i.recording.status === "missing" ? "File missing" : "Deleted"}</StatusPill>}
            </div>
          </div>
        </div>
      </button>
    </li>
  );
}

function MoodPill({ mood }: { mood: Mood }) {
  const I = MOOD_ICON[mood];
  const ink = { positive: "text-emerald-800", neutral: "", negative: "text-red-800" }[mood];
  return <StatusPill tone={MOOD_TONE[mood]} className={ink} icon={<I />} title="Customer mood, from what the customer said">{MOOD_LABEL[mood]}</StatusPill>;
}
function ScorePill({ v }: { v: number }) {
  const tone = scoreTone(v);
  // Darker text than the pill's default so it stays AA on the selected row's tint too.
  const ink = { success: "text-emerald-800", warning: "text-amber-800", danger: "text-red-800", neutral: "" }[tone];
  return <StatusPill tone={tone} className={ink} title="AI quality score out of 100">Score {Math.round(v)}</StatusPill>;
}

// ---- the open call ----

type PaneView = "record" | "waveform";

function RecordingPane({ tid, item: i, find, canPlay, privileged, admin, canDelete, onDelete, onClose }: {
  tid: string; find?: string; item: LibraryItem; canPlay: boolean; privileged: boolean; admin: boolean; canDelete: boolean; onDelete: () => void; onClose: () => void;
}) {
  const Dir = DIR_ICON[i.direction as keyof typeof DIR_ICON] ?? ArrowDownLeft;
  const when = new Date(i.started_at);
  const left = retentionLeft(i.recording.delete_after);
  const copyLink = () => {
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ view: "recordings", call: i.cdr_id, period: "custom", from: localDay(when), to: localDay(when) }).toString();
    void navigator.clipboard?.writeText(url.toString()).then(() => toast.success("Link copied. It opens for people allowed to hear this call."), () => toast.error("Your browser did not allow copying."));
  };
  // Two views of the open call. "Call record" is the shared call record of Call intelligence (summary, quality
  // with evidence, customer, journey). "Waveform and search" is the recording view: waveform, speaker lanes and
  // the transcript with find, opened first when the list was searched by words said.
  const [view, setView] = useState<PaneView>(find ? "waveform" : "record");
  const actions = (
    <div className="flex shrink-0 items-center gap-1">
      <Button size="iconSm" variant="ghost" aria-label="Copy a link to this recording" title="Copy link" onClick={copyLink}><Link2 className="h-4 w-4" /></Button>
      {canDelete && i.recording.playable && <Button size="iconSm" variant="ghost" aria-label="Delete recording" title="Delete recording" onClick={onDelete}><Trash2 className="h-4 w-4 text-danger" /></Button>}
      <Button size="iconSm" variant="ghost" aria-label="Close" title="Close" onClick={onClose} className="lg:hidden"><X className="h-4 w-4" /></Button>
    </div>
  );
  const recordingPills = (
    <>
      {i.recording.legal_hold && <StatusPill tone="warning" icon={<Gavel />}>Legal hold</StatusPill>}
      {i.recording.stereo && <StatusPill tone="neutral" title="Customer and agent on separate channels">Stereo</StatusPill>}
      {left && <StatusPill tone="neutral" title={`Retention deletes the file on ${new Date(i.recording.delete_after!).toLocaleDateString(undefined, { timeZone: displayZone() })}`}>Deleted automatically {left}</StatusPill>}
    </>
  );
  const switcher = canPlay && (
    <SegmentedControl<PaneView> label="Show" size="sm" value={view} onChange={setView}
      options={[{ value: "record", label: "Call record", title: "Summary, quality, customer and journey" },
        { value: "waveform", label: "Waveform and search", title: "Waveform, speaker lanes and transcript search" }]} />
  );
  if (canPlay && view === "record") {
    return (
      <Card className="min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto lg:scroll-thin" data-testid="recording-pane">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
          {switcher}
          <div className="flex flex-1 flex-wrap items-center justify-end gap-1.5">{recordingPills}{actions}</div>
        </div>
        <div className="p-3 sm:p-4"><CallRecord tid={tid} callId={i.call_id} embedded /></div>
      </Card>
    );
  }
  return (
    <Card className="min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto lg:scroll-thin" data-testid="recording-pane">
      {switcher && <div className="border-b border-border px-4 py-2.5">{switcher}</div>}
      <div className="border-b border-border p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="flex flex-wrap items-center gap-2 text-[17px] font-semibold leading-tight">
              <span className="truncate">{customerLabel(i)}</span>
              {i.customer.name && i.customer.number && <span className="font-mono text-[13px] font-normal text-muted-fg">{i.customer.number}</span>}
            </h2>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted-fg">
              <span className="inline-flex items-center gap-1 capitalize"><Dir className="h-3.5 w-3.5" aria-hidden />{word(i.direction)}</span>
              <span aria-hidden>·</span>
              <span>{when.toLocaleString(undefined, { timeZone: displayZone(), weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
              <span aria-hidden>·</span>
              <span className="inline-flex items-center gap-1"><Clock3 className="h-3.5 w-3.5" aria-hidden />{i.seconds != null ? duration(i.seconds) : "–"}</span>
              {i.queue?.name && <><span aria-hidden>·</span><span>{i.queue.name}</span></>}
              {i.dialled && <><span aria-hidden>·</span><span>on {i.dialled}</span></>}
              {i.language && <><span aria-hidden>·</span><span className="uppercase">{i.language}</span></>}
            </p>
          </div>
          {actions}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {i.agent && <AvatarChip name={i.agent.name ?? `Extension ${i.agent.extension}`} sub={`Agent · ext ${i.agent.extension}`} size={26} />}
          <div className="flex flex-wrap items-center gap-1.5">
            {i.mood && <MoodPill mood={i.mood} />}
            {i.score_pct != null && <ScorePill v={i.score_pct} />}
            {i.needs_review && <StatusPill tone="warning">Needs review</StatusPill>}
            {recordingPills}
          </div>
        </div>
        <Glance i={i} />
      </div>
      <div className="p-3 sm:p-4">
        {canPlay ? (
          <CallDetail tid={tid} callId={i.call_id} audioSrc={i.recording.playable ? `/api/v1/tenants/${tid}/cdrs/${i.cdr_id}/recording` : undefined}
            fallbackSeconds={i.seconds ?? undefined} privileged={privileged} admin={admin} autoPlay={false} find={find} />
        ) : (
          <EmptyState icon={<Lock />} title="Playback is locked for your account" description="Listening, the transcript and the AI summary need the recording playback permission." />
        )}
      </div>
    </Card>
  );
}

/** The call at a glance: why, how it ended, who talked most, what was promised. */
function Glance({ i }: { i: LibraryItem }) {
  const facts: Array<[string, ReactNode]> = [];
  if (i.reason) facts.push(["Reason", i.reason]);
  if (i.disposition) facts.push(["Outcome", i.disposition.replace(/_/g, " ")]);
  if (i.agent_talk_ratio != null) facts.push(["Agent talk", `${Math.round(i.agent_talk_ratio * 100)}%`]);
  if (i.follow_ups > 0) facts.push(["Follow-ups", String(i.follow_ups)]);
  const topics = i.topics.filter((t) => t.toLowerCase() !== (i.reason ?? "").toLowerCase());
  if (topics.length) facts.push(["Topics", topics.slice(0, 3).join(", ")]);
  if (!facts.length) return null;
  return (
    <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
      {facts.map(([k, v]) => (
        <div key={k} className="min-w-0 rounded-lg bg-subtle px-2.5 py-1.5">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted-fg">{k}</dt>
          <dd className="truncate text-[12.5px] font-medium first-letter:uppercase" title={typeof v === "string" ? v : undefined}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const localDay = (d: Date) => ymd(d);
