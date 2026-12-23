import { displayZone } from "@/lib/zone";
import { useEffect, useMemo, useState } from "react";
import { Download, Plus, Save, Trash2, Wallet } from "lucide-react";
import { ApiError, errorText, isMissing } from "@/lib/api";
import { useRegistryAgents } from "@/lib/aiAgentRegistry";
import { money, useAiUsage, useBudgets, useSaveBudgets, useUsageReport, type BudgetState, type UsageLine } from "@/lib/aiPlatform";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Stat, Table, Td, Th } from "@/components/ui/misc";
import { SegmentedControl, StatusPill } from "@/components/ds";
import { cn } from "@/lib/cn";

/**
 * AI usage and daily budgets (build plan P2-19) on the company's AI settings page: what the AI cost today and
 * this month by AI agent, feature and model (kept in the database, so it survives restarts), a CSV for
 * checking providers' invoices, and daily budgets that stop the AI and send the work to people.
 */

type Group = "agent" | "feature" | "model" | "day";
type Range = "month" | "30" | "7";

const iso = (d: Date) => d.toISOString().slice(0, 10);
function rangeOf(r: Range): { from: string; to: string } {
  const now = new Date();
  const to = iso(now);
  if (r === "month") return { from: `${to.slice(0, 7)}-01`, to };
  const f = new Date(now);
  f.setUTCDate(f.getUTCDate() - (Number(r) - 1));
  return { from: iso(f), to };
}

interface Draft { scope: BudgetState["scope"]; scope_id: string; daily_usd: string; action: "stop" | "warn"; warn_pct: string }
const toDraft = (b: BudgetState): Draft => ({ scope: b.scope, scope_id: b.scope_id, daily_usd: String(b.daily_usd), action: b.action, warn_pct: String(b.warn_pct) });

export function AiUsageTab({ tid }: { tid: string }) {
  const usage = useAiUsage(tid);
  const budgets = useBudgets(tid);
  const save = useSaveBudgets(tid);
  const agents = useRegistryAgents(tid);
  const [group, setGroup] = useState<Group>("agent");
  const [range, setRange] = useState<Range>("month");
  const { from, to } = rangeOf(range);
  const report = useUsageReport(tid, group, from, to);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  useEffect(() => { if (budgets.data) setDrafts(budgets.data.budgets.map(toDraft)); }, [budgets.data]);

  const features = budgets.data?.features ?? [];
  const featureLabel = (id: string) => features.find((f) => f.id === id)?.label ?? (id === "other" ? "Other AI work" : id);
  const agentName = (id: string) => (id ? agents.data?.items.find((a) => a.agent_id === id)?.name ?? id : "No AI agent (copilot, summaries, ...)");
  const nameOf = (l: UsageLine) => group === "agent" ? agentName(l.agent_id ?? "") : group === "feature" ? featureLabel(l.feature ?? "")
    : group === "model" ? `${l.provider} / ${l.model}` : l.day ?? "";
  const rows = useMemo(() => [...(report.data?.items ?? [])].sort((a, b) => (group === "day" ? (a.day! < b.day! ? -1 : 1) : b.cost_usd - a.cost_usd)), [report.data, group]);
  const maxCost = Math.max(0.0001, ...rows.map((r) => r.cost_usd));
  const company = usage.data?.budgets.find((b) => b.scope === "company");
  const stopped = usage.data?.budgets.filter((b) => b.stopped) ?? [];
  const resets = usage.data ? new Date(usage.data.today.resets_at).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit", minute: "2-digit" }) : "";
  const saveErr = save.error instanceof ApiError ? save.error : null;
  const canEdit = !!budgets.data?.can_edit;

  if (usage.isError && isMissing(usage.error)) {
    return <Card className="p-4 text-[13px]">This AI gateway does not report usage yet. Update it to see costs and set budgets.</Card>;
  }

  const draftsDirty = drafts !== null && budgets.data && JSON.stringify(drafts) !== JSON.stringify(budgets.data.budgets.map(toDraft));
  const idOptions = (scope: Draft["scope"], current: string) => {
    const opts = scope === "agent"
      ? (agents.data?.items ?? []).filter((a) => a.status !== "archived").map((a) => ({ value: a.agent_id, label: a.name }))
      : scope === "feature" ? features.map((f) => ({ value: f.id, label: f.label })) : [];
    if (current && !opts.some((o) => o.value === current)) opts.unshift({ value: current, label: current });
    return opts;
  };

  return (
    <div className="space-y-5">
      {usage.isError && <p role="alert" className="text-[13px] text-danger">{errorText(usage.error)}</p>}
      {usage.data && !usage.data.durable && (
        <p className="rounded-lg bg-warning/10 px-3 py-2 text-[13px] text-warning dark:text-amber-300">
          The AI gateway runs without its database: usage is counted in memory since its last start and daily budgets are off.
        </p>
      )}
      {stopped.length > 0 && (
        <p role="status" className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300">
          {stopped.map((b) => (b.scope === "company" ? "The company's" : b.scope === "agent" ? `${agentName(b.scope_id)}'s` : `${featureLabel(b.scope_id)}'s`)).join(", ")} daily
          AI budget is used up. Calls and chats go to people until {resets}.
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Spent today" icon={<Wallet />} value={usage.data ? money(usage.data.today.cost_usd) : "–"}
          sub={company ? `of ${money(company.daily_usd)} a day (${company.action === "stop" ? "stops" : "warns"})` : "No company budget"} />
        <Stat label="This month" value={usage.data ? money(usage.data.cost_usd) : "–"}
          sub={usage.data?.monthly_budget_usd ? `of ${money(usage.data.monthly_budget_usd)} set for this appliance` : usage.data?.month} />
        <Stat label="AI requests this month" value={usage.data ? usage.data.requests.toLocaleString() : "–"}
          sub={usage.data ? `${(usage.data.input_tokens + usage.data.output_tokens).toLocaleString()} tokens` : undefined} />
        <Stat label="Budgets reached today" tone={stopped.length ? "danger" : "success"} value={usage.data ? String(usage.data.budgets.filter((b) => b.state === "reached").length) : "–"}
          sub={`Days run in UTC; they start again at ${resets || "midnight UTC"}`} />
      </div>

      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="text-[14px] font-semibold">Cost by</h3>
          <SegmentedControl label="Cost by" size="sm" value={group} onChange={setGroup}
            options={[{ value: "agent", label: "AI agent" }, { value: "feature", label: "Feature" }, { value: "model", label: "Model" }, { value: "day", label: "Day" }]} />
          <SegmentedControl label="Period" size="sm" value={range} onChange={setRange}
            options={[{ value: "month", label: "This month" }, { value: "30", label: "30 days" }, { value: "7", label: "7 days" }]} />
          <span className="flex-1" />
          <a className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-primary hover:underline"
            href={`/api/v1/svc/ai-gateway/tenants/${tid}/ai/usage/report?group=detail&from=${from}&to=${to}&format=csv`} download>
            <Download className="h-4 w-4" />CSV for invoice checks
          </a>
        </div>
        {report.isError && <p className="mt-3 text-[13px] text-muted-fg">{isMissing(report.error) ? "Usage history needs the AI gateway's database." : errorText(report.error)}</p>}
        {report.data && (
          <div className="mt-3 overflow-x-auto">
            <Table>
              <caption className="sr-only">AI cost by {group}, {from} to {to}</caption>
              <thead><tr><Th>{group === "agent" ? "AI agent" : group === "feature" ? "Feature" : group === "model" ? "Provider and model" : "Day (UTC)"}</Th>
                <Th className="text-right">Requests</Th><Th className="hidden text-right sm:table-cell">Tokens in / out</Th><Th className="text-right">Cost</Th><Th className="hidden w-1/4 md:table-cell"><span className="sr-only">Share</span></Th></tr></thead>
              <tbody>
                {rows.map((l, i) => (
                  <tr key={i}>
                    <Td className="font-medium">{nameOf(l)}{l.unpriced_requests > 0 && <StatusPill tone="warning" className="ml-2" title="No price is known for this model, so these requests count as $0">{l.unpriced_requests} unpriced</StatusPill>}</Td>
                    <Td className="text-right tabular">{l.requests.toLocaleString()}</Td>
                    <Td className="hidden text-right tabular sm:table-cell">{l.input_tokens.toLocaleString()} / {l.output_tokens.toLocaleString()}</Td>
                    <Td className="text-right tabular">{money(l.cost_usd)}</Td>
                    <Td className="hidden md:table-cell"><div className="h-1.5 rounded-full bg-muted"><div className="h-full rounded-full bg-ai" style={{ width: `${Math.max(2, (l.cost_usd / maxCost) * 100)}%` }} /></div></Td>
                  </tr>
                ))}
                {!rows.length && <tr><Td colSpan={5} className="py-6 text-center text-muted-fg">No AI use in this period</Td></tr>}
              </tbody>
              {rows.length > 0 && (
                <tfoot><tr><Td className="font-semibold">Total</Td><Td className="text-right font-semibold tabular">{report.data.total.requests.toLocaleString()}</Td>
                  <Td className="hidden sm:table-cell" /><Td className="text-right font-semibold tabular">{money(report.data.total.cost_usd)}</Td><Td className="hidden md:table-cell" /></tr></tfoot>
              )}
            </Table>
          </div>
        )}
      </Card>

      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[14px] font-semibold">Daily budgets</h3>
          <span className="flex-1" />
          {canEdit && drafts && (
            <>
              <Button size="sm" variant="secondary" onClick={() => setDrafts([...drafts, { scope: drafts.some((d) => d.scope === "company") ? "agent" : "company", scope_id: "", daily_usd: "", action: "stop", warn_pct: "80" }])}>
                <Plus className="h-3.5 w-3.5" />Add a budget
              </Button>
              <Button size="sm" disabled={!draftsDirty} loading={save.isPending}
                onClick={() => save.mutate(drafts.map((d) => ({ scope: d.scope, scope_id: d.scope === "company" ? "" : d.scope_id, daily_usd: Number(d.daily_usd), action: d.action, warn_pct: Number(d.warn_pct) || 80 })))}>
                <Save className="h-3.5 w-3.5" />Save budgets
              </Button>
            </>
          )}
        </div>
        <p className="mt-1 text-[13px] text-muted-fg">
          A budget that stops refuses new AI work once the day's spend reaches it: AI calls go to the agent's hand-over queue and chats to people.
          A budget that warns only tells supervisors. Warnings go out once a day at the share you choose.
        </p>
        {budgets.isError && <p className="mt-2 text-[13px] text-danger">{errorText(budgets.error)}</p>}
        {saveErr && <p role="alert" className="mt-2 text-[13px] text-danger dark:text-red-300">{saveErr.title}{saveErr.detail ? `: ${saveErr.detail}` : ""}</p>}
        {drafts && (
          <ul className="mt-3 divide-y divide-border rounded-xl border border-border" aria-label="Daily budgets">
            {drafts.map((d, i) => {
              const live = budgets.data?.budgets.find((b) => b.scope === d.scope && b.scope_id === (d.scope === "company" ? "" : d.scope_id));
              const upd = (p: Partial<Draft>) => setDrafts(drafts.map((x, j) => (j === i ? { ...x, ...p } : x)));
              const fid = `bd-${i}`;
              return (
                <li key={i} className="grid gap-2 px-3 py-2.5 text-[13px] sm:grid-cols-[9rem_1fr_7rem_8rem_5rem_auto] sm:items-center">
                  <span><label htmlFor={`${fid}-scope`} className="sr-only">Budget applies to</label><Select id={`${fid}-scope`} value={d.scope} disabled={!canEdit} onValueChange={(v) => upd({ scope: v as Draft["scope"], scope_id: "" })}
                    options={[{ value: "company", label: "Whole company" }, { value: "agent", label: "One AI agent" }, { value: "feature", label: "One feature" }]} /></span>
                  {d.scope === "company" ? <span className="text-muted-fg">All AI work</span> : (
                    <span><label htmlFor={`${fid}-id`} className="sr-only">{d.scope === "agent" ? "AI agent" : "Feature"}</label><Select id={`${fid}-id`} value={d.scope_id} disabled={!canEdit} placeholder={d.scope === "agent" ? "Choose an AI agent" : "Choose a feature"}
                      onValueChange={(v) => upd({ scope_id: v })} options={idOptions(d.scope, d.scope_id)} /></span>
                  )}
                  <label className="flex items-center gap-1"><span aria-hidden>$</span><span className="sr-only">Dollars a day</span>
                    <Input type="number" min={0.01} step={0.01} value={d.daily_usd} disabled={!canEdit} onChange={(e) => upd({ daily_usd: e.target.value })}
                      aria-invalid={!!saveErr?.fieldError(`budgets[${i}].daily_usd`)} /></label>
                  <span><label htmlFor={`${fid}-action`} className="sr-only">When it is reached</label><Select id={`${fid}-action`} value={d.action} disabled={!canEdit} onValueChange={(v) => upd({ action: v as Draft["action"] })}
                    options={[{ value: "stop", label: "Stop the AI" }, { value: "warn", label: "Only warn" }]} /></span>
                  <label className="flex items-center gap-1"><span className="sr-only">Warn at percent</span>
                    <Input type="number" min={10} max={99} value={d.warn_pct} disabled={!canEdit} onChange={(e) => upd({ warn_pct: e.target.value })} /><span aria-hidden>%</span></label>
                  <span className="flex items-center gap-2">
                    {live && <StatusPill tone={live.state === "reached" ? "danger" : live.state === "warning" ? "warning" : "success"} dot>
                      {money(live.spent_usd)} today{live.state === "reached" ? (live.stopped ? ", stopped" : ", reached") : ""}
                    </StatusPill>}
                    {canEdit && <Button size="sm" variant="ghost" aria-label="Remove this budget" onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}><Trash2 className="h-3.5 w-3.5" /></Button>}
                  </span>
                  {(saveErr?.fieldError(`budgets[${i}].scope_id`) || saveErr?.fieldError(`budgets[${i}].daily_usd`)) && (
                    <span className={cn("text-danger dark:text-red-300 sm:col-span-6")}>{saveErr?.fieldError(`budgets[${i}].scope_id`) ?? saveErr?.fieldError(`budgets[${i}].daily_usd`)}</span>
                  )}
                </li>
              );
            })}
            {!drafts.length && <li className="px-3 py-3 text-muted-fg">No daily budgets. The AI runs until the appliance's monthly limit.</li>}
          </ul>
        )}
      </Card>
    </div>
  );
}
