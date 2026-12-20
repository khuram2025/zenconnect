import { useMemo } from "react";
import { BellOff, MessageSquareHeart, Reply, Send, SmilePlus, Star } from "lucide-react";
import { num, useBatch, type PeriodSel, type Spec } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { BarList, SegmentedBar, color, type BarItem } from "@/components/charts/analytics";
import { Guard, KpiRow, Panel, type KpiDef } from "./common";

const KPIS: KpiDef[] = [
  { key: "survey_csat_avg", label: "Average satisfaction (1–5)", unit: "score", icon: <Star />,
    hint: (t) => `${formatValue(num(t, "surveys_answered"), "count")} answers` },
  { key: "survey_satisfied_pct", label: "Satisfied (4 or 5)", unit: "percent", icon: <SmilePlus /> },
  { key: "surveys_sent", label: "Surveys sent", icon: <Send />, hint: () => "After chats, messaging and AI-handled calls" },
  { key: "survey_response_rate_pct", label: "Response rate", unit: "percent", icon: <Reply />,
    hint: (t) => `${formatValue(num(t, "surveys_declined"), "count")} declined or opted out` },
];

const CHANNELS: Record<string, string> = {
  voice: "Phone", chat: "Web chat", whatsapp: "WhatsApp", email: "Email", sms: "SMS",
  messenger: "Messenger", instagram: "Instagram", telegram: "Telegram",
};

// A good-to-poor scale: green for 5 and 4, grey for 3, amber and red for 2 and 1.
const SCORE_PARTS = [
  { key: "5", label: "5 (excellent)", color: "hsl(var(--success))" },
  { key: "4", label: "4", color: "hsl(var(--success) / 0.55)" },
  { key: "3", label: "3", color: "hsl(var(--muted-fg) / 0.6)" },
  { key: "2", label: "2", color: "hsl(var(--warning))" },
  { key: "1", label: "1 (poor)", color: "hsl(var(--danger))" },
];

const byDim = (dim: string): Spec => ({
  metrics: ["survey_csat_avg", "surveys_answered"], dimensions: [dim],
  filters: [{ dimension: "survey_score", values: ["1", "2", "3", "4", "5"] }],
  sort: [{ field: "surveys_answered", desc: true }], limit: 8,
});

/**
 * Satisfaction surveys (build plan P1-03): scores customers gave after chats, WhatsApp and other messaging,
 * AI-handled calls and the post-call IVR survey, by channel, agent, AI agent and queue. Reads the reporting
 * "surveys" source.
 */
export function SatisfactionSection({ tid, sel }: { tid: string; sel: PeriodSel }) {
  const queries = useMemo<Record<string, Spec>>(() => ({
    kpi: { metrics: ["survey_csat_avg", "survey_satisfied_pct", "surveys_sent", "survey_response_rate_pct", "surveys_answered",
      "surveys_declined"], compare: "previous_period" },
    scores: { metrics: ["surveys_answered"], dimensions: ["survey_score"] },
    channel: byDim("channel"),
    agent: byDim("agent"),
    ai_agent: byDim("ai_agent"),
    queue: byDim("queue"),
  }), []);
  const q = useBatch(tid, "surveys", sel, queries);
  const b = q.data;
  const loading = q.isLoading;
  const r = (k: string) => b?.[k]?.result;
  const err = (k: string) => b?.[k]?.error ?? (q.error ? String((q.error as Error).message) : undefined);
  const answered = num(r("kpi")?.totals, "surveys_answered") ?? 0;
  const sent = num(r("kpi")?.totals, "surveys_sent") ?? 0;

  const items = (k: string, dim: string, label: (v: string) => string, none: string): BarItem[] =>
    (r(k)?.rows ?? []).map((row) => {
      const v = row[dim] == null ? "" : String(row[dim]);
      return {
        key: v || "_none", label: v ? label(v) : none, value: num(row, "survey_csat_avg"),
        sub: `${formatValue(num(row, "surveys_answered"), "count")} answers`,
      };
    });
  const scoreRows = r("scores")?.rows ?? [];
  const scoreParts = SCORE_PARTS.map((p) => ({ ...p, value: num(scoreRows.find((row) => String(row.survey_score) === p.key), "surveys_answered") ?? 0 }));

  return (
    <section className="space-y-4" aria-labelledby="satisfaction-title" data-testid="satisfaction">
      <div className="flex items-center gap-2 pt-2">
        <MessageSquareHeart className="h-4 w-4 text-muted-fg" aria-hidden />
        <h2 id="satisfaction-title" className="text-[15px] font-semibold">Customer satisfaction</h2>
      </div>
      <KpiRow defs={KPIS} b={b} kpiKey="kpi" loading={loading} />

      {!loading && !err("kpi") && answered === 0 && (
        <p className="rounded-lg bg-muted px-4 py-3 text-[13px] text-muted-fg" data-testid="satisfaction-empty">
          {sent > 0
            ? "Surveys were sent in this period, but no customer has answered yet."
            : "No satisfaction answers in this period. Surveys are switched on per messaging account in Channels, per AI agent on the AI agents page, and for calls with a person by the post-call survey."}
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="lg:col-span-4" title="Scores given" description="How customers answered, 1 to 5">
          <Guard loading={loading} error={err("scores")} height={90}><SegmentedBar parts={scoreParts} /></Guard>
        </Panel>
        <Panel className="lg:col-span-8" title="By channel" description="Average score and answers on each channel">
          <Guard loading={loading} error={err("channel")} height={120}>
            <BarList unit="score" max={5} colorVar={color(0)} empty="No answers in this period"
              items={items("channel", "channel", (v) => CHANNELS[v] ?? v, "Unknown")} />
          </Guard>
        </Panel>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="By agent" description="Conversations a person handled">
          <Guard loading={loading} error={err("agent")} height={120}>
            <BarList unit="score" max={5} colorVar={color(0)} empty="No answers in this period"
              items={items("agent", "agent", (v) => v, "No agent (AI or bot only)")} />
          </Guard>
        </Panel>
        <Panel title="By AI agent" description="Calls and chats an AI agent took part in">
          <Guard loading={loading} error={err("ai_agent")} height={120}>
            <BarList unit="score" max={5} colorVar={color(2)} empty="No answers in this period"
              items={items("ai_agent", "ai_agent", (v) => v, "No AI agent")} />
          </Guard>
        </Panel>
        <Panel title="By queue" description="The queue the customer came through">
          <Guard loading={loading} error={err("queue")} height={120}>
            <BarList unit="score" max={5} colorVar={color(3)} empty="No answers in this period"
              items={items("queue", "queue", (v) => v, "No queue")} />
          </Guard>
        </Panel>
      </div>
      {answered > 0 && (
        <p className="flex items-center gap-1.5 text-[12px] text-muted-fg">
          <BellOff className="h-3.5 w-3.5" aria-hidden />
          Customers who answer STOP are never surveyed again on any channel.
        </p>
      )}
    </section>
  );
}
