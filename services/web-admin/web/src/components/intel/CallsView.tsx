import { td as shown } from "@/i18n";
import { word } from "@/lib/words";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQuery, keepPreviousData } from "@tanstack/react-query";
import {
  AlertTriangle, Bot, ClipboardCheck, FileText, Gauge, Loader2, Lock, Mic, PhoneCall, RefreshCw, Search, Sparkles, X,
} from "lucide-react";
import {exportRows} from "./ReviewTools";
import {phase,party,TONE_EMOJI,MOOD} from "@/lib/callIntel";
import { api, ApiError, errorText } from "@/lib/api";
import { tenantPath, useTenantId } from "@/lib/session";
import { duration } from "@/lib/format";
import { cn } from "@/lib/cn";
import {
  NO_FILTERS, PERIODS, activeCount, apiQuery, filtersFromSearch, filtersToSearch, languageName, when,
  type CallFilters, type CallRow, type CallsPage, type CallsSummary, type FilterOptions, type Period,
} from "@/lib/callIntel";
import { SegmentedControl, StatusPill } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { DirectionMark, MoodPill, OutcomePill, ScorePill, StatTile } from "./bits";

const PAGE = 50;
const pct = (n: number, of: number) => (of > 0 ? Math.round((n * 100) / of) : null);
const num = (n: number | null | undefined) => (n === null || n === undefined ? "–" : n.toLocaleString());

const HANDLED = [
  { value: "all", label: "People or AI" }, { value: "person", label: "People" }, { value: "ai", label: "AI agents" },
  { value: "ai_then_person", label: "AI agent, then a person" }, { value: "none", label: "Nobody (not answered)" },
];
const MOODS = [{ value: "all", label: "Any tone" }, ...(["positive", "neutral", "negative"] as const)
  .map(value => ({ value, label: `${TONE_EMOJI[value]} ${MOOD[value].label}` })), { value: "unrated", label: "Unrated" }];
const QUALITY = [
  { value: "all", label: "Any quality" }, { value: "passed", label: "Passed" }, { value: "below", label: "Below the pass mark" },
  { value: "review", label: "Flagged for review" }, { value: "auto_fail", label: "Failed a must-pass question" }, { value: "unscored", label: "Not scored" },
];
const DIRECTIONS = [{ value: "all", label: "Any direction" }, { value: "inbound", label: "Incoming" }, { value: "outbound", label: "Outgoing" }, { value: "internal", label: "Internal" }];
const STAGES=[["all","Any analysis"],["recording","Has recording"],["transcript","Has transcript"],["summary","Has summary"],["ai_summary","AI summary"],["no_transcript","Missing transcript"],["no_summary","Missing summary"],["pending","Processing"],["unprocessed","Unprocessed"],["failed","Failed"],["partial","Incomplete QA"],["silent","No speech"],["follow_up","Follow-up needed"]].map(([value,label])=>({value:value!,label:label!}));
const LANGS = [{ value: "all", label: "Any language" }, { value: "en", label: "English" }, { value: "ar", label: "Arabic" },{value:"mul",label:"Multilingual"}];

/**
 * Call intelligence, calls view: every call of the period with what the AI found in it (why the customer
 * called, a one-line summary, mood, quality score). The tiles count the period and narrow the list when
 * pressed; a row opens the call's record (transcript, AI summary, quality answers, the customer).
 */
export function CallsView({ viewSwitch }: { viewSwitch?: ReactNode }) {
  const tid = useTenantId();
  const navigate = useNavigate();
  const location = useLocation();
  const [sp, setSp] = useSearchParams();
  const f = useMemo(() => filtersFromSearch(sp), [sp]);
  const set = (patch: Partial<CallFilters>) => setSp(filtersToSearch({ ...f, ...patch }, sp), { replace: true });
  // The search box's delayed change goes through the latest render's set, so it does not undo a filter or
  // period picked while it was waiting.
  const latestSet = useRef(set);
  latestSet.current = set;
  const toggle = <K extends keyof CallFilters>(k: K, v: CallFilters[K]) => set({ [k]: f[k] === v ? "" : v } as Partial<CallFilters>);

  // The search box waits for a pause in typing before it asks.
  const [text, setText] = useState(f.q);
  useEffect(() => { setText(f.q); }, [f.q]);
  useEffect(() => {
    if (text.trim() === f.q) return;
    const t = setTimeout(() => latestSet.current({ q: text.trim() }), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const base = `/tenants/${tid}/call-intelligence`;
  const narrowed = activeCount(f) > 0;
  const options = useQuery({ queryKey: ["ci-calls", tid, "filters"], queryFn: () => api<FilterOptions>(`${base}/filters`), staleTime: 300_000, retry: false });
  const period = useQuery({
    queryKey: ["ci-calls", tid, "summary", f.period], queryFn: () => api<CallsSummary>(`${base}/calls/summary?${apiQuery(f, { periodOnly: true })}`),
    staleTime: 30_000, retry: false, placeholderData: keepPreviousData,
  });
  const matching = useQuery({
    queryKey: ["ci-calls", tid, "summary", f], queryFn: () => api<CallsSummary>(`${base}/calls/summary?${apiQuery(f)}`),
    enabled: narrowed, staleTime: 30_000, retry: false, placeholderData: keepPreviousData,
  });
  const list = useInfiniteQuery({
    queryKey: ["ci-calls", tid, "list", f],
    queryFn: ({ pageParam }) => api<CallsPage>(`${base}/calls?${apiQuery(f)}&limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    refetchInterval:q=>q.state.data?.pages.some(p=>p.items.some(c=>c.processing==="pending"))?7000:false,
    initialPageParam: "", getNextPageParam: (last) => last.next_cursor ?? undefined, staleTime: 30_000, retry: false, placeholderData: keepPreviousData,
  });
  const rows = useMemo(() => (list.data?.pages ?? []).flatMap((p) => p.items), [list.data]);
  useEffect(()=>{if(list.dataUpdatedAt && !list.isPlaceholderData){void period.refetch();if(narrowed)void matching.refetch()}},[list.dataUpdatedAt]);
  const P = narrowed?matching.data:period.data;
  const [exporting,setExporting]=useState(false);
  async function download(){
    setExporting(true);
    try{
      const out:CallRow[]=[];let cursor="";
      const query=apiQuery(f);
      do{const page:CallsPage=await api(base+"/calls?"+query+"&full_summary=1&limit="+PAGE+(cursor?"&cursor="+encodeURIComponent(cursor):""));
      out.push(...page.items);cursor=page.next_cursor||"";}while(cursor);
      exportRows(out);
    } catch(err){window.alert(errorText(err))}finally{setExporting(false)}
  }
  const total = narrowed ? matching.data?.total : P?.total;
  const forbidden = [list.error, period.error].some((e) => e instanceof ApiError && e.status === 403);

  const open = (c: CallRow) => navigate(tenantPath(tid, `intelligence/calls/${c.call_id}`), {
    state: { ids: rows.map((r) => r.call_id), back: location.pathname + location.search },
  });
  const queueOpts = [{ value: "all", label: "Any queue" }, ...(options.data?.queues ?? []).map((q) => ({ value: q.id, label: q.name }))];
  const whoOpts = [
    { value: "all", label: "Any agent" },
    ...(options.data?.ai_agents ?? []).map((a) => ({ value: `ai:${a.id}`, label: `${a.name} (AI agent)` })),
    ...(options.data?.agents ?? []).map((a) => ({ value: `ext:${a.extension}`, label: a.name })),
  ];
  const who = f.ai_agent ? `ai:${f.ai_agent}` : f.extension ? `ext:${f.extension}` : "all";
  const periodLabel = PERIODS.find((p) => p.value === f.period)!.title; // "Last 7 days"

  const chips: Array<[string, Partial<CallFilters>]> = [];
  if (f.topic) chips.push([`Reason: ${f.topic}`, { topic: "" }]);
  if (f.has) chips.push([STAGES.find(x=>x.value===f.has)?.label??f.has, { has: "" }]);
  if (f.language) chips.push([languageName(f.language) ?? f.language, { language: "" }]);
  if (f.direction) chips.push([DIRECTIONS.find((d) => d.value === f.direction)?.label ?? f.direction, { direction: "" }]);

  const header = (
    <PageHeader
      title={<span className="flex flex-wrap items-center gap-2">Call intelligence
        {P && P.conversations > 0 && (
          <StatusPill tone="ai" icon={<Sparkles />} title={`${P.scored.toLocaleString()} of ${P.conversations.toLocaleString()} conversations in this period have a quality score`}>
            {P.scored.toLocaleString()} of {P.conversations.toLocaleString()} AI-scored
          </StatusPill>)}
      </span>}
      description="Explore recordings, call summaries and evidence behind each quality score."
      actions={<>
        {viewSwitch}
        <SegmentedControl label="Period" value={f.period} onChange={(v: Period) => set({ period: v })}
          options={PERIODS.map((p) => ({ value: p.value, label: p.label, title: p.title }))} />
        <Button variant="secondary" size="icon" aria-label="Refresh" title="Refresh"
          onClick={() => { void list.refetch(); void period.refetch(); if (narrowed) void matching.refetch(); }}>
          <RefreshCw className={cn("h-4 w-4", list.isRefetching && "animate-spin")} />
        </Button>
      </>}
    />
  );

  if (forbidden) {
    return (
      <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {header}
        <Card><EmptyState icon={<Lock />} title="Call intelligence is for supervisors and quality reviewers"
          description="Ask an administrator for the supervisor or quality role to read calls, transcripts and scores here." /></Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6" data-testid="ci-calls">
      {header}

      <div className="mb-2 flex items-center justify-between gap-3 text-xs text-muted-fg"><span>{narrowed?"Filtered results":"All calls"} · {shown(periodLabel)}</span><Button variant="secondary" size="sm" disabled={exporting||!total} onClick={()=>void download()}>{exporting?"Exporting…":"Export filtered CSV"}</Button></div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile testId="tile-calls" label="Calls" icon={<PhoneCall />} loading={period.isLoading} value={num(P?.total)}
          hint={P ? `${num(P.answered)} answered by people · ${num(P.not_answered)} not answered${P.menu_only ? ` · ${num(P.menu_only)} menu only` : ""}` : undefined} />
        <StatTile testId="tile-ai" label="Resolved by AI" icon={<Bot />} tone="ai" loading={period.isLoading} value={num(P?.resolved_by_ai)}
          hint={P ? `${pct(P.resolved_by_ai, P.total) ?? 0}% of calls, without a person` : undefined}
          onClick={() => toggle("handled", "ai")} active={f.handled === "ai"} />
        <StatTile testId="tile-transcripts" label="With transcript" icon={<FileText />} tone="info" loading={period.isLoading} value={num(P?.with_transcript)}
          hint={P ? `${pct(P.with_transcript, P.conversations) ?? 0}% of conversations · ${num(P.with_summary)} summarised` : undefined}
          onClick={() => toggle("has", "transcript")} active={f.has === "transcript"} />
        <StatTile testId="tile-score" label="Service QA" icon={<Gauge />} tone="success" loading={period.isLoading}
          value={P?.avg_score_pct === null || P?.avg_score_pct === undefined ? "–" : <>{P.avg_score_pct.toFixed(1)}<span className="ml-1 text-[13px] font-medium text-muted-fg">/ 100</span></>}
          hint={P ? `${num(P.below_pass)} below pass · all calls` : undefined}
          onClick={() => toggle("quality", "below")} active={f.quality === "below"} />
        <StatTile testId="tile-mood" label="Negative tone" icon={<span className="text-base">{TONE_EMOJI.negative}</span>} tone="danger" loading={period.isLoading} value={P?.with_mood?num(P.negative):"No data"}
          hint={P && P.with_mood > 0 ? `${num(P.with_mood)} ${P.with_mood === 1 ? "call" : "calls"} with tone data` : "No tone measured"}
          onClick={() => toggle("mood", "negative")} active={f.mood === "negative"} />
        <StatTile testId="tile-review" label="To review" icon={<ClipboardCheck />} tone="warning" loading={period.isLoading} value={num(P?.needs_review)}
          hint="flagged for a person to check"
          onClick={() => toggle("quality", "review")} active={f.quality === "review"} />
      </div>

      {P&&<div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-border bg-card px-4 py-3 text-xs text-muted-fg">
      <strong className="text-fg">Internal QA · {P.internal_avg==null?"No scores":P.internal_avg.toFixed(1)+" / 100"} ({P.internal_scored??0})</strong>
      <span>{P.ai_summaries??0} AI summaries</span><span>{P.scored} AI scores</span><span>{P.reviewed??0} reviewed</span><span>{P.rules_only??0} rules only</span>
      <button className="text-primary hover:underline" onClick={()=>toggle("has","partial")}>{P.partial??0} incomplete evaluations</button>
      <span>{P.placeholders??0} without a real transcript</span></div>}
      <Card className="mt-4 min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-4 sm:px-5">
          <h2 className="text-[14px] font-semibold tracking-tight">Calls</h2>
          <span className="text-[12.5px] text-muted-fg" aria-live="polite" data-testid="ci-count">
            {total === undefined ? "" : `${total.toLocaleString()} ${total === 1 ? "call" : "calls"}${narrowed ? total===1?" matches":" match" : ""} · ${shown(periodLabel)}`}
          </span>
          {narrowed && (
            <button type="button" className="ml-auto inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline"
              onClick={() => { setText(""); setSp(filtersToSearch({ ...NO_FILTERS, period: f.period }, sp), { replace: true }); }}>
              <X className="h-3.5 w-3.5" aria-hidden />Clear filters
            </button>
          )}
        </div>

        <div className="grid gap-2 px-4 pt-3 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
          <div className="relative sm:col-span-2 lg:col-span-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
            <Input type="search" aria-label="Search calls" placeholder="Name, number, ID or transcript" className="pl-9"
              value={text} onChange={(e) => setText(e.target.value)} />
          </div>
          <Labelled id="ci-f-handled" label="Handled by"><Select id="ci-f-handled" value={f.handled || "all"} options={HANDLED}
            onValueChange={(v) => set({ handled: v === "all" ? "" : v as CallFilters["handled"] })} /></Labelled>
          <Labelled id="ci-f-who" label="Agent"><Select id="ci-f-who" value={who} options={whoOpts}
            onValueChange={(v) => set({ ai_agent: v.startsWith("ai:") ? v.slice(3) : "", extension: v.startsWith("ext:") ? v.slice(4) : "" })} /></Labelled>
          <Labelled id="ci-f-queue" label="Queue"><Select id="ci-f-queue" value={f.queue || "all"} options={queueOpts}
            onValueChange={(v) => set({ queue: v === "all" ? "" : v })} /></Labelled>
          <Labelled id="ci-f-mood" label="Tone"><Select id="ci-f-mood" value={f.mood || "all"} options={MOODS}
            onValueChange={(v) => set({ mood: v === "all" ? "" : v as CallFilters["mood"] })} /></Labelled>
          <Labelled id="ci-f-quality" label="Quality"><Select id="ci-f-quality" value={f.quality || "all"} options={QUALITY}
            onValueChange={(v) => set({ quality: v === "all" ? "" : v as CallFilters["quality"] })} /></Labelled>
          <Labelled id="ci-f-direction" label="Direction"><Select id="ci-f-direction" value={f.direction || "all"} options={DIRECTIONS}
            onValueChange={(v) => set({ direction: v === "all" ? "" : v as CallFilters["direction"] })} /></Labelled>
          <Labelled id="ci-f-stage" label="Analysis"><Select id="ci-f-stage" value={f.has||"all"} options={STAGES} onValueChange={v=>set({has:v==="all"?"":v})}/></Labelled>
          <Labelled id="ci-f-language" label="Language"><Select id="ci-f-language" value={f.language || "all"} options={LANGS}
            onValueChange={(v) => set({ language: v === "all" ? "" : v })} /></Labelled>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3 sm:px-5" data-testid="ci-topics">
          <span className="mr-1 text-[11.5px] font-medium text-muted-fg">Topics</span>
          {period.isLoading ? <Skeleton className="h-6 w-64" /> : (P?.topics ?? []).slice(0, 6).map((t) => (
            <button key={t.topic} type="button" aria-pressed={f.topic.toLowerCase() === t.topic.toLowerCase()} onClick={() => toggle("topic", t.topic)}
              className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors",
                f.topic.toLowerCase() === t.topic.toLowerCase() ? "border-primary bg-primary/10 text-primary" : "border-border text-fg hover:bg-muted")}>
              {t.topic}<span className="tabular text-[11px] font-normal text-muted-fg">{t.calls.toLocaleString()}</span>
            </button>
          ))}
          {P && P.topics.length === 0 && <span className="text-[12px] text-muted-fg">No reasons found in this period yet.</span>}
        </div>
        {chips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pt-2 sm:px-5">
            {chips.map(([label, patch]) => (
              <button key={label} type="button" onClick={() => set(patch)} aria-label={`Remove filter: ${label}`}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11.5px] font-medium hover:bg-muted/70">
                {label}<X className="h-3 w-3" aria-hidden />
              </button>
            ))}
          </div>
        )}

        <div className="px-2 pb-2 pt-3 sm:px-3">
          {list.isLoading ? <div className="space-y-2 px-2 pb-3">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-11" />)}</div>
            : list.error ? <EmptyState icon={<AlertTriangle />} title="The calls could not be loaded" description={errorText(list.error)}
                action={<Button variant="secondary" onClick={() => void list.refetch()}>Try again</Button>} />
            : rows.length === 0 ? <EmptyState icon={<PhoneCall />} title={narrowed ? "No calls match these filters" : "No calls in this period"}
                description={narrowed ? "Try a longer period or remove a filter." : "Calls appear here as soon as they end."} />
            : <CallsTable rows={rows} open={open} tid={tid} dim={list.isPlaceholderData} />}
          {list.hasNextPage && (
            <div className="flex justify-center py-3">
              <Button variant="secondary" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage} data-testid="ci-more">
                {list.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}Show more calls
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

function Labelled({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <span className="block min-w-0"><label htmlFor={id} className="sr-only">{label}</label>{children}</span>;
}

const th = "whitespace-nowrap border-b border-border px-2 pb-2 text-left text-[10.5px] font-semibold uppercase tracking-wide text-muted-fg";
const td = "px-2 py-2 align-middle";

function CallsTable({ rows, open, tid, dim }: { rows: CallRow[]; open: (c: CallRow) => void; tid: string; dim: boolean }) {
  return (
    // relative: the screen-reader-only texts in the table are absolutely placed, and must scroll with it instead of widening the page.
    <div role="region" aria-label="Calls" tabIndex={0} className={cn("scroll-thin relative w-full overflow-x-auto rounded-md transition-opacity", dim && "opacity-60")}>
      <table className="w-full border-collapse text-[12.5px]" data-testid="ci-table">
        <caption className="sr-only">Calls, newest first. Open a call for its transcript, summary and quality score.</caption>
        <thead>
          <tr>
            <th scope="col" className={th}>From → To</th>
            <th scope="col" className={th}>When · Length</th>
            <th scope="col" className={cn(th,"w-full")}>Topic & summary</th>
            <th scope="col" className={cn(th, "hidden md:table-cell")}>Tone</th>
            <th scope="col" className={th}>Quality</th>
            <th scope="col" className={th}>Analysis</th>
            <th scope="col" className={th}>Outcome</th>
            <th scope="col" className={th}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const name=party(c.from)+" → "+party(c.to);
            return (
              <tr key={c.id} onClick={() => open(c)} data-testid="ci-row"
                className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/60 focus-within:bg-muted/60">
                <td className={cn(td, "max-w-[230px]")}>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <DirectionMark call={c} />
                    <span className="min-w-0">
                      <Link to={tenantPath(tid, `intelligence/calls/${c.call_id}`)} onClick={(e) => { e.preventDefault(); e.stopPropagation(); open(c); }}
                        className="block truncate text-[13px] font-semibold leading-tight hover:underline">{name}</Link>
                      <span className="block truncate text-[11.5px] leading-tight text-muted-fg">
                        {word(c.direction)} · #{c.id}
                      </span>
                      <span className="mt-1 block md:hidden">
                        <MoodPill mood={c.mood} estimated={c.tone_estimated} />
                        {c.topic && <span className="mt-1 block truncate text-[11.5px] leading-tight">{c.topic}</span>}
                      </span>
                    </span>
                  </span>
                </td>
                <td className={cn(td,"whitespace-nowrap tabular")}><div>{when(c.started_at)}</div><span className="text-xs text-muted-fg">{duration(c.duration_seconds)} · {languageName(c.language)??"–"}</span></td>
                <td className={cn(td,"min-w-[175px] max-w-[310px]")}>
                  <div className="truncate font-medium">{c.topic || (c.summary ? "Call summary" : phase(c))}</div>
                  {c.summary&&<div dir="auto" className="line-clamp-2 break-words text-xs leading-5 text-muted-fg" title={c.summary}>{c.summary.replace(/^English:\s*/i, "").split(/\s+العربية\s*:/)[0]}</div>}
                  {c.follow_up&&<span className="text-xs text-warning">Follow-up needed</span>}
                </td>
                <td className={cn(td, "hidden md:table-cell")}><MoodPill mood={c.mood} estimated={c.tone_estimated}/></td>
                <td className={td}>{c.score?<ScorePill score={c.score}/>:<span className="text-xs text-muted-fg">{c.qa_method==="partial"?"Incomplete":c.qa_method==="insufficient"?"Insufficient speech":c.handled_by==="none"?"Ineligible":"Unscored"}</span>}<div className="text-[11px] text-muted-fg">{c.score && (c.direction==="internal"?"Internal · ":"")}{c.score&&c.qa_method?.toUpperCase()}</div></td>
                <td className={cn(td,"whitespace-nowrap")}><div className="flex items-center gap-1 text-xs">{c.recorded&&<Mic aria-label="Recorded" className="h-3 w-3"/>}{c.has_transcript&&<FileText aria-label="Has a transcript" className="h-3 w-3"/>}{c.summary_method==="model"&&<Sparkles aria-label="AI summary" className="h-3 w-3 text-ai"/>}<span className={c.processing==="failed"?"text-danger":c.has_transcript?"text-success":"text-muted-fg"}>{phase(c)}</span></div>{c.summary&&<div className="text-[11px] text-muted-fg">{c.summary_method==="model"?"AI summary":c.summary_method==="human"?"Agent summary":"From transcript"}</div>}</td>
                <td className={td}><OutcomePill call={c}/></td>
                <td className={td}><button className="text-xs font-semibold text-primary hover:underline" onClick={ev=>{ev.stopPropagation();open(c)}}>Review</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
