import { fromServer } from "@/i18n";
import { displayZone } from "@/lib/zone";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Bot, Building2, CalendarClock, Check, ChevronDown, CircleDot, ClipboardCheck, Flag, Hourglass, Mail, Minus, Phone, PhoneCall, PhoneIncoming,
  PhoneOff, PhoneOutgoing, Quote, Sparkles, Star, UserRound, Wrench, X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { dateTime, phone, shortDuration } from "@/lib/format";
import { tenantPath } from "@/lib/session";
import { useServiceAvailable } from "@/lib/svc";
import {
  asMood, TONE_EMOJI, clock, dispositionLabel, languageName, scoreTone, when,
  type Answer, type CallRecordData, type Evaluation, type Evidence, type Step,
} from "@/lib/callIntel";
import { AvatarChip, SegmentedControl, StatusPill } from "@/components/ds";
import { Avatar } from "@/components/ui/misc";
import { Customer360Card } from "@/components/Customer360Card";
import { MoodPill, ScorePill } from "./bits";

/** A card of the call record: an icon, a title, an optional note on the right, then the content. */
export function Panel({ icon, title, aside, children, tone, testId }: {
  icon: ReactNode; title: string; aside?: ReactNode; children: ReactNode; tone?: "ai"; testId?: string;
}) {
  return (
    <section data-testid={testId} className={cn("zc-card min-w-0 rounded-xl border bg-card shadow-card", tone === "ai" ? "border-ai/30" : "border-border")}>
      <header className="flex items-center gap-2 px-4 pt-3.5">
        <span className={cn("inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md [&>svg]:h-3.5 [&>svg]:w-3.5", tone === "ai" ? "bg-ai/10 text-ai" : "bg-muted text-muted-fg")} aria-hidden>{icon}</span>
        <h2 className="min-w-0 flex-1 truncate text-[13.5px] font-semibold tracking-tight">{title}</h2>
        {aside}
      </header>
      <div className="px-4 pb-4 pt-3">{children}</div>
    </section>
  );
}

// A div with a heading role: the shared card style sizes every h3 inside a card for card titles.
const Sub = ({ children }: { children: ReactNode }) => <div role="heading" aria-level={3} className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-fg">{children}</div>;
// One level of <div> only: a <dl> allows no deeper grouping around dt and dd.
const Fact = ({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) => (
  <div className={cn("min-w-0 rounded-lg bg-muted/60 px-2.5 py-2", wide && "col-span-2")}>
    <dt className="text-[11px] text-muted-fg">{label}</dt>
    <dd className="mt-0.5 min-w-0 break-words text-[12.5px] font-medium">{children}</dd>
  </div>
);

// --------------------------------------------------------------------------------------------- summary

import {SupervisorReview} from "./ReviewTools";
const OWNER: Record<string, string> = { agent: "Agent", customer: "Customer", company: "Company" };

/** What the call was about and what was agreed, written by the AI from the transcript. */
export function SummaryPanel({ d }: { d: CallRecordData }) {
  const { call, summary, insights, ai_session: ai } = d;
  const aiPart = d.parts.find((p) => p.kind === "ai");
  const person = d.parts.find((p) => p.kind === "person");
  const text = summary?.summary?.trim() || call.summary?.trim() || null;
  const field=(key:string)=>typeof summary?.fields?.[key]==="string"?String(summary.fields[key]):"";
  const startTone = asMood(field("tone_start"));
  const endTone = asMood(field("tone_end"));
  const bilingual=text?.match(/^English:\s*([\s\S]+?)\s*العربية\s*:\s*([\s\S]+)$/);
  const internal=call.direction==="internal";
  const facts=[["Decision","decision"],["Resolution","resolution"],["Commitments","commitment"],["Escalation","escalation"],["Next step","follow_up"],["Coaching","coaching"]] as const;
  const items = insights?.action_items ?? [];
  const local = summary?.method === "extractive" && summary.status === "draft";
  const status = summary?.status === "confirmed" ? "Confirmed by the agent" : !text ? null
    : local ? "From transcript" : summary?.method === "model" ? "AI draft" : "Draft";
  const languages = [...new Set(d.parts.flatMap(p => p.segments.map(s => s.lang?.split("-")[0])).filter(Boolean))];
  const speech = insights ? insights.agent_talk_ms + insights.customer_talk_ms : 0;
  const agentPct = speech > 0 ? Math.round((insights!.agent_talk_ms * 100) / speech) : null;

  return (
    <Panel testId="ci-summary" tone="ai" icon={<Sparkles />} title="Call summary"
      aside={status && <StatusPill tone={summary?.status === "confirmed" ? "success" : "ai"}>{status}</StatusPill>}>
      {bilingual ? <div className="space-y-3 break-words text-sm leading-relaxed" data-testid="ci-summary-text"><p lang="en">{bilingual[1]}</p><p lang="ar" dir="rtl" className="border-t border-border pt-3 text-right text-[15px] leading-7">{bilingual[2]}</p></div>:text ? <p dir="auto" className="whitespace-pre-line break-words text-sm leading-relaxed" data-testid="ci-summary-text">{text}</p>
        : <p className="text-[12.5px] text-muted-fg">{call.handled_by === "none" ? "Nobody spoke to the customer, so there is nothing to summarise." : call.processing==="failed"?"Summary processing failed.":call.processing==="pending"?"Preparing the summary…":call.placeholder?"There is no summary because this call has no real transcript.":"No summary is available."}</p>}

      <dl className="mt-4 grid grid-cols-2 gap-2">
        <Fact label="Conversation tone" wide>
          <span className="mt-1 flex flex-wrap items-center gap-2" data-testid="ci-tone">
            {startTone && endTone && startTone !== endTone && <>
              <span className="sr-only">Start</span><MoodPill mood={startTone} />
              <span aria-hidden className="text-muted-fg">→</span><span className="sr-only">End</span>
            </>}
            <MoodPill mood={call.mood ?? endTone} estimated={call.tone_estimated} />
            {!endTone && call.sentiment != null && <span className="tabular text-xs font-normal text-muted-fg" title="Sentiment ranges from −1 to +1">
              {call.sentiment > 0 ? "+" : ""}{call.sentiment.toFixed(2)}
            </span>}
          </span>
        </Fact>
        {call.topic && !local && <Fact label="Subject">{call.topic}</Fact>}
        {(!local && call.disposition) && <Fact label="Result">{dispositionLabel(summary?.disposition ?? call.disposition)}</Fact>}
        <Fact label="Language">{languages.length ? languages.map(l => languageName(l!)).join(" · ") : languageName(call.language) ?? "–"}</Fact>
      </dl>

      {!local && facts.map(([label,key])=>field(key) && !text?.includes(field(key))?<div key={key} className="mt-3 text-[13px] leading-5"><Sub>{label}</Sub><p dir="auto">{field(key)}</p></div>:null)}
      {items.length > 0 && (
        <div className="mt-4" data-testid="ci-followups">
          <Sub>Follow-ups</Sub>
          <ul className="space-y-1.5">
            {items.map((it, i) => (
              <li key={i} className="flex items-start gap-2 rounded-lg border border-border px-2.5 py-2 text-[12.5px]">
                <ClipboardCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
                <span className="min-w-0 flex-1">{it.text}
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-fg">
                    <span className="rounded bg-muted px-1.5 py-px font-medium">{OWNER[it.owner] ?? it.owner}</span>
                    {it.due && <span className="inline-flex items-center gap-1"><CalendarClock className="h-3 w-3" aria-hidden />Due {it.due}</span>}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {ai && (
        <div className="mt-4" data-testid="ci-ai-part">
          <Sub>{person ? "Before the handover" : "What the AI agent did"}</Sub>
          <div className="rounded-lg bg-ai/[0.07] px-3 py-2.5 text-[12.5px]">
            <div className="flex items-center gap-2">
              <AvatarChip ai name={ai.agent_name ?? "AI agent"} size={24} sub={ai.intent ?? "AI agent"} />
              <span className="ml-auto text-right text-[11px] text-muted-fg">
                {ai.seconds !== null && <span className="tabular">{shortDuration(ai.seconds)}</span>}
                {ai.turns !== null && <> · {ai.turns} turns</>}
              </span>
            </div>
            {person && aiPart?.summary?.summary && aiPart.summary.summary !== text && <p className="mt-2 leading-relaxed">{aiPart.summary.summary}</p>}
            {aiPart?.summary?.note && (
              <p className="mt-2 flex items-start gap-1.5 text-muted-fg"><Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /><span>{aiPart.summary.note}{ai.tools_called ? ` (${ai.tools_called} ${ai.tools_called === 1 ? "lookup" : "lookups"})` : ""}</span></p>
            )}
          </div>
        </div>
      )}

      {insights && agentPct !== null && (
        <div className="mt-4" data-testid="ci-talk">
          <Sub>Who talked</Sub>
          <div className="flex h-2.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={(internal?"Recipient":"Agent")+" "+agentPct+"%, "+(internal?"caller":"customer")+" "+(100-agentPct)+"%"}>
            <span className="bg-primary" style={{ width: `${agentPct}%` }} />
            <span className="bg-slate-500 dark:bg-slate-400" style={{ width: `${100 - agentPct}%` }} />
          </div>
          <div className="mt-1.5 flex justify-between text-[11.5px] text-muted-fg">
            <span><span className="font-semibold text-fg">{agentPct}%</span> {internal?"recipient":"agent"} · {(insights.agent_talk_ms/1000).toFixed(1)}s</span>
            <span>{internal?"caller":"customer"} · {(insights.customer_talk_ms/1000).toFixed(1)}s <span className="font-semibold text-fg">{100 - agentPct}%</span></span>
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-2 text-center">
            <div><dt className="text-[10.5px] text-muted-fg">Overlap</dt><dd className="text-[12.5px] font-medium">{(insights.overtalk_ms/1000).toFixed(1)}s</dd></div><div><dt className="text-[10.5px] text-muted-fg">Silence</dt><dd className="text-[12.5px] font-medium tabular">{shortDuration(insights.silence_ms / 1000)}</dd></div>
            <div><dt className="text-[10.5px] text-muted-fg">Longest pause</dt><dd className="text-[12.5px] font-medium tabular">{shortDuration(insights.longest_silence_ms / 1000)}</dd></div>
            <div><dt className="text-[10.5px] text-muted-fg">Interruptions</dt><dd className="text-[12.5px] font-medium tabular">{insights.interruptions ?? "–"}</dd></div>
          </dl>
        </div>
      )}
    </Panel>
  );
}

// --------------------------------------------------------------------------------------------- quality

const VALUE = {
  yes: { I: Check, cls: "bg-success/10 text-success dark:text-emerald-300", word: "Yes" },
  no: { I: X, cls: "bg-danger/10 text-danger dark:text-red-300", word: "No" },
  na: { I: Minus, cls: "bg-muted text-muted-fg", word: "Does not apply" },
} as const;

/**
 * The quality score: the scorecard's sections and every question with the answer, why, and the line of the
 * transcript it rests on. A call an AI agent handed to a person has two scores, one per scorecard.
 */
export function QualityPanel({ d, onEvidence }: { d: CallRecordData; onEvidence: (e: Evaluation, ev: Evidence) => void }) {
  const [pick, setPick] = useState<string>(d.quality.find((e) => e.part === "person")?.id ?? d.quality[0]?.id ?? "");
  const e = d.quality.find((x) => x.id === pick) ?? d.quality[0];
  if (!e) {
    return (
      <Panel testId="ci-quality" icon={<ClipboardCheck />} title="Quality score">
        <p className="text-[12.5px] text-muted-fg">{d.call.handled_by === "none" ? "Nothing to score: nobody spoke to the customer." : d.call.processing==="pending"?"Evaluation in progress.":d.call.processing==="failed"?"Analysis failed. Retry from the call toolbar.":!d.call.has_transcript?"A usable transcript is required.":"No scorecard was applied to this call. Use Reanalyse if the recording is eligible."}</p>
      </Panel>
    );
  }
  if(d.call.placeholder||e.incomplete)return <Panel title="Quality score" testId="ci-quality" icon={<ClipboardCheck/>}><p className="text-sm">Incomplete evaluation · excluded from averages</p><p className="mt-2 text-xs text-muted-fg">{d.call.placeholder?"This call has no real transcript to review.":"Some criteria could not be evaluated. No reliable overall score is available."}</p></Panel>;
  const tone = scoreTone({ pct: e.score_pct, passed: e.passed, auto_fail: e.auto_fail });
  const ringColor = { success: "hsl(var(--success))", info: "hsl(var(--info))", warning: "hsl(var(--warning))", danger: "hsl(var(--danger))" }[tone as "success" | "info" | "warning" | "danger"] ?? "var(--series-1)";
  const bySection = new Map<string, Answer[]>();
  for (const a of e.answers) bySection.set(a.section ?? "", [...(bySection.get(a.section ?? "") ?? []), a]);

  return (
    <Panel testId="ci-quality" icon={<ClipboardCheck />} title="Quality score"
      aside={e.needs_review ? <StatusPill tone="warning" icon={<Flag />}>To review</StatusPill>
        : <StatusPill tone={e.evaluator === "human" ? "info" : "ai"}>{e.evaluator === "human"||e.status==="reviewed" ? "Reviewed by a person" : d.call.qa_method==="rules"?"Rules only":"Scored by AI"}</StatusPill>}>
      {d.quality.length > 1 && (
        <SegmentedControl size="sm" className="mb-3" label="Which score" value={e.id} onChange={setPick}
          options={d.quality.map((x) => ({ value: x.id, label: x.part === "ai" ? "AI agent's part" : "Person's part" }))} />
      )}
      <div className="flex items-center gap-3.5">
        <ScoreRing value={e.score_pct} color={ringColor} />
        <div className="min-w-0">
          <div className="text-[13px] font-semibold">{e.auto_fail ? "Failed a must-pass question" : e.passed ? "Passed" : "Below the pass mark"}</div>
          <div className="text-[12px] text-muted-fg">{e.scorecard_name}{e.pass_pct !== null ? ` · pass mark ${e.pass_pct}` : ""}</div>
          <div className="text-[11.5px] text-muted-fg" title={dateTime(e.evaluated_at)}>Scored {when(e.evaluated_at)}</div>
        </div>
      </div>

      <ul className="mt-3 space-y-1" data-testid="ci-sections">
        {e.sections.map((s) => {
          const answers = bySection.get(s.name) ?? [];
          return <SectionRow offset={d.parts.find(p=>p.kind===e.part)?.offset_ms??0} key={s.id} name={s.name} pct={s.score_pct} answers={answers} onEvidence={(ev) => onEvidence(e, ev)} />;
        })}
      </ul>
      {d.call.direction==="internal"&&<p className="mt-2 text-xs text-muted-fg">Shared conversation score · excluded from individual agent averages</p>}
      <SupervisorReview key={e.id} e={e} />
      {e.answers.length === 0 && <p className="mt-2 text-[11.5px] text-muted-fg">The answers to each question are kept for recent calls only.</p>}
    </Panel>
  );
}

/** The score out of 100 inside a ring. */
export function ScoreRing({ value, color, size = 68, stroke = 7 }: { value: number; color: string; size?: number; stroke?: number }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, v = Math.max(0, Math.min(100, value));
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }} role="img" aria-label={`Quality score ${Math.round(v)} out of 100`}>
      <svg width={size} height={size} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="hsl(var(--muted))" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(v / 100) * c} ${c}`} />
      </svg>
      <span className="absolute text-[18px] font-semibold leading-none tabular" aria-hidden data-testid="ci-score">{Math.round(v)}</span>
    </span>
  );
}

function SectionRow({ name, pct, answers, onEvidence, offset }: { offset:number; name: string; pct: number | null; answers: Answer[]; onEvidence: (ev: Evidence) => void }) {
  const [open, setOpen] = useState(answers.some((a) => a.value === "no"));
  const shown = pct === null ? null : Math.round(pct);
  const tone = shown === null ? "bg-muted-fg/40" : shown >= 80 ? "bg-success" : shown >= 60 ? "bg-warning" : "bg-danger";
  const head = (
    <>
      <span className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium">{name}</span>
      <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden><span className={cn("block h-full rounded-full", tone)} style={{ width: `${pct ?? 0}%` }} /></span>
      <span className="w-9 shrink-0 text-right text-[12px] tabular">{pct === null ? "–" : Math.round(pct)}</span>
    </>
  );
  if (!answers.length) return <li className="flex items-center gap-2 rounded-lg px-2 py-1.5">{head}<span className="w-3.5" aria-hidden /></li>;
  return (
    <li className="rounded-lg border border-transparent data-[open=true]:border-border" data-open={open}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/60">
        {head}<ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-muted-fg transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && (
        <ul className="space-y-2 px-2 pb-2.5 pt-1">
          {answers.map((a) => {
            const v = VALUE[a.value as keyof typeof VALUE] ?? { I: CircleDot, cls: "bg-muted text-muted-fg", word: a.value };
            return (
              <li key={a.criterion_id} className="flex items-start gap-2 text-[12px]">
                <span className={cn("mt-px inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full", v.cls)} title={v.word}><v.I className="h-2.5 w-2.5" aria-hidden /><span className="sr-only">{v.word}:</span></span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium leading-snug">{a.label}</span><span className="ml-2 rounded bg-muted px-1.5 py-0.5 font-semibold tabular">{a.value==="na"?"N/A":a.value+(a.scale_max?"/"+a.scale_max:"")}</span>{a.weight && <span className="ml-1 text-[10px] text-muted-fg">weight {a.weight}</span>}
                  {a.auto_fail && <span className="ml-1.5 rounded bg-muted px-1 py-px text-[10px] font-medium text-muted-fg">must pass</span>}
                  {a.source === "human" && <span className="ml-1.5 rounded bg-info/10 px-1 py-px text-[10px] font-medium text-info dark:text-sky-300">changed by a reviewer</span>}
                  {a.reason && <span className="mt-0.5 block leading-snug text-muted-fg">{a.reason}</span>}
                  {(a.evidence ?? []).map((ev, i) => (
                    <button key={i} type="button" onClick={() => onEvidence(ev)} data-testid="ci-evidence"
                      className="mt-1 flex w-full items-start gap-1.5 rounded-md bg-muted/70 px-2 py-1 text-left hover:bg-muted" aria-label={`Play the evidence at ${clock(offset+(ev.at_ms??0))}`}>
                      <span className="font-medium tabular text-primary">{clock(offset+(ev.at_ms??0))}</span><Quote className="mt-0.5 h-3 w-3 shrink-0 text-muted-fg" aria-hidden />
                      <span className="line-clamp-2 min-w-0 flex-1 text-[11.5px] italic" dir="auto">{ev.quote}</span>
                    </button>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

// -------------------------------------------------------------------------------------------- customer

/** Who the customer is and how their other calls went. The full customer card opens underneath. */
export function CustomerPanel({ d, tid, embedded }: { d: CallRecordData; tid: string; embedded?: boolean }) {
  const c = d.customer;
  const channels = useServiceAvailable("channels");
  const [full, setFull] = useState(false);
  if (!c) {
    return (
      <Panel testId="ci-customer" icon={<UserRound />} title="Customer">
        <p className="text-[12.5px] text-muted-fg">{d.call.direction === "internal" ? "An internal call between colleagues: no customer." : "The caller's number was withheld, so there is no customer to show."}</p>
      </Panel>
    );
  }
  const name = c.name ?? phone(c.number);
  const emails = c.identities.filter((i) => i.kind === "email");
  return (
    <Panel testId="ci-customer" icon={<UserRound />} title="Customer" aside={!c.id && <StatusPill>New caller</StatusPill>}>
      <div className="flex items-center gap-3">
        <Avatar name={name} size={40} />
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold" data-testid="ci-customer-name">{name}</div>
          <div className="truncate text-[12px] text-muted-fg">
            {[languageName(c.language) ? `Speaks ${languageName(c.language)}` : null,
              c.since ? `customer since ${new Date(c.since).toLocaleDateString("en-GB", { timeZone: displayZone(), month: "short", year: "numeric" })}` : null].filter(Boolean).join(" · ") || "Not in the customer list yet"}
          </div>
        </div>
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Ways to reach this customer">
        <li className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11.5px]"><Phone className="h-3 w-3" aria-hidden /><span className="truncate tabular">{phone(c.number)}</span></li>
        {emails.map((i) => <li key={i.value} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11.5px]"><Mail className="h-3 w-3" aria-hidden /><span className="truncate">{i.value}</span></li>)}
      </ul>

      <dl className="mt-3 grid grid-cols-3 gap-2">
        <Fact label="Calls, 90 days"><span className="tabular">{c.calls_90d.toLocaleString()}</span></Fact>
        <Fact label="All calls"><span className="tabular">{c.calls.toLocaleString()}</span></Fact>
        <Fact label="Satisfaction">
          {c.csat.average === null ? "No answers" : <span className="inline-flex items-center gap-1 tabular"><Star className="h-3 w-3 text-warning dark:text-amber-300" aria-hidden />{c.csat.average.toFixed(1)}<span className="font-normal text-muted-fg">/ 5</span></span>}
        </Fact>
      </dl>

      <div className="mt-4">
        <Sub>Other calls from this customer</Sub>
        {c.other_calls.length === 0 ? <p className="text-[12.5px] text-muted-fg">This is their only call.</p> : (
          <ul className="-mx-1.5" data-testid="ci-other-calls">
            {c.other_calls.slice(0, embedded ? 4 : 6).map((o) => {
              const I = o.handled_by === "none" ? PhoneOff : o.direction === "outbound" ? PhoneOutgoing : PhoneIncoming;
              return (
                <li key={o.id}>
                  <Link to={tenantPath(tid, `intelligence/calls/${o.call_id}`)} className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-[12.5px] hover:bg-muted/70">
                    <I className={cn("h-3.5 w-3.5 shrink-0", o.handled_by === "none" ? "text-danger dark:text-red-300" : "text-muted-fg")} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium leading-tight">{o.topic ?? (o.handled_by === "none" ? "Not answered" : "Call")}</span>
                      <span className="block truncate text-[11px] leading-tight text-muted-fg">
                        {when(o.started_at)} · {o.handled_by === "ai" ? `AI agent ${o.ai_agent?.name ?? ""}` : o.agent?.name ?? (o.handled_by === "none" ? "nobody" : "agent")}
                      </span>
                    </span>
                    <MoodDot mood={o.mood} />
                    <ScorePill score={o.score} />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {channels && !embedded && (
        <div className="mt-3 border-t border-border pt-3">
          <button type="button" aria-expanded={full} onClick={() => setFull((v) => !v)} data-testid="ci-customer-full"
            className="flex w-full items-center gap-2 text-left text-[12.5px] font-medium text-primary hover:underline">
            <Building2 className="h-3.5 w-3.5" aria-hidden />Messages, open conversations and business systems
            <ChevronDown className={cn("ml-auto h-3.5 w-3.5 transition-transform", full && "rotate-180")} aria-hidden />
          </button>
          {full && <div className="mt-3"><Customer360Card tid={tid} number={c.number} /></div>}
        </div>
      )}
    </Panel>
  );
}

function MoodDot({ mood }: { mood: CallRecordData["call"]["mood"] }) {
  if (!mood) return null;
  return <span title={`${mood} tone`}><span aria-hidden>{TONE_EMOJI[mood]}</span><span className="sr-only">{mood} tone</span></span>;
}

// --------------------------------------------------------------------------------------------- journey

const STEP_ICON: Record<Step["kind"], typeof Bot> = { start: PhoneCall, ai: Bot, queue: Hourglass, ring: Phone, talk: UserRound, survey: Star, end: PhoneOff };
const STEP_TONE: Record<Step["tone"], string> = {
  neutral: "bg-muted text-muted-fg", ai: "bg-ai/10 text-ai", info: "bg-info/10 text-info dark:text-sky-300",
  success: "bg-success/10 text-success dark:text-emerald-300", warning: "bg-warning/10 text-warning dark:text-amber-300", danger: "bg-danger/10 text-danger dark:text-red-300",
};

/** What happened on the call, step by step, and how good the line was. */
export function JourneyPanel({ d, onSeek }: { d: CallRecordData; onSeek: (ms: number) => void }) {
  const t0 = Date.parse(d.call.started_at);
  const { line } = d;
  const mos = line.mos === null ? null : line.mos >= 4 ? "Good" : line.mos >= 3.5 ? "Fair" : "Poor";
  return (
    <Panel testId="ci-journey" icon={<CircleDot />} title="What happened">
      <ol className="relative space-y-3 before:absolute before:bottom-3 before:left-[11px] before:top-3 before:w-px before:bg-border">
        {d.steps.map((s, i) => {
          const I = STEP_ICON[s.kind];
          const off = Math.max(0, Date.parse(s.at) - t0);
          return (
            <li key={i} className="relative flex items-start gap-2.5">
              <span className={cn("relative z-[1] inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ring-4 ring-card", STEP_TONE[s.tone])}><I className="h-3 w-3" aria-hidden /></span>
              <span className="min-w-0 flex-1 text-[12.5px]">
                <span className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 font-medium leading-snug">{fromServer(s.title)}</span>
                  <button type="button" onClick={() => onSeek(off)} className="shrink-0 tabular text-[11px] text-muted-fg underline-offset-2 hover:text-primary hover:underline"
                    aria-label={`Go to ${clock(off)} in the call`} title={new Date(s.at).toLocaleTimeString("en-GB", { timeZone: displayZone() })}>{clock(off)}</button>
                </span>
                {(s.detail || s.seconds !== null) && (
                  <span className="block leading-snug text-muted-fg">{[fromServer(s.detail), s.seconds !== null && s.kind !== "start" && s.kind !== "end" ? shortDuration(s.seconds) : null].filter(Boolean).join(" · ")}</span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
      {line.mos==null&&line.jitter_ms==null&&line.loss_pct==null&&<p className="mt-3 text-xs text-muted-fg">Media measurements unavailable for this call.</p>}<dl className="mt-4 grid grid-cols-4 gap-2 border-t border-border pt-3 text-center">
        <div><dt className="text-[10.5px] text-muted-fg">Line quality</dt><dd className="text-[12.5px] font-medium">{mos ?? "–"}{line.mos !== null && <span className="ml-1 font-normal tabular text-muted-fg"> · {line.mos.toFixed(1)}</span>}</dd></div>
        <div><dt className="text-[10.5px] text-muted-fg">Jitter</dt><dd className="text-[12.5px] font-medium tabular">{line.jitter_ms === null ? "–" : `${Math.round(line.jitter_ms)} ms`}</dd></div>
        <div><dt className="text-[10.5px] text-muted-fg">Est. loss</dt><dd className="text-[12.5px] font-medium tabular">{line.loss_pct === null ? "–" : `${line.loss_pct.toFixed(1)}%`}</dd></div>
        <div><dt className="text-[10.5px] text-muted-fg">Codec</dt><dd className="text-[12.5px] font-medium">{line.codec ?? "–"}</dd></div>
      </dl>
    </Panel>
  );
}
