import { displayZone, zoneName } from "@/lib/zone";
import { Operations } from "@/components/Operations";
import {publicPilot} from "@/lib/pilot";
import { Link,useSearchParams } from "react-router-dom";
import { outcomes,sortRows } from "@/lib/workspaceData";
import { tenantPath } from "@/lib/session";
import { useMemo, useState, type FormEvent } from "react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, BarChart3, Download, FileSpreadsheet, LayoutDashboard, Loader2, MessageSquareText, Sparkles, TrendingDown, TrendingUp } from "lucide-react";
import { errorText } from "@/lib/api";
import { useTenantId } from "@/lib/session";
import { svc, ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { Tabs } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { SeriesChart, formatValue, type Series } from "@/components/charts/SeriesChart";

// ---- reporting service shapes (services/reporting/openapi.yaml) ----
interface Column { key: string; label: string; kind: "dimension" | "metric" | string; unit?: string }
interface Range { from: string; to: string; time_zone: string; label?: string }
interface Result {
  explanation?: string; period?: Range; columns: Column[]; rows: Array<Record<string, unknown>>; totals?: Record<string, unknown>;
  truncated?: boolean; chart?: { type: "line" | "bar" | "kpi"; labels: string[]; series: Series[] } | null;
}
interface ListResult { report: string; period?: Range; columns: Column[]; items: Array<Record<string, unknown>>; next_cursor: string | null }
interface StandardReport { key: string; title: string; description: string; category: string; grains?: string[]; list?: boolean; chart?: string }
interface Widget { key: string; title?: string; viz: "kpi" | "line" | "bar" | "table"; width?: number; result?: Result; error?: string }
interface Dashboard { key?: string; id?: string; title: string; description?: string; builtin?: boolean }
interface Answer {
  status: "answered" | "clarify" | "rejected" | "failed"; message?: string; explanation?: string; narrative?: string; result?: Result;
  drill_down?: { report: string; period: { preset?: string; from?: string; to?: string }; filters?: Record<string, string[]> };
}

const PRESETS = [
  ["today", "Today"], ["yesterday", "Yesterday"], ["this_week", "This week"], ["last_week", "Last week"], ["last_7_days", "Last 7 days"],
  ["this_month", "This month"], ["last_month", "Last month"], ["last_30_days", "Last 30 days"], ["last_90_days", "Last 90 days"], ["this_year", "This year"],
] as const;
const CATEGORY: Record<string, string> = { queues: "Queues", agents: "Agents", calls: "Calls", contacts: "Contacts", ai: "AI agents", quality: "Quality" };
const rp = (tid: string) => `tenants/${tid}/reporting`;

// The service sends null for empty lists (no rows in the period); turn those into [] once, here.
function fixResult(r: Result | null | undefined): Result | undefined {
  if (!r) return undefined;
  const chart = r.chart ? { ...r.chart, labels: r.chart.labels ?? [], series: (r.chart.series ?? []).map((s) => ({ ...s, values: s.values ?? [] })) } : r.chart;
  return { ...r, columns: r.columns ?? [], rows: r.rows ?? [], chart };
}

// A change against the previous period: signed, and in points for percentages.
function delta(v: number, unit?: string) {
  const sign = v > 0 ? "+" : "−";
  if (unit === "percent") return `${sign}${Math.abs(v).toFixed(Math.abs(v) >= 10 ? 0 : 1)} pts`;
  return `${sign}${formatValue(Math.abs(v), unit)}`;
}

function cell(v: unknown, unit?: string) {
  if (typeof v === "number") return formatValue(v, unit);
  if (v === null || v === undefined || v === "") return "–";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).toLocaleString("en-GB", { timeZone: displayZone(), day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  return String(v);
}

type Tab = "dashboards" | "reports" | "ask" | "daily";

export function ReportsPage() {
  const tid = useTenantId();
  const [params,update]=useSearchParams();
  const tab:Tab=publicPilot&&params.get("view")==="daily"?"daily":params.get("view")==="reports"?"reports":params.get("view")==="ask"?"ask":"dashboards";
  const preset=PRESETS.find(item=>item[0]===params.get("preset"))?.[0]??"today";
  const setTab=(view:Tab)=>{const next=new URLSearchParams(params);next.set("view",view);next.delete("focus");update(next)};
  const setPreset=(preset:string)=>update({...Object.fromEntries(params),preset});
  const catalog = useQuery({ queryKey: ["rpt", tid, "catalog"], queryFn: () => svc<{ analytics_enabled?: boolean }>("reporting", `${rp(tid)}/catalog`), staleTime: 5 * 60_000 });

  return (
    <div className="mx-auto max-w-[1520px] px-3 py-6 sm:px-6">
      <PageHeader title="Reports" description="Compare performance, explore queue outcomes and export detailed results." actions={<Link className="zc-action" to={tenantPath(tid,"wallboard")}>Live wallboard <ArrowUpRight size={16}/></Link>}/>
      <ServiceGate service="reporting">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="max-w-full overflow-auto scroll-thin"><Tabs<Tab>
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "dashboards", label: <><LayoutDashboard className="h-3.5 w-3.5" />Dashboards</> },
              ...(publicPilot?[{id:"daily" as const,label:<>Daily briefing</>}]:[]),
              { id: "reports", label: <><BarChart3 className="h-3.5 w-3.5" />Reports</> },
              { id: "ask", label: <><Sparkles className="h-3.5 w-3.5" />Ask a question</> },
            ]}
          /></div>
          {tab !== "ask" && tab !== "daily" && (
            <div className="mb-4 w-44">
              <Select value={preset} onValueChange={setPreset} options={PRESETS.map(([v, l]) => ({ value: v, label: l }))} />
            </div>
          )}
        </div>
        {tab==="daily"&&<Operations tid={tid}/>}
        {tab === "dashboards" && <DashboardsTab tid={tid} preset={preset} />}
        {tab === "reports" && <ReportsTab tid={tid} preset={preset} />}
        {tab === "ask" && <AskTab tid={tid} enabled={catalog.data?.analytics_enabled !== false} />}
      </ServiceGate>
    </div>
  );
}

// ---------------------------------------------------------------- Dashboards

function DashboardsTab({ tid, preset }: { tid: string; preset: string }) {
  const list = useQuery({ queryKey: ["rpt", tid, "dashboards"], queryFn: () => svc<{ builtin: Dashboard[]; custom: Array<{ id: string; name: string }> }>("reporting", `${rp(tid)}/dashboards`) });
  const options = [...(list.data?.builtin ?? []).map((d) => ({ value: d.key!, label: d.title })), ...(list.data?.custom ?? []).map((d) => ({ value: d.id, label: d.name }))];
  const [params,update]=useSearchParams();
  const key=options.find(o=>o.value===params.get("dashboard"))?.value??"contact_center";
  const setKey=(dashboard:string)=>update({...Object.fromEntries(params),dashboard});
  const data = useQuery({
    queryKey: ["rpt", tid, "dashboard", key, preset],
    queryFn: () => svc<{ dashboard: Dashboard; widgets: Widget[] | null }>("reporting", `${rp(tid)}/dashboards/${encodeURIComponent(key)}?preset=${preset}&time_zone=${encodeURIComponent(displayZone())}`)
      .then((d) => ({ ...d, widgets: (d.widgets ?? []).map((w) => ({ ...w, result: fixResult(w.result) })) })),
    refetchInterval: preset === "today" ? 60_000 : false,
  });

  const widgets=data.data?.widgets??[];
  const breakdown=key==="contact_center"&&!!outcomes(widgets.find(w=>w.key==="by_queue")?.result?.rows??[]).length;
  const order=["kpis","by_queue","by_hour","queues","sl_trend"];
  const visible=breakdown?[...widgets].sort((a,b)=>order.indexOf(a.key)-order.indexOf(b.key)):widgets;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button key={o.value} type="button" aria-pressed={key===o.value} onClick={() => setKey(o.value)} className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", key === o.value ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
            {o.label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-fg">
        <span>{data.data?.dashboard?.description} {zoneName(data.data?.widgets.find(w=>w.result?.period)?.result?.period?.time_zone)}</span>
        <Button size="sm" variant="ghost" disabled={data.isFetching} onClick={()=>void data.refetch()}>{data.isFetching?"Refreshing…":"Refresh"}{data.dataUpdatedAt>0?" · "+new Date(data.dataUpdatedAt).toLocaleTimeString([], { timeZone: displayZone(), hour:"2-digit",minute:"2-digit"}):""}</Button>
      </div>
      {data.isLoading ? (
        <div className="grid gap-4 md:grid-cols-12">{[12, 8, 4].map((w, i) => <Skeleton key={i} className={cn("col-span-12", i === 0 ? "h-28" : "h-72", w === 8 ? "md:col-span-8" : w === 4 ? "md:col-span-4" : "")} />)}</div>
      ) : data.error ? (
        <Card><EmptyState icon={<AlertTriangle />} title="This dashboard could not be loaded" description={errorText(data.error)} /></Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-12">
          {visible.map((w) => {
            if(breakdown&&w.key==="by_queue")return <QueueBreakdown widgets={widgets} preset={preset} key="outcomes"/>;
            const width=breakdown?(w.key==="sl_trend"?12:w.key==="queues"?7:w.key==="by_hour"?5:w.width):w.width;
            return (
            <div key={w.key} className="col-span-12 min-w-0 md:[grid-column:span_var(--w)/span_var(--w)]" style={{ ["--w" as string]: String(width || 12) }}>
              <WidgetCard w={w} />
            </div>
          )})}
        </div>
      )}
    </div>
  );
}

function QueueBreakdown({widgets,preset}:{widgets:Widget[];preset:string}){
  const tid=useTenantId();
  const get=(key:string)=>widgets.find(w=>w.key===key)?.result;
  const data=get("by_queue");
  const queues=outcomes(data?.rows??[]);
  const [chosen,choose]=useState("");
  const [order,rank]=useState<"offered"|"abandoned"|"answered">("offered");
  const [q,search]=useState("");
  const sorted=queues.filter(r=>r.name.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a,b)=>b[order]-a[order]||b.offered-a.offered||a.name.localeCompare(b.name));
  const selected=sorted.find(x=>x.id===chosen)??sorted[0];
  const high=Math.max(1,...queues.map(x=>x.offered));
  const details=get("queues")?.rows.find(row=>row.queue===selected?.id);
  const total=queues.reduce((n,x)=>n+x.offered,0);
  const peak=sortRows(get("by_hour")?.rows??[],"offered",true)[0];
  const worst=[...queues].sort((a,b)=>b.abandoned-a.abandoned)[0];
  if(!queues.length)return null;
  const peakLabel=peak&&peak.hour_of_day!=null?String(peak.hour_of_day):"";
  return <Card className="col-span-12 min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4">
      <div><h2 className="text-base font-semibold">Queue outcomes</h2>
        <p className="mt-1 text-xs text-muted-fg">{data?.period?.label} · {queues.length} queues · Select a queue to inspect its results</p></div>
      <div className="flex flex-wrap gap-2">
        <Input type="search" className="w-40" placeholder="Find a queue" aria-label="Find a queue" value={q} onChange={e=>search(e.target.value)}/>
        <select className="zc-select" value={order} aria-label="Rank queues by" onChange={e=>{rank(e.target.value as typeof order);choose("")}}>
          <option value="offered">Most offered</option><option value="abandoned">Most abandoned</option><option value="answered">Most answered</option>
        </select>
      </div>
    </div>
    <div className="grid min-w-0 items-start gap-5 p-4 lg:grid-cols-[minmax(0,1fr)_302px]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 px-2 text-xs text-muted-fg">
          {["Answered","Abandoned","Other"].map((k,i)=><span className="flex items-center gap-1.5" key={k}><i className={cn("h-2.5 w-2.5 rounded-sm",["bg-teal-500","bg-rose-400","bg-slate-300"][i])}/>{k}</span>)}
        </div>
        <div className="max-h-80 overflow-auto scroll-thin p-1">
        {sorted.map(row=><button type="button" key={row.id} aria-pressed={row===selected} onClick={()=>choose(row.id)}
          className={cn("grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 rounded-lg px-2.5 py-2.5 text-left text-[13px] sm:grid-cols-[minmax(145px,37%)_minmax(0,1fr)_62px]",row===selected?"bg-primary/10 text-primary":"hover:bg-muted")}>
          <span className="break-words font-medium">{row.name}</span>
          <span aria-hidden="true" className="col-span-2 row-start-2 flex h-2.5 overflow-hidden rounded-full bg-muted/70 sm:col-span-1 sm:col-start-2 sm:row-start-1">
            {[row.answered,row.abandoned,row.other].map((n,i)=><i key={i} style={{width:100*n/high+"%"}} className={["bg-teal-500","bg-rose-400","bg-slate-300"][i]}/>)}
          </span>
          <span className="text-right font-semibold tabular">{row.offered} <span className="text-xs font-normal text-muted-fg">offered</span></span>
        </button>)}
        {!sorted.length&&<div className="p-8 text-center text-sm text-muted-fg">No matching queues</div>}
        </div>
      </div>
      {selected&&<div className="rounded-xl border border-border bg-subtle/70 p-4" aria-live="polite">
        <div className="text-xs font-semibold text-primary">{total?Math.round(100*selected.offered/total)+"% of all offers":"No offers"}</div>
        <h3 className="mt-1 break-words text-base font-semibold">{selected.name}</h3>
        <dl className="mt-3 grid grid-cols-2 gap-3">
          {[["Answered",selected.answered],["Abandoned",selected.abandoned],["Service level",cell(details?.service_level_pct,"percent")],["Abandon rate",cell(details?.abandon_rate_pct,"percent")],["Avg. answer",cell(details?.asa_seconds,"seconds")],["Other",selected.other]].map(([label,value])=><div key={label}><dt className="text-xs text-muted-fg">{label}</dt><dd className="mt-0.5 text-xl font-semibold tabular">{value}</dd></div>)}
        </dl>
        <p className="mt-3 border-t pt-3 text-xs leading-relaxed text-muted-fg">Other includes offers that were neither answered nor abandoned. Short abandons count in the bars and are excluded from both rates.</p>
        <Link className="zc-link mt-3" to={tenantPath(tid,"reports?"+new URLSearchParams({view:"reports",report:"queue_performance",preset,focus:selected.id}))}>View queue details <ArrowUpRight size={15}/></Link>
      </div>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-[13px]">
      {worst.abandoned>0?<button className="text-left font-medium text-primary hover:underline" onClick={()=>{search("");choose(worst.id);rank("abandoned")}}>Most abandoned · {worst.name} ({worst.abandoned}) ↗</button>:<span>No abandoned contacts in these queues</span>}
      {peakLabel&&!!peak.offered&&<span>Busiest hour · <b>{/^\d{1,2}$/.test(peakLabel)?peakLabel.padStart(2,"0")+":00":peakLabel}</b> {zoneName(get("by_hour")?.period?.time_zone)} · {String(peak.offered)} offered</span>}
    </div>
  </Card>
}

function WidgetCard({ w }: { w: Widget }) {
  const r = w.result;
  if (w.viz === "kpi") {
    // With compare=previous_period the service adds <key>_previous and <key>_change columns;
    // they belong under their metric's tile, not in tiles of their own.
    const metrics = (r?.columns ?? []).filter((c) => c.kind === "metric" && !/_(previous|change)$/.test(c.key));
    const at = (k: string) => (r?.totals?.[k] ?? r?.rows[0]?.[k]) as number | null | undefined;
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-[repeat(auto-fit,minmax(150px,1fr))]">
        {w.error ? <Card className="col-span-full p-4 text-[13px] text-danger">{w.error}</Card> : metrics.map((m) => {
          const v = at(m.key);
          const prev = at(`${m.key}_previous`);
          const change = at(`${m.key}_change`);
          const hasCompare = r?.columns.some((c) => c.key === `${m.key}_previous`);
          return (
            <Card key={m.key} className={cn("border-t-[3px] p-4",m.key==="abandon_rate_pct"?"border-t-rose-400":m.key==="service_level_pct"?"border-t-teal-500":m.key==="offered"?"border-t-blue-500":"border-t-indigo-300")}>
              <div className="text-[12px] font-medium text-muted-fg" title={m.label}>{m.label}</div>
              <div className="mt-1.5 text-[26px] font-semibold leading-none tracking-tight tabular">{formatValue(v, m.unit)}</div>
              {hasCompare && (
                <div className="mt-2 flex items-center gap-1 text-[11.5px] text-muted-fg" title={`Previous period: ${formatValue(prev, m.unit)}`}>
                  {typeof change === "number" && change !== 0 ? (
                    <>
                      {change > 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                      <span className="font-medium text-fg tabular">{delta(change, m.unit)}</span>
                      <span>vs {formatValue(prev, m.unit)}</span>
                    </>
                  ) : typeof change === "number" ? <span>Same as previous period</span> : <span>Previous {formatValue(prev, m.unit)}</span>}
                </div>
              )}
            </Card>
          );
        })}
      </div>
    );
  }
  return (
    <Card className="h-full">
      <CardHeader title={w.title ?? ""} description={r?.period?.label} />
      <div className="px-5 pb-5 pt-2">
        {w.error ? <p className="text-[13px] text-danger">{w.error}</p> : !r || r.rows.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-muted-fg">No data for this period yet.</p>
        ) : w.viz === "table" ? (
          <ResultTable r={r} compact />
        ) : r.chart && r.chart.type !== "kpi" ? (
          <SeriesChart labels={r.chart.labels} series={r.chart.series} type={w.viz === "line" ? "line" : "bar"} height={200} />
        ) : (
          <ResultTable r={r} compact />
        )}
      </div>
    </Card>
  );
}

function ResultTable({ r, compact }: { r: Result; compact?: boolean }) {
  const [sort,setSort]=useState<{key:string;desc:boolean}|null>(null);
  const rows=useMemo(()=>sort?sortRows(r.rows,sort.key,sort.desc):r.rows,[sort,r.rows]);
  return (
    <div className={cn("overflow-x-auto scroll-thin", compact && "max-h-80 overflow-y-auto")}>
      <Table>
        <thead><tr>{r.columns.map((c) => <Th key={c.key} aria-sort={sort?.key===c.key?(sort.desc?"descending":"ascending"):"none"} className={cn(c.kind === "metric" && "text-right")}><button className="whitespace-nowrap hover:text-primary" onClick={()=>setSort({key:c.key,desc:sort?.key===c.key?!sort.desc:c.kind==="metric"})}>{c.label} <span aria-hidden="true">{sort?.key===c.key?(sort.desc?"↓":"↑"):"↕"}</span></button></Th>)}</tr></thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="hover:bg-subtle/60">
              {r.columns.map((c) => <Td key={c.key} className={cn(c.kind === "metric" ? "text-right tabular" : "whitespace-nowrap")}>{c.key==="queue"?cell(row[c.key],c.unit).replaceAll("_"," "):cell(row[c.key], c.unit)}</Td>)}
            </tr>
          ))}
          {r.totals && Object.keys(r.totals).length > 0 && r.rows.length > 1 && (
            <tr className="border-t-2 border-border font-semibold">
              {r.columns.map((c, i) => <Td key={c.key} className={cn(c.kind === "metric" && "text-right tabular")}>{i === 0 ? "Total" : c.kind === "metric" ? cell(r.totals![c.key], c.unit) : ""}</Td>)}
            </tr>
          )}
        </tbody>
      </Table>
    </div>
  );
}

// ---------------------------------------------------------------- Standard reports

function ReportsTab({ tid, preset }: { tid: string; preset: string }) {
  const list = useQuery({ queryKey: ["rpt", tid, "standard"], queryFn: () => svc<{ items: StandardReport[] }>("reporting", `${rp(tid)}/standard`) });
  const items = list.data?.items ?? [];
  const [params,update]=useSearchParams();
  const [term,search]=useState("");
  const key=params.get("report");
  const setKey=(report:string)=>{const next=new URLSearchParams(params);next.set("report",report);next.delete("focus");update(next)};
  const current = items.find((r) => r.key === key) ?? items[0];
  const groups = useMemo(() => {
    const m = new Map<string, StandardReport[]>();
    for (const r of items) if([r.title,r.description,CATEGORY[r.category]].join(" ").toLowerCase().includes(term.trim().toLowerCase())) m.set(r.category, [...(m.get(r.category) ?? []), r]);
    return [...m.entries()];
  }, [items,term]);

  if (list.isLoading) return <div className="grid gap-4 md:grid-cols-[240px_1fr]"><Skeleton className="h-96" /><Skeleton className="h-96" /></div>;
  return (
    <div className="grid gap-4 md:grid-cols-[240px_minmax(0,1fr)]">
      <Card className="h-fit max-h-80 overflow-y-auto p-2 md:max-h-[72vh]"><Input className="mb-2" type="search" aria-label="Find a report" placeholder="Find a report" value={term} onChange={e=>search(e.target.value)}/>{list.isError?<p role="alert">{errorText(list.error)}</p>:!groups.length&&<p className="p-3 text-sm">No matching reports</p>}
        {groups.map(([cat, reps]) => (
          <div key={cat} className="mb-1">
            <div className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-fg">{CATEGORY[cat] ?? cat}</div>
            {reps.map((r) => (
              <button key={r.key} type="button" onClick={() => setKey(r.key)} className={cn("block w-full rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors", current?.key === r.key ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted")}>
                {r.title}
              </button>
            ))}
          </div>
        ))}
      </Card>
      {current && <ReportView key={current.key} tid={tid} report={current} preset={preset} />}
    </div>
  );
}

function ReportView({ tid, report, preset }: { tid: string; report: StandardReport; preset: string }) {
  const [params,update]=useSearchParams();
  const focus=report.key==="queue_performance"?params.get("focus"):null;
  const [grain, setGrain] = useState(report.grains?.[0] ?? "");
  const qs = `preset=${preset}&time_zone=${encodeURIComponent(displayZone())}${grain ? `&grain=${grain}` : ""}`;
  const url = `${rp(tid)}/standard/${report.key}?${qs}`;
  const agg = useQuery({
    queryKey: ["rpt", tid, "run", report.key, preset, grain],
    queryFn: () => svc<{ result: Result }>("reporting", url).then((d) => ({ result: fixResult(d.result) })),
    enabled: !report.list,
  });
  const listQ = useInfiniteQuery({
    queryKey: ["rpt", tid, "list", report.key, preset],
    initialPageParam: "",
    queryFn: ({ pageParam }) => svc<ListResult>("reporting", `${url}&limit=100${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`)
      .then((p) => ({ ...p, columns: p.columns ?? [], items: p.items ?? [] })),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    enabled: !!report.list,
  });
  const file = (format: "csv" | "xlsx") => `/api/v1/svc/reporting/${url}&format=${format}`;
  const r = agg.data?.result;
  const queue=focus?r?.rows.find(row=>row.queue===focus):undefined;
  const loading = report.list ? listQ.isLoading : agg.isLoading;
  const error = report.list ? listQ.error : agg.error;
  const listRows = listQ.data?.pages.flatMap((p) => p.items) ?? [];
  const listCols = listQ.data?.pages[0]?.columns ?? [];

  return (
    <div className="min-w-0 space-y-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold">{report.title}</h2>
            <p className="mt-0.5 max-w-2xl text-[13px] text-muted-fg">{r?.explanation ?? report.description}</p>
            {(r?.period ?? listQ.data?.pages[0]?.period)?.label && <p className="mt-1 text-[12px] text-muted-fg">{(r?.period ?? listQ.data?.pages[0]?.period)!.label}</p>}
          </div>
          <div className="flex items-center gap-2">
            {report.grains && report.grains.length > 1 && (
              <div className="w-32"><Select value={grain} onValueChange={setGrain} options={report.grains.map((g) => ({ value: g, label: g.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) }))} /></div>
            )}
            <a href={file("csv")} download className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted"><Download className="h-3.5 w-3.5" />CSV</a>
            <a href={file("xlsx")} download className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted"><FileSpreadsheet className="h-3.5 w-3.5" />Excel</a>
          </div>
        </div>
        {!report.list && r?.chart && r.chart.type !== "kpi" && r.rows.length > 0 && (
          <div className="border-t border-border px-5 py-4">
            <SeriesChart labels={r.chart.labels} series={r.chart.series} type={r.chart.type === "line" ? "line" : "bar"} />
          </div>
        )}
      </Card>
      {focus&&r&&<Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-words text-base font-semibold">{focus.replaceAll("_"," ")}</h3>
          <Button size="sm" variant="secondary" onClick={()=>{const next=new URLSearchParams(params);next.delete("focus");update(next)}}>Clear selection</Button>
        </div>
        {queue?<dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">{r.columns.filter(col=>col.kind==="metric").map(col=><div key={col.key} className="rounded-lg bg-muted/60 p-3"><dt className="text-xs text-muted-fg">{col.label}</dt><dd className="mt-1 text-lg font-semibold tabular">{cell(queue[col.key],col.unit)}</dd></div>)}</dl>:<p className="my-3 text-sm">No results for the selected queue in this period.</p>}
        <p className="mt-3 text-xs text-muted-fg">The table and file exports cover all queues for this period. Short abandons are excluded from service level and abandon rate.</p>
      </Card>}
      <Card>
        {loading ? <div className="space-y-2 p-5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-9" />)}</div>
          : error ? <EmptyState icon={<AlertTriangle />} title="This report could not run" description={errorText(error)} />
          : report.list ? (
            listRows.length === 0 ? <EmptyState icon={<BarChart3 />} title="Nothing in this period" /> : (
              <>
                <ResultTable r={{ columns: listCols, rows: listRows }} />
                {listQ.hasNextPage && <div className="flex justify-center border-t border-border p-3"><Button variant="ghost" loading={listQ.isFetchingNextPage} onClick={() => listQ.fetchNextPage()}>Load more</Button></div>}
              </>
            )
          ) : !r || r.rows.length === 0 ? <EmptyState icon={<BarChart3 />} title="Nothing in this period" description="Reports fill in as calls and chats are handled." />
          : <>
              <ResultTable r={r} />
              {r.truncated && <p className="border-t border-border px-5 py-2 text-[12px] text-muted-fg">Showing the first rows only. Export to get everything.</p>}
            </>}
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- Ask a question

const EXAMPLES = [
  "What was our service level by queue yesterday?",
  "How many calls were abandoned this week, by hour of day?",
  "Which agents had the longest handle time last month?",
  "How often did the AI agent hand calls to a person this week?",
];

function AskTab({ tid, enabled }: { tid: string; enabled: boolean }) {
  const [q, setQ] = useState("");
  const ask = useMutation({
    mutationFn: (question: string) => svc<Answer>("reporting", `${rp(tid)}/analytics/ask`, { method: "POST", body: { question, time_zone: displayZone() } })
      .then((a) => ({ ...a, result: fixResult(a.result) })),
  });
  const a = ask.data;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (q.trim()) ask.mutate(q.trim());
  };

  if (!enabled) {
    return <Card><EmptyState icon={<Sparkles />} title="Questions in plain words are turned off" description="A tenant admin can turn them on in report settings once an AI model is connected." /></Card>;
  }
  return (
    <div className="space-y-4">
      <Card className="p-5">
        <form onSubmit={submit} className="flex gap-2">
          <div className="relative flex-1">
            <MessageSquareText className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} maxLength={500} placeholder="Ask about calls, queues, agents or AI agents…" className="h-10 pl-9 text-[14px]" aria-label="Your question" />
          </div>
          <Button type="submit" className="h-10" loading={ask.isPending} disabled={!q.trim()}><Sparkles className="h-4 w-4" />Ask</Button>
        </form>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {EXAMPLES.map((x) => (
            <button key={x} type="button" onClick={() => { setQ(x); ask.mutate(x); }} className="rounded-full border border-border px-2.5 py-1 text-[12px] text-muted-fg transition-colors hover:border-primary/40 hover:text-fg">{x}</button>
          ))}
        </div>
        <p className="mt-3 text-[12px] text-muted-fg">Answers come from the same reports as everything else: the AI picks a report and its filters, it never writes queries or sees call content.</p>
      </Card>
      {ask.isPending && <Card className="flex items-center gap-2 p-5 text-[13px] text-muted-fg"><Loader2 className="h-4 w-4 animate-spin" />Working it out…</Card>}
      {ask.error && <Card className="p-5 text-[13px] text-danger">{errorText(ask.error)}</Card>}
      {a && !ask.isPending && (
        a.status === "answered" && a.result ? (
          <Card>
            <div className="px-5 py-4">
              {a.narrative && <p className="text-[14px] leading-relaxed">{a.narrative}</p>}
              {a.explanation && <p className="mt-1 text-[12.5px] text-muted-fg">{a.explanation}{a.result.period?.label ? ` · ${a.result.period.label}` : ""}</p>}
            </div>
            {a.result.chart && a.result.chart.type !== "kpi" && a.result.rows.length > 1 && (
              <div className="border-t border-border px-5 py-4"><SeriesChart labels={a.result.chart.labels} series={a.result.chart.series} type={a.result.chart.type === "line" ? "line" : "bar"} /></div>
            )}
            <div className="border-t border-border"><ResultTable r={a.result} compact /></div>
            {a.drill_down && <p className="flex items-center gap-1 border-t border-border px-5 py-2.5 text-[12px] text-muted-fg"><ArrowUpRight className="h-3.5 w-3.5" />Open the {a.drill_down.report.replace(/_/g, " ")} report for the individual records.</p>}
          </Card>
        ) : (
          <Card className={cn("p-5 text-[13.5px]", a.status === "failed" || a.status === "rejected" ? "text-danger" : "")}>
            {a.message ?? (a.status === "rejected" ? "That question is outside what reports can answer." : "No answer this time. Try rephrasing.")}
          </Card>
        )
      )}
    </div>
  );
}
