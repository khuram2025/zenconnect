import { DsLab } from "./DsLab";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, ClipboardCheck, Gauge, GraduationCap, ListChecks, MessageSquareWarning, Search, Sparkles, TrendingDown, TrendingUp, Users } from "lucide-react";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { dateTime, duration } from "@/lib/format";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { svc, ServiceGate } from "@/lib/svc";
import {
  list, marks, ratioPct, scorePct, scoreTone, SPEAKER_LABEL,
  type AgentScore, type Answer, type Count, type Evaluation, type Overview, type Scorecard, type TranscriptHit,
} from "@/lib/quality";
import { Tabs } from "@/components/admin";
import { CallDetail } from "@/components/CallDetail";
import { Coaching } from "@/components/Coaching";
import { RecordingPlayer, type PlayerHandle } from "@/components/RecordingPlayer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, PageHeader, Skeleton, Stat, Table, Td, Th } from "@/components/ui/misc";

type Tab = "lab" | "scores" | "reviews" | "search" | "insights" | "coaching";
const PERIODS = [["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]] as const;
const ci = (tid: string, path: string) => `tenants/${tid}/${path}`;
const since = (days: string) => new Date(Date.now() - Number(days) * 86_400_000).toISOString();

/**
 * Quality: agent scorecards, the QA review queue, transcript search and call insights.
 * Agents see their own scores and evaluations (and can dispute them); supervisors see everyone.
 */
export function QualityPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor") || roles.has("quality");
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(params.get("evaluation") ? "reviews" : params.get("tab") === "coaching" ? "coaching" : privileged && params.get("lab")==="1" ? "lab" : "scores");
  const [days, setDays] = useState("30");
  const openEval = params.get("evaluation");

  const tabs: Array<{ id: Tab; label: ReactNode }> = [
    { id: "scores", label: <><Gauge className="h-3.5 w-3.5" />{privileged ? "Agent scorecards" : "My scores"}</> },
    { id: "reviews", label: <><ClipboardCheck className="h-3.5 w-3.5" />{privileged ? "Review queue" : "My evaluations"}</> },
    { id: "search", label: <><Search className="h-3.5 w-3.5" />Search calls</> },
    { id: "coaching", label: <><GraduationCap className="h-3.5 w-3.5" />{privileged ? "Coaching" : "My coaching"}</> },
  ];
  if (privileged) tabs.push({ id: "insights", label: <><Sparkles className="h-3.5 w-3.5" />Why customers call</> });
  if (privileged) tabs.push({id:"lab",label:"DS training"});

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Quality"
        description="DS test environment. Performance metrics include only cleared evaluations with verified speech and speaker roles. Review items are provisional. Agents can dispute their own evaluations."
      />
      <ServiceGate service="conv-intel">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 max-w-full [&_[role=tablist]]:max-w-full [&_[role=tablist]]:flex-wrap"><Tabs value={tab} onChange={setTab} tabs={tabs} /></div>
          {(tab === "scores" || tab === "insights") && (
            <Select value={days} onValueChange={setDays} options={PERIODS.map(([v, l]) => ({ value: v, label: l }))} className="w-44" />
          )}
        </div>
        {tab === "scores" && <Scores tid={tid} days={days} privileged={privileged} />}
        {tab === "reviews" && <Reviews tid={tid} privileged={privileged} onOpen={(id) => setParams({ evaluation: id })} />}
        {tab === "search" && <TranscriptSearch tid={tid} privileged={privileged} admin={admin} />}
        {tab === "insights" && privileged && <Insights tid={tid} days={days} />}
        {tab === "coaching" && <Coaching tid={tid} coach={privileged} />}
        {tab === "lab" && privileged && <DsLab tid={tid} />}
        {openEval && <EvaluationDialog tid={tid} id={openEval} privileged={privileged} onClose={() => setParams({})} />}
      </ServiceGate>
    </div>
  );
}

// ---------- agent scorecards ----------

function Scores({ tid, days, privileged }: { tid: string; days: string; privileged: boolean }) {
  const q = useQuery({
    queryKey: ["qa-agents", tid, days],
    queryFn: () => svc<{ items: AgentScore[] | null }>("conv-intel", ci(tid, `quality/agents?from=${encodeURIComponent(since(days))}`)),
  });
  const rows = list(q.data?.items);
  const sections = useMemo(() => [...new Set(rows.flatMap((r) => Object.keys(r.sections ?? {})))].slice(0, 5), [rows]);
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.error) return <Card><EmptyState icon={<AlertTriangle />} title="Scores could not be loaded" description={errorText(q.error)} /></Card>;
  if (rows.length === 0) {
    return <Card><EmptyState icon={<Users />} title="No approved scores · Pass rate N/A" description={privileged ? "Review pending items separately. Test calls, missing evidence and disputed scores are excluded from metrics." : "Only verified, approved evaluations appear here."} /></Card>;
  }
  return (
    <Card>
      <Table>
        <thead>
          <tr>
            <Th>Agent</Th><Th className="text-right">Approved evaluations</Th><Th className="text-right">Average</Th><Th className="text-right">Change</Th><Th className="text-right">Passed</Th>
            {sections.map((s) => <Th key={s} className="text-right">{s}</Th>)}
            <Th className="text-right">Auto-fails</Th><Th className="text-right">Talk share</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const change = r.prev_avg_score_pct === null ? null : r.avg_score_pct - r.prev_avg_score_pct;
            return (
              <tr key={r.agent_extension} className="hover:bg-subtle/60">
                <Td className="font-medium">Ext. {r.agent_extension}</Td>
                <Td className="text-right tabular">{r.evaluations}</Td>
                <Td className="text-right"><Badge tone={scoreTone(r.avg_score_pct)}>{scorePct(r.avg_score_pct)}</Badge></Td>
                <Td className="text-right tabular">
                  {change === null ? <span className="text-muted-fg">–</span> : (
                    <span className={cn("inline-flex items-center gap-1", change >= 0 ? "text-success" : "text-danger")}>
                      {change >= 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                      {change >= 0 ? "+" : "−"}{Math.abs(change).toFixed(1)} pts
                    </span>
                  )}
                </Td>
                <Td className="text-right tabular">{ratioPct(r.pass_rate)}</Td>
                {sections.map((s) => <Td key={s} className="text-right tabular">{scorePct(r.sections?.[s])}</Td>)}
                <Td className={cn("text-right tabular", r.auto_fails > 0 && "font-semibold text-danger")}>{r.auto_fails}</Td>

                <Td className="text-right tabular text-muted-fg">{ratioPct(r.avg_agent_talk_ratio)}</Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}

// ---------- review queue ----------

function Reviews({ tid, privileged, onOpen }: { tid: string; privileged: boolean; onOpen: (id: string) => void }) {
  const q = useQuery({
    queryKey: ["qa-reviews", tid, privileged],
    queryFn: async () => {
      if (!privileged) return list((await svc<{ items: Evaluation[] | null }>("conv-intel", ci(tid, "evaluations?limit=100"))).items);
      const [open, disputed] = await Promise.all([
        svc<{ items: Evaluation[] | null }>("conv-intel", ci(tid, "evaluations?needs_review=true&limit=100")),
        svc<{ items: Evaluation[] | null }>("conv-intel", ci(tid, "evaluations?status=disputed&limit=100")),
      ]);
      const seen = new Set<string>();
      return [...list(disputed.items), ...list(open.items)].filter((e) => !seen.has(e.id) && seen.add(e.id) && e.status !== "resolved");
    },
  });
  const rows = q.data ?? [];
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.error) return <Card><EmptyState icon={<AlertTriangle />} title="Evaluations could not be loaded" description={errorText(q.error)} /></Card>;
  if (rows.length === 0) {
    return <Card><EmptyState icon={<ListChecks />} title={privileged ? "Nothing waiting for review" : "No evaluations yet"} description={privileged ? "Evaluations with AI answers to check, and disputes from agents, show up here." : "Your scored calls show up here. You can dispute a score you disagree with."} /></Card>;
  }
  return (
    <Card>
      <Table>
        <thead><tr><Th>Scored</Th><Th>Agent</Th><Th>Scorecard</Th><Th className="text-right">Score</Th><Th>Status</Th><Th className="w-px" /></tr></thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id} className="cursor-pointer hover:bg-subtle/60" onClick={() => onOpen(e.id)}>
              <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(e.evaluated_at)}</Td>
              <Td>{e.agent_extension ? `Ext. ${e.agent_extension}` : "–"}</Td>
              <Td>{e.scorecard_name}</Td>
              <Td className="text-right"><Badge tone={scoreTone(e.score_pct)}>{e.needs_review || e.status === "disputed" ? "Pending review" : scorePct(e.score_pct)}</Badge>{e.auto_fail && <Badge tone="danger" className="ml-1">Auto-fail</Badge>}</Td>
              <Td><StatusBadge e={e} /></Td>
              <Td><Button size="sm" variant="ghost">Open</Button></Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

function StatusBadge({ e }: { e: Evaluation }) {
  if (e.status === "disputed") return <Badge tone="danger"><MessageSquareWarning className="h-3 w-3" />Disputed</Badge>;
  if (e.status === "resolved") return <Badge tone="success">Resolved</Badge>;
  if (e.status === "reviewed") return <Badge tone="success">Reviewed</Badge>;
  return e.needs_review ? <Badge tone="warning">AI draft, needs review</Badge> : <Badge>Automatic</Badge>;
}

const VALUE_LABEL: Record<string, string> = { yes: "Yes", no: "No", na: "N/A" };

function EvaluationDialog({ tid, id, privileged, onClose }: { tid: string; id: string; privileged: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const player = useRef<PlayerHandle | null>(null);
  const ev = useQuery({ queryKey: ["qa-eval", tid, id], queryFn: () => svc<Evaluation>("conv-intel", ci(tid, `evaluations/${id}`)) });
  const card = useQuery({
    queryKey: ["qa-card", tid, ev.data?.scorecard_id],
    enabled: !!ev.data?.scorecard_id,
    queryFn: () => svc<Scorecard>("conv-intel", ci(tid, `scorecards/${ev.data!.scorecard_id}`)),
  });
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [comment, setComment] = useState("");
  const criteria = useMemo(() => new Map(card.data?.definition.sections.flatMap((s) => s.criteria.map((c) => [c.id, { ...c, section: s.name }] as const)) ?? []), [card.data]);
  const e = ev.data;
  const answers = useMemo(() => {
    const byId = new Map<string, Answer>(list(e?.answers).map((a) => [a.criterion_id, a]));
    for (const o of list(e?.overrides)) byId.set(o.criterion_id, { ...byId.get(o.criterion_id), ...o, source: "human" } as Answer);
    return [...byId.values()];
  }, [e]);

  const action = e?.status === "disputed" && privileged ? "resolutions" : privileged ? "reviews" : "disputes";
  const act = useMutation({
    mutationFn: () => svc<Evaluation>("conv-intel", ci(tid, `evaluations/${id}/${action}`), {
      method: "POST",
      body: { comment: comment.trim() || undefined, overrides: privileged ? Object.entries(overrides).map(([criterion_id, value]) => ({ criterion_id, value })) : undefined },
    }),
    onSuccess: () => {
      toast.success(action === "disputes" ? "Dispute sent to your supervisor." : action === "resolutions" ? "Dispute resolved." : "Review saved.");
      qc.invalidateQueries({ queryKey: ["qa-reviews", tid] });
      qc.invalidateQueries({ queryKey: ["qa-eval", tid, id] });
      qc.invalidateQueries({ queryKey: ["qa-agents", tid] });
      setOverrides({});
      setComment("");
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const closed = e?.status === "resolved" || (!privileged && e?.status === "disputed");
  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={e ? `${e.scorecard_name}${e.agent_extension ? ` · Ext. ${e.agent_extension}` : ""}` : "Evaluation"}
      description={e ? `Scored ${dateTime(e.evaluated_at)} by ${e.evaluator === "ai" ? "AI and rules" : "a person"}. Click a quote to hear that moment.` : undefined}
      footer={
        e && !closed ? (
          <>
            <Button variant="secondary" onClick={onClose}>Close</Button>
            <Button loading={act.isPending} disabled={action === "disputes" && !comment.trim()} onClick={() => act.mutate()}>
              {action === "disputes" ? "Dispute this score" : action === "resolutions" ? "Resolve dispute" : Object.keys(overrides).length ? "Save changes" : "Mark reviewed"}
            </Button>
          </>
        ) : <Button variant="secondary" onClick={onClose}>Close</Button>
      }
    >
      {ev.isLoading || !e ? <Skeleton className="h-64" /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={scoreTone(e.score_pct)} className="text-[13px]">{e.needs_review || e.status === "disputed" ? "Pending review" : scorePct(e.score_pct)}</Badge>
            {e.passed ? <Badge tone="success">Passed</Badge> : <Badge tone="danger">Not passed</Badge>}
            {e.auto_fail && <Badge tone="danger">Auto-fail</Badge>}
            <StatusBadge e={e} />
            {list(e.sections).map((s) => <span key={s.id} className="text-[12px] text-muted-fg">{s.name} <b className="font-medium text-fg">{scorePct(s.score_pct)}</b></span>)}
          </div>
          <RecordingPlayer src={`/api/v1/tenants/${tid}/calls/${e.call_id}/recording`} handle={player} />
          <ul className="max-h-[42vh] divide-y divide-border overflow-y-auto rounded-lg border border-border scroll-thin">
            {answers.map((a) => {
              const c = criteria.get(a.criterion_id);
              const choices = c?.type === "scale" ? Array.from({ length: (c.scale_max ?? 5) + 1 }, (_, i) => String(i)) : ["yes", "no", ...(c?.na_allowed ? ["na"] : [])];
              const value = overrides[a.criterion_id] ?? a.value;
              return (
                <li key={a.criterion_id} className="p-3">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium">{c?.label ?? a.criterion_id}{c?.auto_fail && <Badge tone="danger" className="ml-2">Auto-fail</Badge>}</div>
                      <div className="text-[11.5px] text-muted-fg">{c?.section ? `${c.section} · ` : ""}{a.source === "ai" ? "AI" : a.source === "rule" ? "Rule" : a.source === "human" ? "Person" : "Not answered"}{a.needs_review ? " · needs review" : ""}</div>
                    </div>
                    {privileged && !closed ? (
                      <Select value={value} onValueChange={(v) => setOverrides((o) => ({ ...o, [a.criterion_id]: v }))} options={choices.map((v) => ({ value: v, label: VALUE_LABEL[v] ?? v }))} className="w-24" />
                    ) : (
                      <Badge tone={a.value === "yes" ? "success" : a.value === "no" ? "danger" : "neutral"}>{VALUE_LABEL[a.value] ?? a.value}</Badge>
                    )}
                  </div>
                  {a.reason && <p className="mt-1.5 text-[12.5px] text-muted-fg">{a.reason}</p>}
                  {list(a.evidence).map((q, i) => (
                    <button key={i} type="button" onClick={() => q.at_ms !== undefined && player.current?.seek(q.at_ms / 1000)} className="mt-1.5 block w-full rounded-md border-l-2 border-primary/50 bg-subtle px-2 py-1 text-left text-[12.5px] italic hover:bg-muted" dir="auto">
                      {q.at_ms !== undefined && <span className="mr-2 font-mono not-italic text-muted-fg">{duration(q.at_ms / 1000)}</span>}“{q.quote}”
                    </button>
                  ))}
                </li>
              );
            })}
          </ul>
          {list(e.history).length > 0 && (
            <div className="space-y-1 text-[12px] text-muted-fg">
              {list(e.history).map((h, i) => (
                <div key={i}>{dateTime(h.created_at)} · <span className="font-medium text-fg">{h.kind}</span>{h.by_role ? ` by ${h.by_role.replace("_", " ")}` : ""}{h.comment ? `: “${h.comment}”` : ""}</div>
              ))}
            </div>
          )}
          {!closed && (
            <Field label={action === "disputes" ? "Why do you disagree?" : "Comment"} hint={action === "disputes" ? "Your supervisor sees this with the call." : "Saved with the review in the evaluation's history."}>
              <Textarea value={comment} onChange={(ev2) => setComment(ev2.target.value)} rows={2} maxLength={4000} />
            </Field>
          )}
        </div>
      )}
    </Dialog>
  );
}

// ---------- transcript search ----------

function TranscriptSearch({ tid, privileged, admin }: { tid: string; privileged: boolean; admin: boolean }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [speaker, setSpeaker] = useState("any");
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["ts", tid, query, speaker],
    enabled: !!query,
    queryFn: () => svc<{ items: TranscriptHit[] | null }>("conv-intel", ci(tid, `transcripts/search?q=${encodeURIComponent(query)}&limit=50${speaker !== "any" ? `&speaker=${speaker}` : ""}`)),
  });
  const rows = list(q.data?.items);
  return (
    <Card>
      <form className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3" onSubmit={(e) => { e.preventDefault(); setQuery(text.trim()); setOpen(null); }}>
        <div className="relative w-full max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Words said on the call, in English or Arabic" className="pl-9" aria-label="Search transcripts" maxLength={200} />
        </div>
        <Select value={speaker} onValueChange={setSpeaker} className="w-40" options={[{ value: "any", label: "Anyone said it" }, { value: "customer", label: "Customer said it" }, { value: "agent", label: "Agent said it" }]} />
        <Button type="submit" variant="secondary">Search</Button>
        {!privileged && <span className="text-[12px] text-muted-fg">Searches your own calls.</span>}
      </form>
      {!query ? (
        <EmptyState icon={<Search />} title="Find calls by what was said" description="All words must appear in the same call. Try a product name, a competitor, or a phrase like “cancel my contract”." />
      ) : q.isLoading ? (
        <div className="space-y-2 p-5">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-14" />)}</div>
      ) : q.error ? (
        <EmptyState icon={<AlertTriangle />} title="Search failed" description={errorText(q.error)} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<Search />} title="No calls found" description="Nothing in the transcripts matches all of these words." />
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((h) => (
            <li key={h.conversation_id} className="px-5 py-3">
              <button type="button" className="w-full text-left" onClick={() => setOpen((o) => (o === h.call_id ? null : h.call_id))}>
                <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted-fg">
                  <span className="tabular">{dateTime(h.started_at)}</span>
                  {h.agent_extension && <span>· Ext. {h.agent_extension}</span>}
                  {h.direction && <Badge>{h.direction}</Badge>}
                  {h.channel !== "voice" && <Badge tone="info">{h.channel}</Badge>}
                  <span className="ml-auto">{h.matches} matching {h.matches === 1 ? "line" : "lines"}</span>
                </div>
                {h.snippets.map((s) => (
                  <p key={s.seq} className="mt-1 text-[13px]" dir="auto">
                    <span className="mr-2 text-[12px] font-semibold text-muted-fg">{SPEAKER_LABEL[s.speaker]}</span>
                    {marks(s.text).map((m, i) => (m.hit ? <mark key={i} className="rounded bg-warning/25 px-0.5 text-fg">{m.t}</mark> : <span key={i}>{m.t}</span>))}
                  </p>
                ))}
              </button>
              {open === h.call_id && (
                <div className="mt-3">
                  <CallDetail tid={tid} callId={h.call_id} audioSrc={h.channel === "voice" ? `/api/v1/tenants/${tid}/calls/${h.call_id}/recording` : undefined} privileged={privileged} admin={admin} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------- insights overview ----------

function Insights({ tid, days }: { tid: string; days: string }) {
  const q = useQuery({
    queryKey: ["insights", tid, days],
    queryFn: () => svc<{ overview: Overview }>("conv-intel", ci(tid, `insights/overview?from=${encodeURIComponent(since(days))}`)),
  });
  const o = q.data?.overview;
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.error || !o) return <Card><EmptyState icon={<AlertTriangle />} title="Insights could not be loaded" description={errorText(q.error)} /></Card>;
  if (o.calls === 0) return <Card><EmptyState icon={<Sparkles />} title="No analysed calls in this period" description="Calls show up here once they have ended and been transcribed." /></Card>;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Conversation records" value={o.calls} sub={`${o.with_transcript} with approved insights`} icon={<Sparkles />} />
        <Stat label="Average quality score" value={o.avg_score_pct == null ? "N/A" : scorePct(o.avg_score_pct)} sub={`${o.evaluations} approved · ${o.needs_review} to review`} icon={<Gauge />} tone="success" />
        <Stat label="Negative sentiment" value={o.with_transcript ? o.negative_calls : "N/A"} sub="Approved calls only" icon={<MessageSquareWarning />} tone="danger" />
        <Stat label="Agent talk share" value={ratioPct(o.avg_agent_talk_ratio)} sub={`Silence ${ratioPct(o.avg_silence_pct)} of the call`} icon={<Users />} tone="info" />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <CountsCard title="Top topics" description="From the AI's topics and your trackers." items={list(o.topics)} />
        <CountsCard title="Trackers heard" description="Phrases you track, such as cancellation or competitor names." items={list(o.trackers)} />
        <CountsCard title="Call outcomes" description="Dispositions from summaries and wrap-up." items={list(o.dispositions)} />
        <CountsCard title="Reasons for calling" description="As stated in each call's insights." items={list(o.reasons)} wrap />
      </div>
    </div>
  );
}

function CountsCard({ title, description, items, wrap }: { title: string; description: string; items: Count[]; wrap?: boolean }) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return (
    <Card>
      <CardHeader title={title} description={description} />
      <div className="space-y-2 px-5 pb-5">
        {items.length === 0 ? <p className="text-[13px] text-muted-fg">Nothing yet.</p> : items.slice(0, 10).map((i) => (
          <div key={i.label}>
            <div className="flex justify-between gap-3 text-[12.5px]"><span className={cn(!wrap && "truncate")} dir="auto">{i.label.replace(/_/g, " ")}</span><span className="tabular text-muted-fg">{i.count}</span></div>
            <div className="mt-1 h-1.5 rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${(i.count / max) * 100}%` }} /></div>
          </div>
        ))}
      </div>
    </Card>
  );
}
