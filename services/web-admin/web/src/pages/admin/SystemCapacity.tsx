import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Gauge } from "lucide-react";
import { svc } from "@/lib/svc";
import { errorText } from "@/lib/api";
import { dateTime, relative } from "@/lib/format";
import { displayZone } from "@/lib/zone";
import { cn } from "@/lib/cn";
import { Card, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { formatValue, SeriesChart } from "@/components/charts/SeriesChart";

/** System > Capacity: how close the server is to its limits, now and over time (services/ops, migration 170). */

type Range = "1h" | "24h" | "7d" | "30d" | "1y";
const RANGES: Array<{ value: Range; label: string }> = [
  { value: "1h", label: "Last hour" }, { value: "24h", label: "Last 24 hours" }, { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" }, { value: "1y", label: "Last year" },
];
interface History {
  range: Range; step_seconds: number; at: string[];
  avg: Record<string, Array<number | null>>; max: Record<string, Array<number | null>>; now?: Record<string, number>;
  load?: { call_legs: number; ports_used: number; ports_total: number; mem_total_bytes: number } | null;
}

/** The figures, in the order they usually run out. `high`: where the alert for it starts (services/ops alerts). */
const FIGURES: Array<{ key: string; label: string; unit?: "percent"; high?: number; hint: string }> = [
  { key: "call_legs", label: "Phones and lines on a call", hint: "A call between two phones counts as two" },
  { key: "audio_ports_pct", label: "Audio ports in use", unit: "percent", high: 80, hint: "A new call without a free port is refused" },
  { key: "cpu_pct", label: "Processor", unit: "percent", high: 85, hint: "All cores together; audio suffers above 85%" },
  { key: "memory_pct", label: "Memory", unit: "percent", high: 92, hint: "Without what can be freed" },
  { key: "queue_waiting", label: "Contacts waiting in queues", hint: "In all queues of the appliance" },
  { key: "db_connections_pct", label: "Database connections", unit: "percent", high: 80, hint: "Share of the connections there are" },
  { key: "session_store_pct", label: "Session store", unit: "percent", high: 80, hint: "Nobody can sign in once it is full" },
  { key: "disk_pct", label: "Fullest disk", unit: "percent", high: 85, hint: "Recordings and backups use most of it" },
];
const COMPONENTS: Array<[string, string]> = [
  ["calls", "Phone calls"], ["queues", "Queues and menus"], ["console", "Console and sign-in"], ["messages", "Messages and team chat"],
  ["meetings", "Meetings"], ["assistants", "AI assistants"], ["reports", "Recordings and reports"],
];

function timeLabel(at: string, step: number) {
  const day = { timeZone: displayZone(), day: "numeric", month: "short" } as const;
  if (step >= 86_400) return new Date(at).toLocaleDateString([], day);
  return new Date(at).toLocaleString([], { ...(step >= 3600 ? day : {}), timeZone: displayZone(), hour: "2-digit", minute: "2-digit" });
}

const mean = (v: Array<number | null> | undefined) => {
  const have = (v ?? []).filter((x): x is number => x !== null);
  return have.length ? have.reduce((a, b) => a + b, 0) / have.length : null;
};

export function CapacityTab({ tid }: { tid: string }) {
  const [range, setRange] = useState<Range>("24h");
  const res = useQuery({
    queryKey: ["ops", tid, "metrics", range],
    queryFn: () => svc<History>("ops", `tenants/${tid}/system/metrics?range=${range}`),
    refetchInterval: 60_000, placeholderData: (prev) => prev,
  });
  if (res.isLoading) return <Skeleton className="h-64" />;
  if (!res.data) return <Card><EmptyState icon={<Gauge />} title="The figures are not available" description={res.error ? errorText(res.error) : undefined} /></Card>;
  const h = res.data;
  const labels = h.at.map((a) => timeLabel(a, h.step_seconds));
  const shown = FIGURES.filter((f) => h.max[f.key] || h.now?.[f.key] !== undefined);
  const worked = COMPONENTS.map(([id, label]) => ({ id, label, pct: mean(h.avg[`up.${id}`]) })).filter((c) => c.pct !== null);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto max-w-2xl text-[13px] text-muted-fg">How close this server is to its limits. Lines show the highest value of each step; a gap means nothing was measured. What each server size carries: docs/ops/sizing.md.</p>
        <div className="w-44">
          <label htmlFor="cap-range" className="sr-only">Time range</label>
          <Select id="cap-range" value={range} onValueChange={(v) => setRange(v as Range)} className="h-8 text-[13px]" options={RANGES} />
        </div>
      </div>
      {Object.keys(h.max).length === 0 && <Card><EmptyState icon={<Gauge />} title="No history yet" description="The first figures appear a minute or two after the start." /></Card>}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map((f) => {
          const now = h.now?.[f.key];
          const top = Math.max(...(h.max[f.key] ?? []).map((v) => v ?? 0), 0);
          const high = f.high !== undefined && now !== undefined && now >= f.high;
          return (
            <Card key={f.key} className="p-4" data-figure={f.key}>
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-[13px] font-medium">{f.label}</h2>
                {high && <Badge tone="warning" className="dark:text-amber-300">close to the limit</Badge>}
              </div>
              <div className="mt-0.5 text-[20px] font-semibold tabular">{formatValue(now === undefined ? null : f.unit ? now : Math.round(now), f.unit)}</div>
              <p className="mb-3 text-[12px] text-muted-fg">
                {f.key === "audio_ports_pct" && h.load?.ports_total ? `${h.load.ports_used.toLocaleString()} of ${h.load.ports_total.toLocaleString()}. ` : ""}
                Highest {formatValue(f.unit ? top : Math.round(top), f.unit)}. {f.hint}.
              </p>
              <SeriesChart type="line" height={110} labels={labels} unit={f.unit} top={f.unit === "percent" ? 100 : 4}
                series={[{ key: f.key, label: f.label, unit: f.unit, values: h.max[f.key] ?? h.at.map(() => null) }]} />
            </Card>
          );
        })}
      </div>
      {worked.length > 0 && (
        <Card>
          <CardHeader title="Time each part worked" description="Share of the checks in this time range. Minutes in which the whole server was off are not counted: nothing was measured then." />
          <ul className="divide-y divide-border border-t border-border text-[13px]" aria-label="Time each part worked">
            {worked.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-5 py-2">
                <span className="flex-1">{c.label}</span>
                <span className="font-medium tabular">{c.pct!.toFixed(c.pct! >= 99.995 ? 0 : 2)}%</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card>
        <details className="px-5 py-3 text-[13px]">
          <summary className="cursor-pointer font-medium">Show the figures as a table</summary>
          <div className="mt-3 max-h-96 overflow-auto" tabIndex={0} role="region" aria-label="Figures">
            <Table aria-label="Highest value of each step">
              <thead><tr><Th>Time</Th>{shown.map((f) => <Th key={f.key}>{f.label}</Th>)}</tr></thead>
              <tbody>
                {h.at.map((a, i) => ({ a, i })).reverse().filter(({ i }) => shown.some((f) => h.max[f.key]?.[i] != null)).map(({ a, i }) => (
                  <tr key={a}>
                    <Td className="whitespace-nowrap text-muted-fg">{dateTime(a)}</Td>
                    {shown.map((f) => <Td key={f.key} className="tabular">{formatValue(h.max[f.key]?.[i], f.unit)}</Td>)}
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </details>
      </Card>
    </div>
  );
}

// ---- standby server ----

interface Member { name: string; reachable: boolean; role?: string; ready: boolean }
export interface Standby {
  at: string; node: string; role: string; floating_address: string; peer: Member; witness: Member; alone?: boolean;
  last_takeover?: { at: string; from?: string; to: string; reason: string; seconds: number };
}
export const TAKEOVER_REASON: Record<string, string> = {
  failure: "the other server had failed", sick: "a service on the other server did not work", switchover: "handed over on request", forced: "ordered by an operator",
};

export function StandbyCard({ s }: { s: Standby }) {
  const silent = Date.now() - Date.parse(s.at) > 60_000;
  const rows: Array<{ name: string; what: string; ok: boolean; state: string }> = [
    { name: s.node, what: "Working server", ok: !silent && !s.alone, state: silent ? `no report ${relative(s.at)}` : s.alone ? "works without the others' agreement" : "working" },
    { name: s.peer.name, what: "Standby server", ok: s.peer.reachable && s.peer.ready, state: !s.peer.reachable ? "does not answer" : s.peer.ready ? "ready to take over" : `not ready${s.peer.role ? ` (${s.peer.role})` : ""}` },
    { name: s.witness.name, what: "Witness", ok: s.witness.reachable, state: s.witness.reachable ? "answers" : "does not answer" },
  ];
  const t = s.last_takeover;
  return (
    <Card>
      <CardHeader title="Standby server" description={t && t.reason !== "start"
        ? `Last change ${dateTime(t.at)}: ${t.to} took over${t.from ? ` from ${t.from}` : ""} after ${Math.round(t.seconds)} s without service, ${TAKEOVER_REASON[t.reason] ?? t.reason}.`
        : "If this server stops, the other one takes over by itself."} />
      <ul className="divide-y divide-border border-t border-border text-[13px]" aria-label="Standby server">
        {rows.map((r) => (
          <li key={r.what} className="flex items-center gap-2 px-5 py-2">
            <span aria-hidden className={cn("inline-block h-2 w-2 shrink-0 rounded-full", r.ok ? "bg-success" : "bg-danger")} />
            <span className="flex-1">{r.what} <span className="text-muted-fg">({r.name})</span></span>
            <span className="text-muted-fg">{r.state}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
