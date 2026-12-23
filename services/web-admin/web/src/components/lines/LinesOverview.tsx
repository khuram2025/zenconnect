import { displayZone } from "@/lib/zone";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, AlertTriangle, Cable, Clock, Hash, MessageSquare, PhoneIncoming, PhoneOutgoing, Plus, Radio } from "lucide-react";
import { KIND_LABEL } from "@server/lib/trunk-templates";
import { api, errorText } from "@/lib/api";
import { svc, useServiceAvailable } from "@/lib/svc";
import type { Page } from "@/lib/types";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useTrunkMonitor } from "./TrunkMonitor";
import { type LinesOverview as Overview, type Trunk } from "@/lib/lines";
import { SeriesChart, formatValue } from "@/components/charts/SeriesChart";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { CHANNEL_ICON, channelLabel, type AnyChannel } from "@/lib/channels";

// Lines overview: health strip, every connection (trunks and messaging channels) with its live
// state and live channels, call volume over the last 24 hours, and why calls failed. Per-trunk
// health (quality, event log) is TrunkHealthView (migration 028).

type Health = "unchecked" | "ok" | "degraded" | "down";
interface ChannelAccount { id: string; kind: string; name: string; enabled: boolean; status: Health; status_detail?: string; last_checked_at: string | null }

const CHANNEL_HEALTH: Record<Health, { label: string; dot: string }> = {
  ok: { label: "Working", dot: "bg-success" },
  unchecked: { label: "Not checked yet", dot: "bg-muted-fg" },
  degraded: { label: "Degraded", dot: "bg-warning" },
  down: { label: "Down", dot: "bg-danger" },
};

// FreeSWITCH hangup causes as people say them.
const CAUSE: Record<string, string> = {
  USER_BUSY: "Busy",
  NO_ANSWER: "No answer",
  NO_USER_RESPONSE: "No answer",
  ORIGINATOR_CANCEL: "Caller hung up first",
  CALL_REJECTED: "Rejected",
  UNALLOCATED_NUMBER: "Number doesn't exist",
  NO_ROUTE_DESTINATION: "No route to the number",
  NORMAL_TEMPORARY_FAILURE: "Carrier temporary failure",
  NETWORK_OUT_OF_ORDER: "Carrier unreachable",
  RECOVERY_ON_TIMER_EXPIRE: "Carrier didn't answer in time",
  INCOMPATIBLE_DESTINATION: "No common codec",
  DESTINATION_OUT_OF_ORDER: "Destination out of order",
  SERVICE_UNAVAILABLE: "Service unavailable",
  INVALID_NUMBER_FORMAT: "Invalid number format",
  NORMAL_CLEARING: "Ended before answer",
};

export function LinesOverview({ tid, trunks, numbers, isAdmin, onAdd, onOpenTrunk }: {
  tid: string; trunks: Trunk[] | undefined; numbers: number | undefined; isAdmin: boolean; onAdd: () => void; onOpenTrunk: (t: Trunk) => void;
}) {
  const overview = useQuery({
    queryKey: ["lines-overview", tid], queryFn: () => api<Overview>(`/tenants/${tid}/lines/overview`), refetchInterval: 60_000,
  });
  const usage = useQuery({
    queryKey: ["trunks-usage", tid], queryFn: () => api<{ items: Array<{ trunk_id: string; live: { in: number; out: number; total: number } | null }>; reporting: boolean }>(`/tenants/${tid}/trunks-usage`),
    refetchInterval: 10_000,
  });
  const liveOf = (id: string) => usage.data?.items.find((u) => u.trunk_id === id)?.live ?? null;
  const hasChannels = useServiceAvailable("channels");
  const channels = useQuery({
    queryKey: ["channels", tid, "accounts"], enabled: hasChannels,
    queryFn: () => svc<Page<ChannelAccount>>("channels", `tenants/${tid}/channel_accounts`),
  });

  const list = trunks ?? [];
  const enabled = list.filter((t) => t.enabled);
  const feed=useTrunkMonitor(tid);
  const working = enabled.filter((t) => feed.read(t).working).length;
  const problems = enabled.filter((t) => ["down", "degraded"].includes(feed.read(t).state));
  const faults = enabled.filter((t) => feed.read(t).fault);
  const unknown = enabled.filter((t) => feed.read(t).state === "unknown").length;
  const chs = channels.data?.items ?? [];
  const chProblems = chs.filter((c) => c.enabled && (c.status === "down" || c.status === "degraded"));
  const t = overview.data?.totals;
  const bad = faults.length > 0 || chProblems.some((c) => c.status === "down");

  return (
    <div className="space-y-6">
      {(problems.length > 0 || chProblems.length > 0) && (
        <div role="alert" className={cn("flex items-start gap-3 rounded-xl border px-4 py-3 text-[13px]", bad ? "border-danger/30 bg-danger/5" : "border-warning/30 bg-warning/5")}>
          <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", bad ? "text-danger" : "text-warning")} />
          <div className="min-w-0 flex-1">
            <span className={cn("font-medium", bad ? "text-danger" : "text-warning")}>{problems.length + chProblems.length === 1 ? "1 connection needs attention" : `${problems.length + chProblems.length} connections need attention`}: </span>
            {[...problems.map((p) => p.name), ...chProblems.map((c) => c.name)].join(", ")}
          </div>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Tile icon={<Cable className="h-4 w-4" />} label="Working" value={trunks ? `${working} of ${enabled.length}` : "–"} sub={unknown ? `${unknown} not checked yet` : undefined} tone={faults.length ? "danger" : enabled.length && working === enabled.length && !problems.length ? "success" : undefined} />
        <Tile icon={<Activity className="h-4 w-4" />} label="Outside calls, 24 h" value={t ? formatValue(t.attempted) : "–"} sub={t ? `${t.inbound} in · ${t.outbound} out` : undefined} />
        <Tile icon={<Radio className="h-4 w-4" />} label="Connected (ASR)" value={t?.asr != null ? `${t.asr}%` : "–"} sub={t ? `${t.answered} of ${t.attempted}, menu calls included` : undefined} tone={t?.asr != null && t.attempted >= 10 && t.asr < 40 ? "danger" : undefined} />
        <Tile icon={<Clock className="h-4 w-4" />} label="Average talk (ACD)" value={t?.acd_sec != null ? formatValue(t.acd_sec, "seconds") : "–"} />
        <Tile icon={<Hash className="h-4 w-4" />} label="Phone numbers" value={numbers != null ? String(numbers) : "–"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="p-5 lg:col-span-2">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h3 className="text-[14px] font-semibold">Calls through your trunks, last 24 hours</h3>
            <span className="text-[12px] text-muted-fg">by hour</span>
          </div>
          {overview.isLoading ? <Skeleton className="h-[220px]" />
            : overview.error ? <p className="text-[13px] text-danger">{errorText(overview.error)}</p>
            : (
              <SeriesChart
                type="bar"
                labels={overview.data!.hours.map((h) => new Date(h.hour).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit" }))}
                series={[
                  { key: "in", label: "Incoming", values: overview.data!.hours.map((h) => h.inbound) },
                  { key: "out", label: "Outgoing", values: overview.data!.hours.map((h) => h.outbound) },
                ]}
              />
            )}
        </Card>
        <Card className="p-5">
          <h3 className="mb-3 text-[14px] font-semibold">Why calls did not connect</h3>
          {overview.data?.failure_causes.length ? (
            <ul className="space-y-2.5">
              {overview.data.failure_causes.map((c) => {
                const max = overview.data!.failure_causes[0]!.calls;
                return (
                  <li key={c.cause} className="text-[13px]">
                    <div className="flex justify-between gap-2"><span className="truncate" title={c.cause}>{CAUSE[c.cause] ?? c.cause.toLowerCase().replace(/_/g, " ")}</span><span className="tabular-nums text-muted-fg">{c.calls}</span></div>
                    <div className="mt-1 h-1.5 rounded-full bg-muted"><div className="h-1.5 rounded-full bg-fg/35" style={{ width: `${(c.calls / max) * 100}%` }} /></div>
                  </li>
                );
              })}
            </ul>
          ) : <p className="text-[13px] text-muted-fg">{overview.isLoading ? "Loading…" : "No failed outside calls in the last 24 hours."}</p>}
        </Card>
      </div>

      <Card className="p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-[14px] font-semibold">Connections</h3>
          {isAdmin && <Button size="sm" variant="secondary" onClick={onAdd}><Plus className="h-3.5 w-3.5" />Add connection</Button>}
        </div>
        {!list.length && !chs.length ? (
          <EmptyState icon={<Cable />} title="Nothing connected yet" description="Add a SIP trunk from your carrier, a link to another phone system, or a messaging channel like WhatsApp." />
        ) : (
          <div className="divide-y divide-border">
            {list.map((tr) => {
              const s = feed.read(tr);
              return (
                <button key={tr.id} type="button" onClick={() => onOpenTrunk(tr)} className="flex w-full items-center gap-3 py-2.5 text-left hover:bg-subtle/60" data-testid={`conn-${tr.name}`}>
                  <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", s.dot)} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-medium">{tr.name}</span>
                    <span className="block truncate text-[12px] text-muted-fg">{KIND_LABEL[tr.kind] ?? "SIP carrier"} · {tr.host}:{tr.port} {tr.transport.toUpperCase()}</span>
                  </span>
                  <span className="hidden shrink-0 text-right text-[12px] text-muted-fg sm:block">
                    {liveOf(tr.id) ? `${liveOf(tr.id)!.total}${tr.max_channels ? ` / ${tr.max_channels}` : ""} in use` : tr.max_channels ? `${tr.max_channels} channels` : "No channel limit"}
                    {tr.status?.updated_at && tr.enabled && <span className="block">{relative(tr.status.updated_at)}</span>}
                  </span>
                  <span className={"text-xs font-semibold "+s.text}>{s.label}</span>
                </button>
              );
            })}
            {chs.map((c) => {
              const Icon = CHANNEL_ICON[c.kind as AnyChannel] ?? MessageSquare;
              const h = CHANNEL_HEALTH[c.status] ?? CHANNEL_HEALTH.unchecked;
              return (
                <div key={c.id} className="flex items-center gap-3 py-2.5">
                  <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", c.enabled ? (c.kind === "chat" ? "bg-success" : h.dot) : "bg-muted-fg/60")} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 truncate text-[13.5px] font-medium"><Icon className="h-3.5 w-3.5 text-muted-fg" />{c.name}</span>
                    <span className="block truncate text-[12px] text-muted-fg">{channelLabel(c.kind)}{c.status_detail ? ` · ${c.status_detail}` : ""}</span>
                  </span>
                  {c.last_checked_at && <span className="hidden shrink-0 text-[12px] text-muted-fg sm:block">{relative(c.last_checked_at)}</span>}
                  <Badge tone={!c.enabled ? "neutral" : c.kind === "chat" || c.status === "ok" ? "success" : c.status === "down" ? "danger" : c.status === "degraded" ? "warning" : "neutral"}>
                    {!c.enabled ? "Off" : c.kind === "chat" ? "Live" : h.label}
                  </Badge>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <div className="grid gap-3 sm:grid-cols-2">
        <Hint icon={<PhoneIncoming className="h-4 w-4" />} title="Per-trunk health">
          Open a connection for live channels, uptime, post-dial delay, call quality (MOS, jitter, loss), failed SIP codes and its event log.{usage.data && !usage.data.reporting ? " Live channel use appears once the phone system reports it." : ""}
        </Hint>
        <Hint icon={<PhoneOutgoing className="h-4 w-4" />} title="Calling rules and billing">
          Outbound and inbound rules, permissions, rates and quotas get their own Call rules page.
        </Hint>
      </div>
    </div>
  );
}

function Tile({ icon, label, value, sub, tone }: { icon: ReactNode; label: string; value: string; sub?: string; tone?: "success" | "danger" }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2 text-[12px] text-muted-fg"><span className="text-primary">{icon}</span>{label}</div>
      <div className={cn("mt-1.5 text-[22px] font-semibold tabular-nums", tone === "danger" && "text-danger", tone === "success" && "text-success")}>{value}</div>
      {sub && <div className="text-[12px] text-muted-fg">{sub}</div>}
    </Card>
  );
}

function Hint({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 rounded-xl border border-dashed border-border p-4 text-[12.5px] text-muted-fg">
      <span className="mt-0.5 text-primary">{icon}</span>
      <span><span className="block font-medium text-fg">{title}</span>{children}</span>
    </div>
  );
}
