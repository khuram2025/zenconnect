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
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  return String(v);
}

type Tab = "dashboards" | "reports" | "ask";

export function ReportsPage() {
  const tid = useTenantId();
  const [tab, setTab] = useState<Tab>("dashboards");
  const [preset, setPreset] = useState("today");
  const catalog = useQuery({ queryKey: ["rpt", tid, "catalog"], queryFn: () => svc<{ analytics_enabled?: boolean }>("reporting", `${rp(tid)}/catalog`), staleTime: 5 * 60_000 });

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Reports" description="How the contact center is doing over time: service level, waiting and abandoned calls, agent performance, AI agents and quality. Live figures are on the wallboard." />
      <ServiceGate service="reporting">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "dashboards", label: <><LayoutDashboard className="h-3.5 w-3.5" />Dashboards</> },
              { id: "reports", label: <><BarChart3 className="h-3.5 w-3.5" />Reports</> },
              { id: "ask", label: <><Sparkles className="h-3.5 w-3.5" />Ask a question</> },
            ]}
          />
          {tab !== "ask" && (
            <div className="mb-4 w-44">
              <Select value={preset} onValueChange={setPreset} options={PRESETS.map(([v, l]) => ({ value: v, label: l }))} />
            </div>
          )}
        </div>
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
  const [key, setKey] = useState("contact_center");
  const data = useQuery({
    queryKey: ["rpt", tid, "dashboard", key, preset],
    queryFn: () => svc<{ dashboard: Dashboard; widgets: Widget[] | null }>("reporting", `${rp(tid)}/dashboards/${encodeURIComponent(key)}?preset=${preset}`)
      .then((d) => ({ ...d, widgets: (d.widgets ?? []).map((w) => ({ ...w, result: fixResult(w.result) })) })),
    refetchInterval: preset === "today" ? 60_000 : false,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button key={o.value} type="button" onClick={() => setKey(o.value)} className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", key === o.value ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
            {o.label}
          </button>
        ))}
      </div>
      {data.isLoading ? (
        <div className="grid gap-4 md:grid-cols-12">{[12, 8, 4].map((w, i) => <Skeleton key={i} className={cn("col-span-12", i === 0 ? "h-28" : "h-72", w === 8 ? "md:col-span-8" : w === 4 ? "md:col-span-4" : "")} />)}</div>
      ) : data.error ? (
        <Card><EmptyState icon={<AlertTriangle />} title="This dashboard could not be loaded" description={errorText(data.error)} /></Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-12">
          {data.data?.widgets.map((w) => (
            <div key={w.key} className="col-span-12 min-w-0 md:[grid-column:span_var(--w)/span_var(--w)]" style={{ ["--w" as string]: String(w.width || 12) }}>
              <WidgetCard w={w} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
            <Card key={m.key} className="p-4">
              <div className="truncate text-[12px] font-medium text-muted-fg" title={m.label}>{m.label}</div>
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
  return (
    <div className={cn("overflow-x-auto scroll-thin", compact && "max-h-80 overflow-y-auto")}>
      <Table>
        <thead><tr>{r.columns.map((c) => <Th key={c.key} className={cn(c.kind === "metric" && "text-right")}>{c.label}</Th>)}</tr></thead>
        <tbody>
          {r.rows.map((row, i) => (
            <tr key={i} className="hover:bg-subtle/60">
              {r.columns.map((c) => <Td key={c.key} className={cn(c.kind === "metric" ? "text-right tabular" : "whitespace-nowrap")}>{cell(row[c.key], c.unit)}</Td>)}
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
  const [key, setKey] = useState<string | null>(null);
  const current = items.find((r) => r.key === key) ?? items[0];
  const groups = useMemo(() => {
    const m = new Map<string, StandardReport[]>();
    for (const r of items) m.set(r.category, [...(m.get(r.category) ?? []), r]);
    return [...m.entries()];
  }, [items]);

  if (list.isLoading) return <div className="grid gap-4 md:grid-cols-[240px_1fr]"><Skeleton className="h-96" /><Skeleton className="h-96" /></div>;
  return (
    <div className="grid gap-4 md:grid-cols-[240px_minmax(0,1fr)]">
      <Card className="h-fit p-2">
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
  const [grain, setGrain] = useState(report.grains?.[0] ?? "");
  const qs = `preset=${preset}${grain ? `&grain=${grain}` : ""}`;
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
    mutationFn: (question: string) => svc<Answer>("reporting", `${rp(tid)}/analytics/ask`, { method: "POST", body: { question, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone } })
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
