import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronRight, Database, FileText, Megaphone, MessagesSquare, Search, ShieldAlert, Sparkles } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { tenantPath, useTenantId } from "@/lib/session";
import { displayZone } from "@/lib/zone";
import { formatValue } from "@/components/charts/SeriesChart";
import { StatusPill } from "@/components/ds";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";
import { cn } from "@/lib/cn";

/**
 * "Ask your contact center" (build plan P2-16). One box for two kinds of question: "what" questions are
 * answered by the reporting service from the report catalog (its own rules first, the AI only for the
 * rest); "why" questions by conv-intel from the topics and transcripts. Every number shows where it comes
 * from, and every source can be opened: the report query and its rows, or the conversations themselves.
 */

export interface AskNumber { label: string; value: number | null; unit: string; source: string }
export interface AskSource { id: string; kind: string; label: string; detail?: string; query?: Record<string, unknown> }
interface Column { key: string; label: string; kind: string; unit?: string }
interface TopicRow { key: string; label: string; count: number; share_pct?: number | null; change_pct?: number | null }
export interface AskAnswer {
  kind: "what" | "why" | "refused";
  status: string;
  question: string;
  message?: string;
  narrative?: string;
  planner?: string;
  numbers: AskNumber[];
  sources: AskSource[];
  next_step: null | { kind: string; title: string; reason: string; audience?: { topic?: string; label?: string; from?: string; to?: string; customers?: number } };
  period?: { label?: string };
  topic?: TopicRow;
  top?: TopicRow[];
  rising?: TopicRow[];
  detail?: { conversations: number };
  what?: { explanation?: string; result?: { columns?: Column[]; rows?: Record<string, unknown>[]; period?: { label?: string }; truncated?: boolean } };
  latency_ms?: number;
}

const EXAMPLES = [
  "Why are customers calling about delivery delays?",
  "Service level by queue last week",
  "What are customers complaining about this month?",
  "How many calls did the AI agents resolve yesterday?",
];

export function AskContactCenter({ className, autoFocus, compact }: { className?: string; autoFocus?: boolean; compact?: boolean }) {
  const tid = useTenantId();
  const [q, setQ] = useState("");
  const ask = useMutation({
    mutationFn: (question: string) => api<AskAnswer>(`/tenants/${tid}/ask`, { method: "POST", body: { question, time_zone: displayZone() } }),
  });
  const submit = (e?: FormEvent, text?: string) => {
    e?.preventDefault();
    const question = (text ?? q).trim();
    if (!question) return;
    if (text) setQ(text);
    ask.mutate(question);
  };

  return (
    <section aria-label="Ask your contact center" data-testid="ask-contact-center" className={cn("rounded-xl border border-ai/30 bg-ai/[0.04] p-4", className)}>
      {!compact && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Sparkles className="h-4 w-4 text-ai" aria-hidden />
          <h2 className="text-[14px] font-semibold">Ask your contact center</h2>
          <span className="text-[12px] text-muted-fg">Numbers come from the reports, reasons from the conversations. Sources are shown with every answer.</span>
        </div>
      )}
      <form onSubmit={submit} className="flex gap-2" role="search">
        <label htmlFor="ask-cc" className="sr-only">Question</label>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
          <Input id="ask-cc" autoFocus={autoFocus} value={q} maxLength={500} onChange={(e) => setQ(e.target.value)} className="pl-8"
            placeholder="Why did repeat calls go up this week?" />
        </div>
        <Button type="submit" loading={ask.isPending} disabled={!q.trim()}>Ask</Button>
      </form>
      {!ask.data && !ask.isPending && (
        <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Example questions">
          {EXAMPLES.map((x) => (
            <button key={x} type="button" onClick={() => submit(undefined, x)}
              className="rounded-full border border-border bg-card px-2.5 py-1 text-[12px] text-muted-fg hover:border-ai/40 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {x}
            </button>
          ))}
        </div>
      )}
      <div aria-live="polite">
        {ask.isPending && <Skeleton className="mt-3 h-24" />}
        {ask.error && <p className="mt-3 text-[13px] text-muted-fg">This question could not be answered: {errorText(ask.error)}</p>}
        {ask.data && !ask.isPending && <AnswerCard tid={tid} a={ask.data} />}
      </div>
    </section>
  );
}

function AnswerCard({ tid, a }: { tid: string; a: AskAnswer }) {
  const navigate = useNavigate();
  if (a.kind === "refused" || a.status === "rejected") {
    return (
      <div className="mt-3 flex gap-2 rounded-lg border border-border bg-card p-3 text-[13px]" data-testid="ask-answer" data-status="refused">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        <p>{a.message || "This question is outside what you can see here."}</p>
      </div>
    );
  }
  if (a.status !== "answered") {
    return (
      <div className="mt-3 rounded-lg border border-border bg-card p-3 text-[13px]" data-testid="ask-answer" data-status={a.status}>
        <p>{a.message || "I could not answer that from the reports or the conversations. Try naming a measure, a queue or a period."}</p>
      </div>
    );
  }
  const based = a.kind === "why" ? a.detail?.conversations ?? a.topic?.count ?? null : null;
  const step = a.next_step;
  return (
    <div className="mt-3 rounded-lg border border-border bg-card p-4" data-testid="ask-answer" data-status="answered" data-kind={a.kind}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <StatusPill tone={a.kind === "why" ? "ai" : "neutral"} icon={a.kind === "why" ? <MessagesSquare /> : <Database />}>
          {a.kind === "why" ? "From the conversations" : "From the reports"}
        </StatusPill>
        {based !== null && <StatusPill tone="neutral">Based on {based.toLocaleString()} conversations</StatusPill>}
        {a.sources.length > 0 && <StatusPill tone="success">Sources shown</StatusPill>}
        {a.kind === "what" && a.planner && <span className="text-[11.5px] text-muted-fg">{a.planner === "rules" ? "Answered by the report rules, no AI used" : "Report chosen by AI, numbers from the report"}</span>}
      </div>
      {a.narrative && <p className="text-[14px] leading-relaxed">{a.narrative}</p>}
      {a.numbers.length > 0 && (
        <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {a.numbers.slice(0, 8).map((n, i) => (
            <div key={i} className="rounded-md border border-border px-3 py-2">
              <dt className="truncate text-[11.5px] text-muted-fg" title={n.label}>{n.label}</dt>
              <dd className="tabular text-[16px] font-semibold">{formatValue(n.value, n.unit)}</dd>
            </div>
          ))}
        </dl>
      )}
      {a.kind === "why" && !a.topic && (a.top?.length ?? 0) > 0 && (
        <ol className="mt-3 space-y-1 text-[13px]">
          {a.top!.slice(0, 5).map((t) => (
            <li key={t.key} className="flex gap-2"><span className="min-w-0 flex-1 truncate">{t.label}</span><span className="tabular text-muted-fg">{t.count.toLocaleString()}</span></li>
          ))}
        </ol>
      )}
      {a.sources.length > 0 && (
        <div className="mt-3 space-y-1.5" aria-label="Sources">
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Sources</h3>
          {a.sources.map((s) => <SourceRow key={s.id} tid={tid} a={a} s={s} />)}
        </div>
      )}
      {step && step.kind === "campaign" && (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-ai/30 bg-ai/[0.05] p-3">
          <Megaphone className="h-4 w-4 text-ai" aria-hidden />
          <div className="min-w-0 flex-1 text-[13px]">
            <div className="font-medium">{step.title}</div>
            <div className="text-muted-fg">{step.reason}</div>
          </div>
          <Button size="sm" onClick={() => navigate(tenantPath(tid, `campaigns?${new URLSearchParams({
            new: "1",
            name: (step.audience?.topic ?? "follow_up").replace(/[^a-z0-9]+/gi, "_").toLowerCase().slice(0, 40),
            source: `Call intelligence: ${step.audience?.label ?? "topic"}${a.period?.label ? `, ${a.period.label}` : ""}`,
            brief: step.reason,
            // The wizard loads this topic's customers for the same period, so its count matches this answer.
            ...(step.audience?.topic && step.audience.from && step.audience.to ? {
              topic: step.audience.topic, from: step.audience.from, to: step.audience.to, customers: String(step.audience.customers ?? ""),
            } : {}),
          }).toString()}`))}>
            {/^offer/i.test(step.title) ? "Start offer campaign" : "Start follow-up campaign"}
          </Button>
        </div>
      )}
    </div>
  );
}

function SourceRow({ tid, a, s }: { tid: string; a: AskAnswer; s: AskSource }) {
  const [open, setOpen] = useState(false);
  const Icon = s.kind === "report" ? Database : s.kind === "topic_conversations" ? MessagesSquare : FileText;
  return (
    <div className="rounded-md border border-border">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />}
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-fg" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{s.label}</span>
        <span className="text-[12px] text-muted-fg">{open ? "Hide" : "Open"}</span>
      </button>
      {open && (
        <div className="border-t border-border px-3 py-2 text-[12.5px]">
          {s.detail && <p className="mb-2 text-muted-fg">{s.detail}</p>}
          {s.kind === "report" && <ReportRows a={a} />}
          {s.kind === "topic_trend" && <TopicList rows={[...(a.top ?? []), ...(a.rising ?? []).filter((r) => !(a.top ?? []).some((t) => t.key === r.key))]} />}
          {s.kind === "topic_conversations" && <Conversations tid={tid} q={s.query ?? {}} />}
          {s.query && (
            <details className="mt-2">
              <summary className="cursor-pointer text-muted-fg">Query</summary>
              <pre className="mt-1 max-h-48 overflow-auto rounded bg-muted p-2 font-mono text-[11.5px]" tabIndex={0}>{JSON.stringify(s.query, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

function ReportRows({ a }: { a: AskAnswer }) {
  const cols = a.what?.result?.columns ?? [];
  const rows = a.what?.result?.rows ?? [];
  if (!cols.length) return null;
  const cell = (c: Column, v: unknown) => (typeof v === "number" ? formatValue(v, c.unit) : v == null ? "–" : String(v));
  return (
    <div className="max-h-64 overflow-auto" tabIndex={0} aria-label="Report rows">
      <table className="w-full text-[12.5px]">
        <thead><tr>{cols.map((c) => <th key={c.key} scope="col" className={cn("px-2 py-1 font-medium text-muted-fg", c.kind === "metric" ? "text-right" : "text-left")}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.slice(0, 50).map((r, i) => (
            <tr key={i} className="border-t border-border">
              {cols.map((c) => <td key={c.key} className={cn("px-2 py-1", c.kind === "metric" && "text-right tabular")}>{cell(c, r[c.key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 50 && <p className="mt-1 text-muted-fg">First 50 of {rows.length} rows.</p>}
    </div>
  );
}

function TopicList({ rows }: { rows: TopicRow[] }) {
  if (!rows.length) return null;
  return (
    <table className="w-full text-[12.5px]">
      <thead><tr><th scope="col" className="px-2 py-1 text-left font-medium text-muted-fg">Topic</th><th scope="col" className="px-2 py-1 text-right font-medium text-muted-fg">Conversations</th><th scope="col" className="px-2 py-1 text-right font-medium text-muted-fg">Change</th></tr></thead>
      <tbody>
        {rows.slice(0, 10).map((t) => (
          <tr key={t.key} className="border-t border-border">
            <td className="px-2 py-1">{t.label}</td>
            <td className="px-2 py-1 text-right tabular">{t.count.toLocaleString()}</td>
            <td className="px-2 py-1 text-right tabular">{t.change_pct == null ? "–" : `${t.change_pct > 0 ? "+" : ""}${Math.round(t.change_pct)}%`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface Example { call_id: string; started_at: string; channel: string; language: string | null; summary: string | null; quote: string | null; sentiment: number | null }
function Conversations({ tid, q }: { tid: string; q: Record<string, unknown> }) {
  const key = String(q.key ?? "");
  const from = String(q.from ?? ""), to = String(q.to ?? "");
  const r = useQuery({
    queryKey: ["ask-topic-convs", tid, key, from, to],
    enabled: !!key,
    queryFn: () => svc<{ detail: { conversations: number; examples: Example[] | null } }>("conv-intel",
      `tenants/${tid}/insights/topics/${encodeURIComponent(key)}/conversations?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
  });
  if (r.isLoading) return <Skeleton className="h-20" />;
  if (r.error) return <p className="text-muted-fg">The conversations could not be loaded: {errorText(r.error)}</p>;
  const ex = r.data?.detail.examples ?? [];
  return (
    <ul className="max-h-72 space-y-1.5 overflow-auto" tabIndex={0} aria-label="Conversations">
      {ex.map((c) => (
        <li key={c.call_id} className="rounded border border-border px-2 py-1.5">
          <div className="flex flex-wrap gap-x-2 text-[11.5px] text-muted-fg">
            <span>{new Date(c.started_at).toLocaleString([], { timeZone: displayZone(), day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
            <span>{c.channel}</span>{c.language && <span>{c.language.toUpperCase()}</span>}
            {c.sentiment != null && <span>{c.sentiment <= -0.25 ? "unhappy" : c.sentiment >= 0.25 ? "happy" : "neutral"}</span>}
            <span className="font-mono">{c.call_id.slice(0, 8)}</span>
          </div>
          {c.summary && <p className="mt-0.5">{c.summary}</p>}
          {c.quote && <p className="mt-0.5 italic text-muted-fg">"{c.quote}"</p>}
        </li>
      ))}
      {ex.length === 0 && <li className="text-muted-fg">No conversations in this period.</li>}
    </ul>
  );
}
