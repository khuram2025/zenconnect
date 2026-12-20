import { useMemo, useState } from "react";
import { Bot, CheckCircle2, Clock, MessagesSquare, Repeat, Star, UserRound } from "lucide-react";
import { grainFor, num, seriesOf, useBatch, type PeriodSel, type Spec } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { BarList, Columns, Lines, SegmentedBar, color } from "@/components/charts/analytics";
import { Guard, KpiRow, Panel, Segmented, timeAxis, type KpiDef } from "./common";
import { SatisfactionSection } from "./SatisfactionSection";

const KPIS: KpiDef[] = [
  { key: "conversations", label: "Conversations", icon: <MessagesSquare />,
    hint: (t) => `${formatValue(num(t, "conversations_resolved"), "count")} resolved` },
  { key: "conversation_resolution_rate_pct", label: "Resolution rate", unit: "percent", icon: <CheckCircle2 /> },
  { key: "ai_resolution_rate_pct", label: "Resolved by AI", unit: "percent", icon: <Bot />,
    hint: (t) => `${formatValue(num(t, "resolved_by_ai"), "count")} conversations with no person needed` },
  { key: "resolved_by_agent", label: "Resolved by agents", icon: <UserRound /> },
  { key: "csat_avg", label: "Average CSAT (1–5)", unit: "score", icon: <Star />,
    hint: (t) => `${formatValue(num(t, "conversations_rated"), "count")} rated after the call` },
  { key: "fcr_rate_pct", label: "First-contact resolution", unit: "percent", icon: <Repeat />,
    hint: () => "No repeat call from the same customer within the company's window" },
  { key: "conversation_avg_handle_seconds", label: "Average handling time", unit: "seconds", icon: <Clock />,
    hint: () => "AI plus agent time" },
];

/** Who handled a conversation (rpt_conversations.handled_by). */
export const HANDLED_PARTS = [
  { key: "ai", label: "AI agent only", color: color(2) },
  { key: "ai_then_agent", label: "AI, then a person", color: color(3) },
  { key: "agent", label: "Agents only", color: color(0) },
  { key: "self_service", label: "Self-service", color: color(4) },
  { key: "none", label: "Nobody (abandoned or failed)", color: "hsl(var(--muted-fg))" },
];
/** How a conversation ended (rpt_conversations.outcome). */
export const OUTCOME_PARTS = [
  { key: "resolved", label: "Resolved", color: color(0) },
  { key: "handed_over", label: "AI handed over, not answered", color: color(3) },
  { key: "abandoned", label: "Caller hung up", color: color(5) },
  { key: "callback", label: "Callback", color: color(2) },
  { key: "voicemail", label: "Voicemail", color: color(4) },
  { key: "failed", label: "Failed", color: "hsl(var(--muted-fg))" },
];
const LANGUAGES: Record<string, string> = { en: "English", ar: "Arabic", fr: "French", ur: "Urdu", hi: "Hindi", es: "Spanish" };

/**
 * Conversations (one row per customer call, with its AI, queue and agent segments): AI versus agent
 * resolution, CSAT and first-contact resolution. Reads the reporting "conversations" source (ADR 0022).
 */
export function ConversationsSection({ tid, sel }: { tid: string; sel: PeriodSel }) {
  const g = grainFor(sel);
  const [trendBy, setTrendBy] = useState<"handled" | "quality">("handled");
  const queries = useMemo<Record<string, Spec>>(() => ({
    kpi: { metrics: ["conversations", "conversations_resolved", "conversation_resolution_rate_pct", "ai_resolution_rate_pct",
      "resolved_by_ai", "resolved_by_agent", "csat_avg", "conversations_rated", "fcr_rate_pct", "conversation_avg_handle_seconds"],
    compare: "previous_period" },
    trend: { metrics: ["conversations", "conversation_resolution_rate_pct", "ai_resolution_rate_pct", "resolved_by_agent", "csat_avg",
      "fcr_rate_pct", "conversation_avg_handle_seconds"], dimensions: [g] },
    handled_trend: { metrics: ["conversations"], dimensions: [g, "handled_by"] },
    handled: { metrics: ["conversations", "conversation_resolution_rate_pct", "csat_avg", "fcr_rate_pct", "conversation_avg_handle_seconds"],
      dimensions: ["handled_by"] },
    outcome: { metrics: ["conversations"], dimensions: ["conversation_outcome"] },
    language: { metrics: ["conversations", "ai_resolution_rate_pct"], dimensions: ["language"], sort: [{ field: "conversations", desc: true }], limit: 8 },
  }), [g]);
  const q = useBatch(tid, "conversations", sel, queries);
  const b = q.data;
  const loading = q.isLoading;
  const r = (k: string) => b?.[k]?.result;
  const err = (k: string) => b?.[k]?.error ?? (q.error ? String((q.error as Error).message) : undefined);

  const trend = r("trend");
  const ax = timeAxis(trend, g);
  const buckets = (trend?.rows ?? []).map((row) => String(row[g] ?? ""));
  const ht = r("handled_trend")?.rows ?? [];
  const handledSeries = HANDLED_PARTS.map((p) => ({
    key: p.key, label: p.label, color: p.color,
    values: buckets.map((bk) => num(ht.find((row) => String(row[g] ?? "") === bk && row.handled_by === p.key), "conversations") ?? 0),
  })).filter((s) => s.values.some((v) => v > 0));

  const handledRows = r("handled")?.rows ?? [];
  const handledParts = HANDLED_PARTS.map((p) => ({ ...p, value: num(handledRows.find((row) => row.handled_by === p.key), "conversations") ?? 0 }));
  const outcomeRows = r("outcome")?.rows ?? [];
  const outcomeParts = OUTCOME_PARTS.map((p) => ({ ...p, value: num(outcomeRows.find((row) => row.conversation_outcome === p.key), "conversations") ?? 0 }));
  const total = num(r("kpi")?.totals, "conversations") ?? 0;

  return (
    <div className="space-y-4">
      <KpiRow defs={KPIS} b={b} kpiKey="kpi" trendKey="trend" loading={loading} />

      {!loading && !err("kpi") && total === 0 && (
        <p className="rounded-lg bg-muted px-4 py-3 text-[13px] text-muted-fg" data-testid="conversations-empty">
          No customer conversations in this period. Calls from and to outside numbers appear here a few seconds after they end.
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-8" title="Conversations over time"
          description={trendBy === "handled" ? "Who handled each conversation" : "Resolution, AI resolution and first-contact resolution"}
          action={<Segmented value={trendBy} onChange={setTrendBy} options={[{ id: "handled", label: "Handled by" }, { id: "quality", label: "Resolution" }]} />}>
          <Guard loading={loading} error={err(trendBy === "handled" ? "handled_trend" : "trend")} height={240}>
            {trendBy === "handled"
              ? <Columns labels={ax.labels} longLabels={ax.long} series={handledSeries} height={240} totalLabel="All conversations" />
              : <Lines labels={ax.labels} longLabels={ax.long} unit="percent" max={100} height={240} series={[
                { key: "res", label: "Resolution rate", values: seriesOf(trend, "conversation_resolution_rate_pct"), color: color(0) },
                { key: "ai", label: "Resolved by AI", values: seriesOf(trend, "ai_resolution_rate_pct"), color: color(2), area: false },
                { key: "fcr", label: "First-contact resolution", values: seriesOf(trend, "fcr_rate_pct"), color: color(3), area: false },
              ]} />}
          </Guard>
        </Panel>
        <div className="flex flex-col gap-4 lg:col-span-4">
          <Panel title="Handled by" description="AI agents, people, or both">
            <Guard loading={loading} error={err("handled")} height={90}><SegmentedBar parts={handledParts} /></Guard>
          </Panel>
          <Panel title="Outcome" description="How each conversation ended">
            <Guard loading={loading} error={err("outcome")} height={90}><SegmentedBar parts={outcomeParts} /></Guard>
          </Panel>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-7" title="AI and agents compared" description="Results by who handled the conversation">
          <Guard loading={loading} error={err("handled")} height={160}>
            <div className="overflow-x-auto scroll-thin">
              <table className="w-full min-w-[520px] text-[12.5px]" data-testid="handled-table">
                <thead>
                  <tr className="text-left text-[11.5px] uppercase tracking-wide text-muted-fg">
                    <th className="py-1.5 pr-3 font-medium">Handled by</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Conversations</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Resolved</th>
                    <th className="py-1.5 pr-3 text-right font-medium">CSAT</th>
                    <th className="py-1.5 pr-3 text-right font-medium">First-contact</th>
                    <th className="py-1.5 text-right font-medium">Handling time</th>
                  </tr>
                </thead>
                <tbody>
                  {HANDLED_PARTS.map((p) => {
                    const row = handledRows.find((x) => x.handled_by === p.key);
                    if (!row) return null;
                    return (
                      <tr key={p.key} className="border-t border-border">
                        <td className="py-2 pr-3"><span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: p.color }} />{p.label}</td>
                        <td className="py-2 pr-3 text-right tabular">{formatValue(num(row, "conversations"), "count")}</td>
                        <td className="py-2 pr-3 text-right tabular">{formatValue(num(row, "conversation_resolution_rate_pct"), "percent")}</td>
                        <td className="py-2 pr-3 text-right tabular">{formatValue(num(row, "csat_avg"), "score")}</td>
                        <td className="py-2 pr-3 text-right tabular">{formatValue(num(row, "fcr_rate_pct"), "percent")}</td>
                        <td className="py-2 text-right tabular">{formatValue(num(row, "conversation_avg_handle_seconds"), "seconds")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Guard>
        </Panel>
        <Panel className="lg:col-span-5" title="Languages" description="Spoken language detected on the call, where known">
          <Guard loading={loading} error={err("language")} height={160}>
            <BarList colorVar={color(2)} empty="No language detected in this period"
              items={(r("language")?.rows ?? []).filter((row) => row.language).map((row) => ({
                key: String(row.language), label: LANGUAGES[String(row.language)] ?? String(row.language).toUpperCase(),
                value: num(row, "conversations"),
                sub: `${formatValue(num(row, "ai_resolution_rate_pct"), "percent")} resolved by AI`,
              }))} />
          </Guard>
        </Panel>
      </div>

      <SatisfactionSection tid={tid} sel={sel} />
    </div>
  );
}
