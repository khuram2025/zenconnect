import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Bot, ClipboardCheck, Download, Gauge, Languages, MessagesSquare, ShieldCheck, Smile, Sparkles, Users } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { useTenantId } from "@/lib/session";
import { svc, ServiceGate } from "@/lib/svc";
import { displayZone } from "@/lib/zone";
import { list, type AIAgentScore, type AgentScore } from "@/lib/quality";
import { useRegistryAgents } from "@/lib/aiAgentRegistry";
import {
  LANGUAGES, PERIOD_DAYS, SIGNAL, belowPass, coaching, dayIn, exportCsv, moodShare, periods, scoreTone, section, weighted,
  type CoverageResponse, type MoodDay, type TopicsResponse,
} from "@/lib/callIntelligence";
import { AvatarChip, DataTable, KpiTile, LineArea, SegmentedControl, StatusPill, formatValue, type Column } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { AskContactCenter } from "@/components/AskContactCenter";
import { CallsView } from "@/components/intel/CallsView";

const ci = (tid: string, path: string) => `tenants/${tid}/${path}`;
type Period = "7" | "30" | "90";
interface Person { extension: string; name: string }
interface AgentRow { name: string; extension: string; row: AgentScore }
interface AIRow { name: string; id: string; row: AIAgentScore }

const pctOf = (n: number, of: number) => (of > 0 ? Math.round((n * 1000) / of) / 10 : null);

const scoreCls = { success: "dark:text-emerald-300", warning: "dark:text-amber-300", danger: "dark:text-red-300", neutral: "" } as const;
function Score({ v }: { v: number | null }) {
  const tone = scoreTone(v);
  return v === null ? <span className="text-muted-fg">–</span>
    : <StatusPill tone={tone} className={cn("min-w-[42px] justify-center tabular", scoreCls[tone])}>{Math.round(v)}</StatusPill>;
}

type View = "calls" | "trends";

/**
 * Call intelligence has two views of the same conversations. Calls: every call with its reason, summary,
 * mood and score, opening into the call's record (transcript, AI summary, quality answers, the customer).
 * Trends: the period as a whole (why customers call, mood over time, scores per agent). The view is kept in
 * the page address (?view=trends), so links and the Back button keep it.
 */
export function CallIntelligence() {
  const [sp, setSp] = useSearchParams();
  const view: View = sp.get("view") === "trends" ? "trends" : "calls";
  const viewSwitch = (
    <SegmentedControl<View> label="View" value={view}
      onChange={(v) => setSp(v === "trends" ? { view: "trends" } : {}, { replace: true })}
      options={[{ value: "calls", label: "Calls", title: "Every call with its transcript and AI summary" },
        { value: "trends", label: "Trends", title: "Topics, mood and scores for the period" }]} />
  );
  return view === "trends" ? <Trends viewSwitch={viewSwitch} /> : <CallsView viewSwitch={viewSwitch} />;
}

/**
 * Trends (build plan P2-15): why customers call, how their mood moves and how every agent
 * scores, for a period and a language. Topics and mood come from conv-intel's insights; the scorecard
 * per agent is the Quality page's own endpoint, so the figures match it.
 */
function Trends({ viewSwitch }: { viewSwitch: ReactNode }) {
  const tid = useTenantId();
  const [days, setDays] = useState<Period>("30");
  const [lang, setLang] = useState("all");
  const p = useMemo(() => periods(Number(days)), [days]);
  const zone = displayZone();
  const lq = lang === "all" ? "" : `&language=${lang}`;
  const range = (from: string, to: string) => `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${lq}`;

  const topics = useQuery({ queryKey: ["ci-topics", tid, days, lang], queryFn: () => svc<TopicsResponse>("conv-intel", ci(tid, `insights/topics?${range(p.from, p.to)}`)) });
  const mood = useQuery({
    queryKey: ["ci-mood", tid, days, lang, zone],
    queryFn: () => svc<{ days: MoodDay[] }>("conv-intel", ci(tid, `insights/mood?${range(p.prevFrom, p.to)}&time_zone=${encodeURIComponent(zone)}`)),
  });
  const agents = useQuery({ queryKey: ["ci-agents", tid, days, lang], queryFn: () => svc<{ items: AgentScore[] | null }>("conv-intel", ci(tid, `quality/agents?${range(p.from, p.to)}`)) });
  const prevAgents = useQuery({ queryKey: ["ci-agents-prev", tid, days, lang], queryFn: () => svc<{ items: AgentScore[] | null }>("conv-intel", ci(tid, `quality/agents?${range(p.prevFrom, p.from)}`)) });
  const coverage = useQuery({ queryKey: ["ci-coverage", tid, days], queryFn: () => svc<CoverageResponse>("conv-intel", ci(tid, `quality/coverage?from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`)) });
  const aiAgents = useQuery({ queryKey: ["ci-ai-agents", tid, days, lang], queryFn: () => svc<{ items: AIAgentScore[] | null }>("conv-intel", ci(tid, `quality/ai-agents?${range(p.from, p.to)}`)) });
  const registry = useRegistryAgents(tid);
  const people = useQuery({ queryKey: ["directory", tid], queryFn: () => api<{ items: Person[] }>(`/tenants/${tid}/directory?limit=500`), staleTime: 300_000 });

  const names = useMemo(() => new Map((people.data?.items ?? []).map((x) => [x.extension, x.name])), [people.data]);
  const rows = list(agents.data?.items);
  const prevRows = list(prevAgents.data?.items);
  const agentRows: AgentRow[] = rows.map((r) => ({ row: r, extension: r.agent_extension, name: names.get(r.agent_extension) ?? `Extension ${r.agent_extension}` }));
  const aiNames = useMemo(() => new Map((registry.data?.items ?? []).map((a) => [a.agent_id, a.name])), [registry.data]);
  const aiRows: AIRow[] = list(aiAgents.data?.items).map((r) => ({ row: r, id: r.ai_agent_id,
    name: aiNames.get(r.ai_agent_id) ?? (r.ai_agent_id === "chat_bot" ? "Chat bot" : r.ai_agent_id) }));

  const firstDay = dayIn(p.from, zone);
  const moodDays = (mood.data?.days ?? []);
  const cur = moodShare(moodDays.filter((d) => d.day >= firstDay));
  const prev = moodShare(moodDays.filter((d) => d.day < firstDay));
  const avg = weighted(rows, (r) => r.avg_score_pct);
  const prevAvg = weighted(prevRows, (r) => r.avg_score_pct);
  const compliance = weighted(rows, (r) => section(r, "compliance"));
  const flagged = rows.reduce((n, r) => n + r.needs_review, 0);
  const moments = rows.reduce((n, r) => n + belowPass(r), 0);
  const coached = rows.filter((r) => belowPass(r) > 0).length;
  const cov = lang === "all" ? coverage.data?.overall : coverage.data?.languages.find((l) => l.language === lang);
  const t = topics.data;
  const langLabel = LANGUAGES.find((l) => l.value === lang)!.label;

  const tiles: Array<[string, string]> = [
    ["Conversations analysed", formatValue(t?.conversations ?? null)],
    ["Average quality score", avg === null ? "–" : avg.toFixed(1)],
    ["Positive mood", cur.positive === null ? "–" : `${cur.positive.toFixed(1)}%`],
    ["Compliance followed", compliance === null ? "–" : `${compliance.toFixed(1)}%`],
    ["Coaching moments", String(moments)],
    ["Conversations scored by AI", cov?.scored_pct == null ? "–" : `${cov.scored_pct}%`],
  ];
  function download() {
    const csv = exportCsv({ period: `Last ${days} days to ${p.to.slice(0, 10)}`, language: langLabel, tiles, topics: t?.items ?? [], agents: agentRows });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `call-intelligence-${days}d${lang === "all" ? "" : `-${lang}`}-${p.to.slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const topicCols: Array<Column<TopicsResponse["items"][number]>> = [
    { key: "label", header: "Topic", sort: (r) => r.label, cell: (r) => (
      <span className="font-medium" title={r.merged_from.length ? `Includes ${r.merged_from.join(", ")}` : undefined}>{r.label}</span>) },
    { key: "count", header: "Conversations", align: "right", sort: (r) => r.count, cell: (r) => <span className="tabular">{r.count.toLocaleString()}</span> },
    { key: "share", header: "Share", priority: 2, sort: (r) => r.share_pct, cell: (r) => (
      <span className="flex items-center gap-2">
        <span className="h-2 w-12 shrink-0 rounded-full bg-muted sm:w-14" aria-hidden>
          <span className="block h-2 rounded-full bg-primary" style={{ width: `${Math.min(100, (r.count / Math.max(1, t!.items[0]?.count ?? 1)) * 100)}%` }} />
        </span>
        <span className="w-11 text-right text-[12px] tabular text-muted-fg">{r.share_pct.toFixed(1)}%</span>
      </span>) },
    { key: "change", header: "vs previous", align: "right", sort: (r) => r.change_pct, cell: (r) => {
      if (r.change_pct === null) return <span className="text-muted-fg">–</span>;
      const c = Math.round(r.change_pct);
      return <span className="tabular">{c > 0 ? "+" : c < 0 ? "−" : ""}{Math.abs(c)}%</span>;
    } },
    { key: "signal", header: "Signal", sort: (r) => r.signal, cell: (r) => (
      <StatusPill tone={SIGNAL[r.signal].tone} title={r.surge_at ? `Surge flagged ${new Date(r.surge_at).toLocaleString(undefined, { timeZone: displayZone() })}` : undefined}>{SIGNAL[r.signal].label}</StatusPill>) },
  ];
  const agentCols: Array<Column<AgentRow>> = [
    { key: "agent", header: "Agent", sort: (a) => a.name, cell: (a) => <span title={`Extension ${a.extension}`}><AvatarChip name={a.name} size={26} /></span> },
    { key: "n", header: "Scored", align: "right", sort: (a) => a.row.evaluations, cell: (a) => <span className="tabular">{a.row.evaluations.toLocaleString()}</span> },
    { key: "overall", header: "Overall", align: "right", sort: (a) => a.row.avg_score_pct, cell: (a) => <Score v={a.row.avg_score_pct} /> },
    { key: "compliance", header: "Compliance", align: "right", priority: 2, sort: (a) => section(a.row, "compliance"), cell: (a) => <Score v={section(a.row, "compliance")} /> },
    { key: "empathy", header: "Empathy", align: "right", priority: 2, sort: (a) => section(a.row, "empathy"), cell: (a) => <Score v={section(a.row, "empathy")} /> },
    { key: "coaching", header: "Coaching", sort: (a) => belowPass(a.row), cell: (a) => {
      const c = coaching(a.row);
      return <span className={cn("block min-w-[96px] whitespace-normal text-[12.5px] leading-snug", c.tone === "neutral" ? "text-muted-fg" : c.tone === "danger" ? "font-medium text-danger dark:text-red-300" : "text-warning dark:text-amber-300")}>{c.text}</span>;
    } },
  ];
  const aiCols: Array<Column<AIRow>> = [
    { key: "agent", header: "AI agent", sort: (a) => a.name, cell: (a) => (
      <span className="inline-flex items-center gap-2 font-medium" title={a.id}><Bot className="h-4 w-4 text-muted-fg" aria-hidden />{a.name}</span>) },
    { key: "n", header: "Scored", align: "right", sort: (a) => a.row.conversations, cell: (a) => <span className="tabular">{a.row.conversations.toLocaleString()}</span> },
    { key: "overall", header: "Overall", align: "right", sort: (a) => a.row.avg_score_pct, cell: (a) => <Score v={a.row.avg_score_pct} /> },
    { key: "safety", header: "Safe actions", align: "right", priority: 2, sort: (a) => a.row.sections?.["Safe actions"] ?? null, cell: (a) => <Score v={a.row.sections?.["Safe actions"] ?? null} /> },
    { key: "contained", header: "Resolved alone", align: "right", sort: (a) => pctOf(a.row.contained, a.row.conversations), cell: (a) => {
      const v = pctOf(a.row.contained, a.row.conversations);
      return <span className="tabular" title={`${a.row.contained} resolved, ${a.row.handed_over} handed to a person, ${a.row.abandoned} abandoned or failed`}>{v === null ? "–" : `${v}%`}</span>;
    } },
    { key: "issues", header: "Needs attention", sort: (a) => a.row.auto_fails + a.row.needs_review, cell: (a) => (
      <span className={cn("block min-w-[96px] whitespace-normal text-[12.5px] leading-snug", a.row.auto_fails ? "font-medium text-danger dark:text-red-300" : "text-muted-fg")}>
        {a.row.auto_fails ? `${a.row.auto_fails} auto-fail${a.row.auto_fails === 1 ? "" : "s"}` : "No auto-fails"}
        {a.row.needs_review ? ` · ${a.row.needs_review} to review` : ""}
      </span>) },
  ];
  const aiCov = coverage.data?.ai_handled;
  const labels = (mood.data?.days ?? []).filter((d) => d.day >= firstDay);

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-2">Call intelligence
          {cov && cov.scorable > 0 && <StatusPill tone="ai" icon={<Sparkles />} className="tracking-normal" title={`${cov.scored} of ${cov.scorable} conversations with a transcript were scored`}>{cov.scored_pct}% of conversations scored by AI</StatusPill>}
        </span>}
        description="Why customers call, how their mood moves and how every agent scores."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {viewSwitch}
            <SegmentedControl label="Period" value={days} onChange={setDays} options={PERIOD_DAYS.map((d) => ({ value: String(d) as Period, label: `${d}D`, title: `Last ${d} days` }))} />
            <label htmlFor="ci-language" className="sr-only">Language</label>
            <Select id="ci-language" value={lang} onValueChange={setLang} options={LANGUAGES.map((l) => ({ value: l.value, label: <span className="inline-flex items-center gap-1.5"><Languages className="h-3.5 w-3.5" aria-hidden />{l.label}</span> }))} className="w-44" />
            <Button variant="secondary" onClick={download} disabled={!t || !agents.data}><Download className="h-4 w-4" />Export</Button>
          </div>
        }
      />
      <ServiceGate service="conv-intel">
        <AskContactCenter className="mb-4" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <KpiTile label="Conversations analysed" value={t?.conversations ?? null} icon={<MessagesSquare />} loading={topics.isLoading}
            hint={`${langLabel === "All languages" ? "all languages" : langLabel} · last ${days} days`} />
          <KpiTile label="Average quality score" value={avg === null ? null : Math.round(avg * 10) / 10} unit="score" icon={<Gauge />} loading={agents.isLoading}
            hint={<Points change={avg === null || prevAvg === null ? null : avg - prevAvg} suffix="out of 100" />} />
          <KpiTile label="Positive mood" value={cur.positive} unit="percent" icon={<Smile />} loading={mood.isLoading}
            hint={<Points change={cur.positive === null || prev.positive === null ? null : cur.positive - prev.positive} suffix="from the customer's words" />} />
          <KpiTile label="Compliance followed" value={compliance} unit="percent" icon={<ShieldCheck />} loading={agents.isLoading}
            hint={compliance === null && rows.length ? "No compliance section on the scorecard" : `${flagged.toLocaleString()} flagged for review`} />
          <KpiTile label="Coaching moments" value={moments} icon={<ClipboardCheck />} loading={agents.isLoading}
            hint={`below the pass mark · ${coached} ${coached === 1 ? "agent" : "agents"}`} />
        </div>

        <div className="mt-4 grid gap-4 2xl:grid-cols-2">
          <Card className="min-w-0">
            <CardHeader title={<span className="inline-flex items-center gap-2"><MessagesSquare className="h-4 w-4" aria-hidden />Why customers call</span>}
              description={t && !t.previous_complete ? "There is no full previous period to compare with yet." : "Topics found by AI in each conversation, no tagging by agents."} />
            <div className="px-4 pb-4">
              {topics.isLoading ? <Skeleton className="h-60" /> : topics.error ? <Problem error={topics.error} /> : (
                <DataTable caption="Why customers call" columns={topicCols} rows={(t?.items ?? []).slice(0, 10)} rowKey={(r) => r.key} dense
                  empty={<EmptyState icon={<MessagesSquare />} title="No topics in this period" description="Topics appear once conversations have been analysed." />} />
              )}
            </div>
          </Card>
          <Card className="min-w-0">
            <CardHeader title={<span className="inline-flex items-center gap-2"><Smile className="h-4 w-4" aria-hidden />Customer mood over {days} days</span>}
              description="Share of customers positive and negative by day, from what the customer said." />
            <div className="px-4 pb-4">
              {mood.isLoading ? <Skeleton className="h-48" /> : mood.error ? <Problem error={mood.error} /> : labels.length === 0
                ? <EmptyState icon={<Smile />} title="No mood in this period" />
                : <LineArea height={180} unit="percent" max={100}
                  labels={labels.map((d) => new Date(d.day + "T12:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" }))}
                  series={[
                    { key: "pos", label: "Positive %", values: labels.map((d) => d.positive_pct), color: "var(--series-1)", area: true },
                    { key: "neg", label: "Negative %", values: labels.map((d) => d.negative_pct), color: "var(--series-4)", area: false },
                  ]} />}
            </div>
          </Card>
        </div>
        <div className="mt-4">
          <Card className="min-w-0">
            <CardHeader title={<span className="inline-flex items-center gap-2"><Users className="h-4 w-4" aria-hidden />AI quality scorecard</span>}
              description={cov && cov.scorable > 0 ? `Every conversation scored, not a sample: ${cov.scored.toLocaleString()} of ${cov.scorable.toLocaleString()} in this period.` : "Scores per agent for the period, as on the Quality page."} />
            <div className="px-4 pb-4">
              {agents.isLoading ? <Skeleton className="h-72" /> : agents.error ? <Problem error={agents.error} /> : (
                <DataTable caption="AI quality scorecard per agent" columns={agentCols} rows={agentRows} rowKey={(a) => a.extension} dense
                  initialSort={{ key: "overall", dir: "desc" }}
                  empty={<EmptyState icon={<Users />} title="No scores in this period" description="Agents appear once their conversations are scored." />} />
              )}
            </div>
          </Card>
        </div>
        <div className="mt-4">
          <Card className="min-w-0">
            <CardHeader title={<span className="inline-flex items-center gap-2"><Bot className="h-4 w-4" aria-hidden />AI agents</span>}
              description={aiCov && aiCov.ended > 0
                ? `Conversations the AI agents handled alone, scored with the AI agent scorecard: ${aiCov.scored.toLocaleString()} of ${aiCov.ended.toLocaleString()} in this period.`
                : "Conversations the AI agents handled alone, scored with the AI agent scorecard."} />
            <div className="px-4 pb-4">
              {aiAgents.isLoading ? <Skeleton className="h-40" /> : aiAgents.error ? <Problem error={aiAgents.error} /> : (
                <DataTable caption="AI quality scorecard per AI agent" columns={aiCols} rows={aiRows} rowKey={(a) => a.id} dense
                  initialSort={{ key: "overall", dir: "desc" }}
                  empty={<EmptyState icon={<Bot />} title="No AI agent conversations scored in this period" description="AI agents appear once their calls and chats are scored." />} />
              )}
            </div>
          </Card>
        </div>
      </ServiceGate>
    </div>
  );
}

/** A change in points against the previous period ("▲ 2.1 pts vs previous"), green when up. */
function Points({ change, suffix }: { change: number | null; suffix: string }) {
  if (change === null) return <>{suffix}</>;
  const r = Math.round(change * 10) / 10;
  return (
    <>
      <span className={cn("font-medium", r > 0 ? "text-success dark:text-emerald-300" : r < 0 ? "text-danger dark:text-red-300" : "")}>
        {r > 0 ? "▲ " : r < 0 ? "▼ " : ""}{Math.abs(r).toFixed(1)} pts
      </span>{" "}vs previous · {suffix}
    </>
  );
}

function Problem({ error }: { error: unknown }) {
  return <EmptyState icon={<AlertTriangle />} title="This could not be loaded" description={errorText(error)} />;
}
