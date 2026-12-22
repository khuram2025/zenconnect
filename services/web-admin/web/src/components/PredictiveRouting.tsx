import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { svc } from "@/lib/svc";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { fe } from "@/components/admin";

/** Predictive routing settings of a queue (services/acd, ADR 0005 section 14, migration 176). */
export type PredictiveMode = "off" | "shadow" | "on";
export type PredictiveGoal = "resolution" | "satisfaction";
export interface PredictiveSettings { predictive_mode: PredictiveMode; predictive_goal: PredictiveGoal; predictive_control_pct: number }

interface Arm { calls: number; scored: number; score_pct: number | null; avg_talk_seconds: number | null }
interface Report {
  mode: PredictiveMode; goal: PredictiveGoal; days: number; decisions: number;
  model: { trained_at: string; ready: boolean; reason: "ok" | "not_enough_calls" | "few_agents" | "no_gain"; samples: number; agents: number } | null;
  predictive: Arm; control: Arm; difference_pct: number | null; low_pct: number | null; high_pct: number | null;
  verdict: "collecting" | "better" | "worse" | "no_difference";
}

const MODES = [
  { value: "off", label: "Off" },
  { value: "shadow", label: "Watch only" },
  { value: "on", label: "On" },
];
const GOALS = [
  { value: "resolution", label: "Solved in one call" },
  { value: "satisfaction", label: "Good survey rating" },
];
const points = (n: number) => `${n > 0 ? "+" : ""}${n}`;

export function PredictiveRouting({ tid, queueId, value, onChange, error }: {
  tid: string; queueId?: string; value: PredictiveSettings; onChange: (v: Partial<PredictiveSettings>) => void; error: unknown;
}) {
  const on = value.predictive_mode !== "off";
  const report = useQuery({
    queryKey: ["acd", tid, "predictive", queueId],
    enabled: !!queueId && on,
    queryFn: () => svc<Report>("acd", `tenants/${tid}/queues/${queueId}/predictive`),
  });
  return (
    <section aria-label="Predictive routing" className="space-y-4 rounded-lg border border-border p-4">
      <div>
        <div className="text-[13px] font-medium">Predictive routing</div>
        <p className="text-[12px] text-muted-fg">When several agents are free, learns from this queue's past calls who does best with each caller, by reason, language and earlier calls. It never makes a caller wait longer or skips the required skills. Whenever it can't help, "Who gets the next call" decides.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Use it" htmlFor="predictive-mode" hint={value.predictive_mode === "shadow" ? "Learns, but does not change who gets a call." : undefined} error={fe(error, "predictive_mode")}>
          <Select id="predictive-mode" value={value.predictive_mode} onValueChange={(v) => onChange({ predictive_mode: v as PredictiveMode })} options={MODES} />
        </Field>
        {on && (
          <Field label="What a good call is" htmlFor="predictive-goal" hint={value.predictive_goal === "satisfaction" ? "Needs a survey after calls." : "The caller does not call again."} error={fe(error, "predictive_goal")}>
            <Select id="predictive-goal" value={value.predictive_goal} onValueChange={(v) => onChange({ predictive_goal: v as PredictiveGoal })} options={GOALS} />
          </Field>
        )}
        {value.predictive_mode === "on" && (
          <Field label="Kept on normal routing" htmlFor="predictive-control" hint="Callers picked at random, to measure the difference." error={fe(error, "predictive_control_pct")}>
            <div className="relative">
              <Input id="predictive-control" type="number" min={5} max={50} value={Number.isFinite(value.predictive_control_pct) ? value.predictive_control_pct : ""} onChange={(e) => onChange({ predictive_control_pct: e.target.value === "" ? NaN : Number(e.target.value) })} className="pr-10" />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-muted-fg">%</span>
            </div>
          </Field>
        )}
      </div>
      {on && (
        <div className="rounded-md border border-border bg-card px-3 py-2 text-[12.5px]" role="status">
          {!queueId || report.data?.mode === "off" ? "Learning starts within a minute after you save."
            : report.isError ? "The current state couldn't be read. Routing is not affected."
            : !report.data ? "Reading the current state…"
            : report.data.goal !== value.predictive_goal ? "Learning starts again within a minute after you save."
            : <Status r={report.data} />}
        </div>
      )}
    </section>
  );
}

function Status({ r }: { r: Report }): ReactNode {
  const m = r.model;
  if (!m) return "Learning from past calls. This takes up to a minute.";
  if (!m.ready) {
    const calls = m.samples.toLocaleString("en");
    return (
      <><Badge>Normal routing</Badge> {{
        ok: "", // not reached: the model is ready
        not_enough_calls: `Only ${calls} past calls have a known result; at least 500 are needed.`,
        few_agents: "At least two agents need 30 or more past calls each.",
        no_gain: `In ${calls} past calls, who answered made no measurable difference.`,
      }[m.reason]} It checks again twice a day.</>
    );
  }
  const learned = `Learned from ${m.samples.toLocaleString("en")} calls by ${m.agents} agents.`;
  if (r.mode === "shadow") {
    return <><Badge tone="success">Ready</Badge> {learned} In the last {r.days} days {r.decisions.toLocaleString("en")} calls had a choice of agents. Switch it on to use it and measure the difference.</>;
  }
  const good = r.goal === "satisfaction" ? "Average rating (0 to 100%)" : "Solved in one call";
  return (
    <div className="space-y-1.5">
      <p><Badge tone="success">In use</Badge> {learned}</p>
      {r.difference_pct === null ? (
        <p>Still measuring: {r.predictive.scored} calls with predictive routing and {r.control.scored} with normal routing have a known result; 100 of each are needed.</p>
      ) : (
        <>
          <p>{good}, where the two would choose differently: <b>{r.predictive.score_pct}%</b> with predictive routing, <b>{r.control.score_pct}%</b> with normal routing.</p>
          <p>{{
            better: "Predictive routing is better", worse: "Predictive routing is worse: consider switching it off",
            no_difference: "No clear difference yet", collecting: "",
          }[r.verdict]} ({points(r.difference_pct)} points, 95% sure it is between {points(r.low_pct!)} and {points(r.high_pct!)}).</p>
        </>
      )}
    </div>
  );
}
