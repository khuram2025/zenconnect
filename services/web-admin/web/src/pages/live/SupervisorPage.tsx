import { useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import * as Popover from "@radix-ui/react-popover";
import {
  Activity, AlertTriangle, BookOpen, ChartNoAxesCombined, CheckCircle2, Ear, Hourglass, Info, ListOrdered, PhoneIncoming, PhoneMissed, RefreshCw,
  FileBarChart, Search, ShieldAlert, Timer, Users, WifiOff, X,
} from "lucide-react";
import { useMe, rolesIn, tenantPath, useTenantId } from "@/lib/session";
import { useLive, useNow, type AgentState, type LiveAgent, type LiveCall } from "@/lib/live";
import { svc, useServiceAvailable } from "@/lib/svc";
import {
  AGENT_SORTS, RULES, SL_TARGET_PCT, agentRows, attention, clock, membership, queueAnalyticsQuery, queueLabels, queueReportQuery, queueRows, totals,
  type AgentSort, type Attention, type QueueRow,
} from "@/lib/supervisor";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { StateChip, STATE_META } from "@/components/live";
import { MonitorDialog } from "@/pages/live/WallboardPage";
import { cn } from "@/lib/cn";
import { phone, shortDuration, time } from "@/lib/format";

/**
 * Supervisor dashboard: the "what needs me now" page for supervisors and company admins.
 *
 * Sources (all real, nothing estimated): the tenant's live stream (ACD queue.stats_updated, agent
 * state events and pbx-control call events, kept in the same projection the wallboard uses), plus the
 * ACD's queue settings for membership and drill-through ids. Filters live in the URL
 * (?queue=&state=&q=&sort=) so any view can be bookmarked or shared.
 */

interface AcdQueue { id: string; display_name: string; name: string; number: string | null; sla_seconds: number; members?: string[] }
interface AcdAgent { id: string; extension: string | null; display_name: string }
type Page<T> = { items: T[] };

const STATES: AgentState[] = ["available", "ringing", "busy", "wrap_up", "away", "offline"];

export function SupervisorPage() {
  const { data: me } = useMe();
  const roles = rolesIn(me);
  if (!roles.has("supervisor") && !roles.has("tenant_admin")) {
    return (
      <div className="px-6 py-10">
        <Card><EmptyState icon={<ShieldAlert />} title="Supervisors only" description="The supervisor dashboard is for supervisors and company admins. Ask an admin if you need access." /></Card>
      </div>
    );
  }
  return <Dashboard />;
}

function Dashboard() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const { live, status, simulated, updatedAt, onEvent } = useLive(tid);
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const [openCall, setOpenCall] = useState<string | null>(null);
  const [defsOpen, setDefsOpen] = useState(false);

  // Queue settings and agents from the ACD: who belongs to which queue, and ids for drill-through.
  const acdUp = useServiceAvailable("acd");
  const acdQueues = useQuery({ queryKey: ["acd", tid, "queues"], enabled: acdUp, retry: false, staleTime: 60_000, queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
  const acdAgents = useQuery({ queryKey: ["acd", tid, "agents"], enabled: acdUp, retry: false, staleTime: 60_000, queryFn: () => svc<Page<AcdAgent>>("acd", `tenants/${tid}/agents?limit=200`) });
  const members = useMemo(
    () => (acdQueues.data && acdAgents.data ? membership(acdQueues.data.items, acdAgents.data.items) : null),
    [acdQueues.data, acdAgents.data],
  );
  const agentIdByExt = useMemo(() => new Map((acdAgents.data?.items ?? []).filter((a) => a.extension).map((a) => [a.extension!, a.id])), [acdAgents.data]);

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v === null || v === "" ? next.delete(k) : next.set(k, v));
    setParams(next, { replace: true });
  };
  const queueKey = params.get("queue");
  const states = (params.get("state") ?? "").split(",").filter((s): s is AgentState => (STATES as string[]).includes(s));
  const q = params.get("q") ?? "";
  const sort = ((params.get("sort") ?? "") in AGENT_SORTS ? params.get("sort") : "attention") as AgentSort;

  if (!live) {
    if (status === "reconnecting") {
      return (
        <div className="px-4 py-8 sm:px-6">
          <Card>
            <EmptyState icon={<WifiOff />} title="Can't reach live data" description="The console could not open the live feed for this company. It keeps trying; check your connection or ask an admin whether the console service is running."
              action={<Button variant="secondary" onClick={() => window.location.reload()}><RefreshCw className="h-4 w-4" />Reload</Button>} />
          </Card>
        </div>
      );
    }
    return (
      <div className="px-4 py-6 sm:px-6" aria-busy="true">
        <span className="sr-only" role="status">Loading live data</span>
        <Skeleton className="mb-5 h-10 w-72" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-[92px] rounded-xl" />)}</div>
        <Skeleton className="mt-5 h-72 rounded-xl" />
      </div>
    );
  }

  const allAgents = [...live.agents.values()];
  // Queues that share a display name get their number (or id) added, so every row and link is unambiguous.
  const rows = queueRows(live.queues, allAgents, now, members);
  const labels = queueLabels(rows, new Map((acdQueues.data?.items ?? []).map((x) => [x.id, x.number])));
  for (const r of rows) r.name = labels.get(r.key) ?? r.name;
  const selected = queueKey ? rows.filter((r) => r.key === queueKey || r.id === queueKey) : rows;
  const queueFilter = queueKey ? selected[0] : undefined;
  const tot = totals(selected, live.queues);
  // One queue: show the ACD's own service level for it, so the tile and the table agree.
  const slPct = selected.length === 1 ? selected[0]!.slPct : tot.slPct;
  const scopedMembers = queueFilter?.id && members ? members.get(queueFilter.id) ?? new Set<string>() : null;
  // Without membership, a queue filter narrows agents to those on that queue's calls.
  const onQueueCall = queueFilter && !scopedMembers
    ? new Set(allAgents.filter((a) => a.call_uuid && matchesQueue(live.calls.get(a.call_uuid), queueFilter)).map((a) => a.extension))
    : null;
  const scopeAgents = allAgents.filter((a) => (scopedMembers ? scopedMembers.has(a.extension) : onQueueCall ? onQueueCall.has(a.extension) : true));
  const agents = agentRows(allAgents, { states, q, members: scopedMembers ?? onQueueCall, sort }, now);
  const counts = Object.fromEntries(STATES.map((s) => [s, scopeAgents.filter((a) => a.state === s).length])) as Record<AgentState, number>;
  const staffed = scopeAgents.filter((a) => a.state !== "offline" && a.state !== "away").length;
  const waiting = [...live.calls.values()]
    .filter((c) => c.state === "queued" && (!queueFilter || matchesQueue(c, queueFilter)))
    .sort((a, b) => (a.queued_at ?? a.started_at) - (b.queued_at ?? b.started_at));
  const items = attention(selected, scopeAgents, live.calls, live.alerts, now);
  const filtersOn = !!(queueKey || states.length || q || params.get("sort"));
  const stale = status !== "live";
  // No queue has reported yet: there is nothing to count, so show dashes rather than zeroes.
  const noData = selected.length === 0;
  const dash = (v: ReactNode) => (noData ? "–" : v);
  // Agents: each person once. Members: one per queue a person belongs to (a person in 3 queues = 3).
  const memberships = members ? [...members.values()].reduce((n, m) => n + m.size, 0) : null;

  const analyticsQueue = (r: QueueRow) => tenantPath(tid, queueAnalyticsQuery(r));
  // Historical queue report (owned by the Reports page): one click from a live queue row.
  const reportQueue = (r: QueueRow) => tenantPath(tid, queueReportQuery(r));
  const analyticsAgent = (ext: string) => {
    const id = agentIdByExt.get(ext);
    return id ? tenantPath(tid, `analytics?section=agents&time_period=today&agent=${id}`) : null;
  };

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-5 sm:px-6 sm:py-6">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight">Supervisor dashboard</h1>
          <p className="mt-0.5 text-[13px] text-muted-fg">Live queues and agents. Counts run from midnight on the system clock.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Freshness status={status} updatedAt={updatedAt} now={now} simulated={simulated} />
          <Button variant="secondary" size="sm" onClick={() => setDefsOpen(true)}><BookOpen className="h-4 w-4" />Definitions</Button>
          <Link to={tenantPath(tid, "wallboard")} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Activity className="h-4 w-4" />Wallboard
          </Link>
        </div>
      </div>

      {stale && (
        <div role="alert" className="mb-4 flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-[13px]">
          <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span id="sv-stale"><b className="font-semibold">Live feed interrupted.</b> Figures below stopped updating{updatedAt ? ` at ${time(updatedAt)}` : ""}; reconnecting…</span>
        </div>
      )}

      <section aria-label="Filters" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card p-3 shadow-card">
        <div className="w-full sm:w-56">
          <label htmlFor="sv-queue" className="mb-1 block text-[12px] font-medium text-muted-fg">Queue</label>
          <Select id="sv-queue" value={queueFilter?.key ?? "all"} onValueChange={(v) => set({ queue: v === "all" ? null : v })}
            options={[{ value: "all", label: "All queues" }, ...rows.map((r) => ({ value: r.key, label: r.name })).sort((a, b) => String(a.label).localeCompare(String(b.label)))]} />
        </div>
        <fieldset className="min-w-0">
          <legend className="mb-1 text-[12px] font-medium text-muted-fg">Agent state</legend>
          <div className="flex flex-wrap gap-1.5">
            {STATES.map((s) => {
              const on = states.includes(s);
              return (
                <button key={s} type="button" aria-pressed={on}
                  onClick={() => set({ state: (on ? states.filter((x) => x !== s) : [...states, s]).join(",") || null })}
                  className={cn("inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    on ? "border-primary bg-primary/10 text-fg" : "border-border text-muted-fg hover:text-fg")}>
                  <span className={cn("h-2 w-2 rounded-full", STATE_META[s].dot)} aria-hidden />
                  {STATE_META[s].label}
                  <span className="tabular text-fg">{counts[s]}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
        <div className="w-full sm:w-52">
          <label htmlFor="sv-q" className="mb-1 block text-[12px] font-medium text-muted-fg">Find agent</label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
            <Input id="sv-q" type="search" value={q} placeholder="Name or extension" className="h-9 pl-8" onChange={(e) => set({ q: e.target.value })} />
          </div>
        </div>
        {filtersOn && <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setParams(new URLSearchParams(), { replace: true })}><X className="h-4 w-4" />Clear filters</Button>}
      </section>

      <section aria-label={queueFilter ? `Today in ${queueFilter.name}` : "Today across all queues"} aria-describedby={stale ? "sv-stale" : undefined}
        className={cn("grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6", stale && "opacity-60")}>
        <Kpi label="Waiting now" icon={<Hourglass />} value={dash(tot.waiting)} tone={noData ? "none" : tot.waiting === 0 ? "ok" : tot.longestWaitSec !== null && selected.some((r) => r.longestWaitSec !== null && r.longestWaitSec > r.slSeconds) ? "bad" : "warn"}
          sub={noData ? "No queue data yet" : tot.longestWaitSec !== null ? `Longest ${clock(tot.longestWaitSec)}` : "No one waiting"} def="Callers in a queue right now, not yet answered. Longest is how long the first of them has waited." />
        <Kpi label="Service level" icon={<Timer />} value={slPct === null ? "–" : `${Math.round(slPct)}%`} tone={slPct === null ? "none" : slPct >= SL_TARGET_PCT ? "ok" : slPct >= SL_TARGET_PCT - 10 ? "warn" : "bad"}
          sub={<span>{slPct === null ? "No finished calls yet · " : ""}Target {SL_TARGET_PCT}%{selected.length === 1 ? ` · within ${selected[0]!.slSeconds} s` : ""}</span>} meter={slPct}
          def={`Calls answered within the queue's answer threshold ÷ calls answered plus abandoned, today. ${selected.length === 1 ? "This is the ACD's own figure, which leaves out callers who hung up within the short-abandon time." : "Across queues it is weighted by calls."}`} />
        <Kpi label="Abandoned" icon={<PhoneMissed />} value={dash(tot.abandoned)} tone={tot.abandonPct !== null && tot.offered >= RULES.minSample && tot.abandonPct > RULES.abandonPct ? "bad" : "none"}
          sub={tot.abandonPct === null ? "No calls offered yet, so no rate" : `${tot.abandonPct.toFixed(1)}% of offered`} def="Callers who hung up in the queue before an agent answered, today. The rate is abandoned ÷ offered." />
        <Kpi label="Answered" icon={<PhoneIncoming />} value={dash(tot.answered)} tone="none" sub={noData ? "No queue data yet" : `of ${tot.offered} offered`} def="Queue calls an agent answered today, out of all calls that entered the queue (offered)." />
        <Kpi label="Avg talk time" icon={<Ear />} value={tot.avgTalkSec === null ? "–" : shortDuration(tot.avgTalkSec)} tone="none" sub="Per answered call" def="Talk time ÷ answered calls, today. Wrap-up time is not included." />
        <Kpi label={queueFilter && scopedMembers ? "Members free" : "Available"} icon={<Users />} value={scopeAgents.length === 0 ? "–" : `${counts.available}/${staffed}`} tone={staffed === 0 ? "none" : counts.available === 0 && tot.waiting > 0 ? "bad" : "ok"}
          sub={scopeAgents.length === 0 ? "No agents yet" : `${counts.busy} on calls · ${counts.wrap_up} wrap-up`}
          def={`Available ÷ staffed (signed in and not away)${queueFilter ? (scopedMembers ? ", counting members of this queue" : ", counting agents on this queue's calls") : ", counting each agent once even if they belong to several queues"}.`} />
      </section>

      {/* Wide screens: tables left, attention right. Narrower: attention and waiting callers first, side by side. */}
      <div className="mt-5 grid gap-5 2xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-5 2xl:order-1">
          <Card>
            <CardHeader title="Queues" description="Most urgent first. Select a queue to focus the page on it." />
            <div className="mt-3">
              {rows.length === 0 ? (
                <EmptyState icon={<ListOrdered />} title="No queues yet" className="py-10"
                  description={isAdmin ? "Create a queue and add agents; it appears here once it takes calls." : "Queues appear here once an admin sets them up and they take calls."}
                  action={isAdmin ? <Link className="text-[13px] font-medium text-primary hover:underline" to={tenantPath(tid, "queues")}>Set up queues</Link> : undefined} />
              ) : (
                <Table aria-label="Queues today">
                  <thead>
                    <tr>
                      <Th scope="col">Queue</Th><Th scope="col" className="text-right">Waiting</Th><Th scope="col" className="text-right">Longest</Th>
                      <Th scope="col">Service level</Th><Th scope="col" className="hidden text-right md:table-cell">Abandoned</Th><Th scope="col" className="hidden text-right md:table-cell">Answered</Th>
                      <Th scope="col" className="hidden text-right lg:table-cell">Avg talk</Th><Th scope="col" className="hidden text-right lg:table-cell">Members free</Th><Th scope="col"><span className="sr-only">Actions</span></Th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => {
                      const on = queueFilter?.key === r.key;
                      const late = r.longestWaitSec !== null && r.longestWaitSec > r.slSeconds;
                      return (
                        <tr key={r.key} className={cn(on && "bg-primary/[0.06]")}>
                          <Td className="font-medium">
                            <button type="button" className="inline-flex min-h-6 items-center rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-pressed={on}
                              onClick={() => set({ queue: on ? null : r.key })} title={on ? "Show all queues" : `Focus on ${r.name}`}>
                              {r.name}
                            </button>
                          </Td>
                          <Td className="text-right tabular"><span className={cn("inline-flex min-w-7 justify-center rounded-md px-1.5 py-0.5 font-semibold", r.waiting === 0 ? "text-muted-fg" : late ? "bg-danger/10 text-danger" : "bg-warning/10 text-warning")}>{r.waiting}</span></Td>
                          <Td className={cn("text-right tabular", late ? "font-semibold text-danger" : "text-muted-fg")}>{r.longestWaitSec === null ? "–" : clock(r.longestWaitSec)}</Td>
                          <Td>
                            <div className="flex items-center gap-2">
                              <Meter value={r.slPct} className="w-20" label={`${r.name} service level`} />
                              <span className="w-10 text-right text-[12.5px] font-medium tabular">{r.slPct === null ? "–" : `${Math.round(r.slPct)}%`}</span>
                              <span className="hidden text-[11.5px] text-muted-fg sm:inline">≤{r.slSeconds}s</span>
                            </div>
                          </Td>
                          <Td className="hidden text-right tabular md:table-cell">{r.abandoned}{r.abandonPct !== null && <span className="ml-1 text-[11.5px] text-muted-fg">({Math.round(r.abandonPct)}%)</span>}</Td>
                          <Td className="hidden text-right tabular md:table-cell">{r.answered}<span className="text-muted-fg">/{r.offered}</span></Td>
                          <Td className="hidden text-right tabular text-muted-fg lg:table-cell">{r.avgTalkSec === null ? "–" : shortDuration(r.avgTalkSec)}</Td>
                          <Td className="hidden text-right tabular lg:table-cell">{r.members ? <span title={`${r.members.staffed} of ${r.members.total} members signed in`}>{r.members.available}<span className="text-muted-fg">/{r.members.staffed}</span></span> : <span className="text-muted-fg">–</span>}</Td>
                          <Td className="text-right">
                            <div className="flex justify-end gap-0.5">
                              <Link to={analyticsQueue(r)} className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${r.name} in Analytics, today`} title="Analytics, today">
                                <ChartNoAxesCombined className="h-4 w-4" aria-hidden />
                              </Link>
                              <Link to={reportQueue(r)} className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${r.name} queue performance report`} title="Queue performance report">
                                <FileBarChart className="h-4 w-4" aria-hidden />
                              </Link>
                            </div>
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              )}
              {rows.length > 0 && memberships !== null && (
                <p className="border-t border-border px-5 py-2 text-[12px] text-muted-fg" data-testid="membership-note">
                  {allAgents.length} distinct agents hold {memberships} queue memberships. "Members free" counts memberships, so one person in two queues is counted in both.
                </p>
              )}
              {acdUp && (acdQueues.isError || acdAgents.isError) && <p className="border-t border-border px-5 py-2 text-[12px] text-muted-fg">Queue membership could not be loaded, so "Members free" and member filters are not shown.</p>}
            </div>
          </Card>

          <Card>
            <CardHeader
              title={`Agents${queueFilter ? ` · ${queueFilter.name}` : ""}`}
              description={queueFilter && !scopedMembers ? "Queue membership isn't available, so this shows agents on this queue's calls." : "Time in state is since the agent's last change. Open a live call to listen, whisper or barge."}
              action={
                <div className="flex shrink-0 items-center gap-2">
                  <label htmlFor="sv-sort" className="hidden text-[12px] font-medium text-muted-fg sm:block">Sort by</label>
                  <Select id="sv-sort" className="h-8 w-40 text-[13px]" value={sort} onValueChange={(v) => set({ sort: v === "attention" ? null : v })} options={Object.entries(AGENT_SORTS).map(([value, label]) => ({ value, label }))} />
                </div>
              }
            />
            <div className="mt-3">
              {agents.length === 0 ? (
                <EmptyState icon={<Users />} className="py-10" title={allAgents.length === 0 ? "No agents yet" : "No agents match"}
                  description={allAgents.length === 0 ? "Agents appear once they are added to a queue and sign in." : "Change or clear the filters to see more agents."}
                  action={filtersOn ? <Button variant="secondary" size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>Clear filters</Button> : undefined} />
              ) : (
                <Table aria-label="Agents">
                  <thead>
                    <tr>
                      <Th scope="col">Agent</Th><Th scope="col">State</Th><Th scope="col" className="text-right">In state</Th><Th scope="col" className="hidden md:table-cell">Now handling</Th>
                      <Th scope="col" className="hidden text-right sm:table-cell">Handled</Th><Th scope="col" className="hidden text-right lg:table-cell">Talk today</Th><Th scope="col"><span className="sr-only">Actions</span></Th>
                    </tr>
                  </thead>
                  <tbody>
                    {agents.map((a) => <AgentRow key={a.extension} a={a} call={a.call_uuid ? live.calls.get(a.call_uuid) : undefined} now={now} onMonitor={setOpenCall} history={analyticsAgent(a.extension)} />)}
                  </tbody>
                </Table>
              )}
            </div>
          </Card>
        </div>

        <div className="order-first grid min-w-0 content-start gap-5 md:grid-cols-2 2xl:order-2 2xl:grid-cols-1">
          <Card>
            <CardHeader title="Needs attention" description="Raised by the rules under Definitions, most severe first." action={items.length ? <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[12px] font-semibold text-danger tabular">{items.length}</span> : undefined} />
            <CardBody className="space-y-2">
              {items.length === 0 ? (
                <div className="flex items-center gap-2.5 rounded-lg bg-success/[0.07] px-3 py-3 text-[13px]"><CheckCircle2 className="h-4 w-4 shrink-0 text-success" />Nothing needs attention right now.</div>
              ) : (
                <ul className="space-y-2" aria-label="Items that need attention">
                  {items.slice(0, 12).map((it) => <AttentionItem key={it.id} it={it} onQueue={(k) => set({ queue: k })} onAgent={(ext) => set({ q: ext, state: null })} onCall={setOpenCall} />)}
                  {items.length > 12 && <li className="text-[12px] text-muted-fg">and {items.length - 12} more</li>}
                </ul>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title={`Waiting callers${waiting.length ? ` (${waiting.length})` : ""}`} description="Longest waiting first." />
            <CardBody className="space-y-1">
              {waiting.length === 0 && <p className="py-4 text-center text-[13px] text-muted-fg">No one is waiting.</p>}
              <ol className="space-y-1">
                {waiting.slice(0, 15).map((c, i) => {
                  const sec = (now - (c.queued_at ?? c.started_at)) / 1000;
                  const row = rows.find((r) => matchesQueue(c, r));
                  const late = row ? sec > row.slSeconds : false;
                  return (
                    <li key={c.call_uuid} className="flex items-center gap-3 rounded-lg px-2 py-1.5">
                      <span className="w-5 text-right text-[12px] text-muted-fg tabular">{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{c.caller_name ?? phone(c.caller_id_number)}</span>
                        <span className="block truncate text-[12px] text-muted-fg">{c.queue ?? "Queue"} · {c.language.toUpperCase()}</span>
                      </span>
                      <span className={cn("font-mono text-[13px] tabular", late ? "font-semibold text-danger" : "text-muted-fg")}>{clock(sec)}</span>
                    </li>
                  );
                })}
              </ol>
            </CardBody>
          </Card>
        </div>
      </div>

      <DefinitionsDialog open={defsOpen} onOpenChange={setDefsOpen} />
      <MonitorDialog tid={tid} uuid={openCall} onClose={() => setOpenCall(null)} call={openCall ? live.calls.get(openCall) : undefined}
        agent={openCall ? live.agents.get(live.calls.get(openCall)?.agent_extension ?? "") : undefined} onEvent={onEvent} />
    </div>
  );
}

function matchesQueue(c: LiveCall | undefined, r: Pick<QueueRow, "key" | "id" | "name">): boolean {
  if (!c) return false;
  return (!!r.id && c.queue_id === r.id) || (c.queue_id ?? c.queue) === r.key || (!c.queue_id && c.queue === r.name);
}

/** Connection and data age, so nobody acts on figures that stopped updating. */
function Freshness({ status, updatedAt, now, simulated }: { status: string; updatedAt: number | null; now: number; simulated: boolean }) {
  const age = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 1000)) : null;
  const ok = status === "live";
  return (
    <div className="flex items-center gap-2" data-testid="freshness">
      {simulated && <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11.5px] font-medium text-warning ring-1 ring-inset ring-warning/25" title="LIVE_SIMULATOR is on: calls are generated for demos">Simulated traffic</span>}
      <span className="inline-flex items-center gap-1.5 rounded-full bg-card px-2.5 py-1 text-[12px] font-medium ring-1 ring-inset ring-border" title="Live means the console is connected to the live feed. The age is the time since the last change arrived.">
        <span className={cn("h-2 w-2 rounded-full", ok ? "bg-success" : "bg-warning")} aria-hidden />
        {ok ? "Live" : status === "connecting" ? "Connecting…" : "Reconnecting…"}
        {age !== null && <span className="text-muted-fg">· last change {age < 60 ? `${age} s` : `${Math.floor(age / 60)} min`} ago</span>}
      </span>
    </div>
  );
}

function Kpi({ label, value, sub, icon, tone, def, meter }: { label: string; value: ReactNode; sub?: ReactNode; icon: ReactNode; tone: "ok" | "warn" | "bad" | "none"; def: string; meter?: number | null }) {
  const t = { ok: "text-success bg-success/10", warn: "text-warning bg-warning/10", bad: "text-danger bg-danger/10", none: "text-muted-fg bg-muted" }[tone];
  const word = { ok: "On target", warn: "Watch", bad: "Off target", none: "" }[tone];
  return (
    <div className="min-w-0 rounded-xl border border-border bg-card p-3.5 shadow-card">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1 text-[12.5px] font-medium text-muted-fg">
          <span className="truncate">{label}</span>
          <DefTip label={label} text={def} />
        </span>
        <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", t)} aria-hidden>{icon}</span>
      </div>
      <div className="mt-1.5 text-[26px] font-semibold leading-none tracking-tight tabular">{value}{word && <span className="sr-only"> ({word})</span>}</div>
      {meter !== undefined && <Meter value={meter} className="mt-2" label={`${label} meter`} />}
      <div className="mt-1.5 truncate text-[12px] text-muted-fg">{sub}</div>
    </div>
  );
}

/** A definition behind a small "i" button: keyboard and touch friendly (a popover, not a hover tooltip). */
function DefTip({ label, text }: { label: string; text: string }) {
  return (
    <Popover.Root>
      <Popover.Trigger className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-fg hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`What is ${label}?`}>
        <Info className="h-3.5 w-3.5" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={6} className="z-50 max-w-[280px] rounded-xl border border-border bg-card p-3 text-[12.5px] leading-relaxed shadow-pop focus:outline-none">
          <b className="mb-0.5 block font-semibold">{label}</b>
          {text}
          <Popover.Arrow className="fill-card" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Meter({ value, className, label }: { value: number | null; className?: string; label: string }) {
  const tone = value === null ? "bg-st-offline" : value >= SL_TARGET_PCT ? "bg-success" : value >= SL_TARGET_PCT - 10 ? "bg-warning" : "bg-danger";
  return (
    <span className={cn("relative block h-1.5 w-full overflow-hidden rounded-full bg-muted", className)} role="meter" aria-label={label}
      aria-valuenow={value === null ? undefined : Math.round(value)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={value === null ? "No calls yet" : `${Math.round(value)}%`}>
      <span className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500", tone)} style={{ width: `${Math.min(100, value ?? 0)}%` }} />
      <span className="absolute inset-y-0 w-px bg-fg/40" style={{ left: `${SL_TARGET_PCT}%` }} aria-hidden />
    </span>
  );
}

function AgentRow({ a, call, now, onMonitor, history }: { a: LiveAgent; call?: LiveCall; now: number; onMonitor: (id: string) => void; history: string | null }) {
  const sec = (now - a.since) / 1000;
  const long = (a.state === "wrap_up" && sec > RULES.wrapUpSeconds) || (a.state === "ringing" && sec > RULES.ringingSeconds);
  const live = call && call.state !== "ended" ? call : undefined;
  return (
    <tr>
      <Td>
        <div className="min-w-0">
          <div className="truncate font-medium">{a.name}</div>
          <div className="font-mono text-[11.5px] text-muted-fg">{a.extension}</div>
        </div>
      </Td>
      <Td><StateChip state={a.state}>{a.reason && a.state === "away" ? <span className="text-muted-fg">· {a.reason.replace(/_/g, " ")}</span> : null}</StateChip></Td>
      <Td className={cn("text-right font-mono tabular", long ? "font-semibold text-warning" : "text-muted-fg")}>{a.state === "offline" ? "–" : clock(sec)}</Td>
      <Td className="hidden md:table-cell">
        {live ? (
          <span className="block min-w-0 truncate text-[12.5px]">
            <span className="font-medium">{live.queue ?? (live.direction === "outbound" ? "Outbound" : "Direct call")}</span>
            <span className="text-muted-fg"> · {clock((now - (live.answered_at ?? live.started_at)) / 1000)}</span>
          </span>
        ) : <span className="text-muted-fg">–</span>}
      </Td>
      <Td className="hidden text-right tabular sm:table-cell">{a.handled}</Td>
      <Td className="hidden text-right tabular text-muted-fg lg:table-cell">{a.talk_seconds ? shortDuration(a.talk_seconds) : "–"}</Td>
      <Td className="text-right">
        <div className="flex justify-end gap-1">
          {live && (live.state === "talking" || live.state === "held") && (
            <Button variant="ghost" size="sm" onClick={() => onMonitor(live.call_uuid)} aria-label={`Monitor ${a.name}'s live call`}><Ear className="h-4 w-4" /><span className="hidden xl:inline">Monitor</span></Button>
          )}
          {history && (
            <Link to={history} className="inline-flex h-8 items-center rounded-lg px-2 text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${a.name} in Analytics, today`}>
              <ChartNoAxesCombined className="h-4 w-4" />
            </Link>
          )}
        </div>
      </Td>
    </tr>
  );
}

function AttentionItem({ it, onQueue, onAgent, onCall }: { it: Attention; onQueue: (key: string) => void; onAgent: (ext: string) => void; onCall: (id: string) => void }) {
  const tone = it.severity === "critical" ? "border-danger/35 bg-danger/[0.05]" : it.severity === "warning" ? "border-warning/35 bg-warning/[0.06]" : "border-border bg-subtle";
  const icon = it.severity === "critical" ? "text-danger" : it.severity === "warning" ? "text-warning" : "text-info";
  const t = it.target;
  const action = t.kind === "queue" ? { label: "Focus queue", run: () => onQueue(t.key) } : t.kind === "agent" ? { label: "Show agent", run: () => onAgent(t.extension) } : { label: "Monitor call", run: () => onCall(t.call_uuid) };
  return (
    <li className={cn("flex items-start gap-2.5 rounded-lg border p-2.5", tone)}>
      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", icon)} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium leading-snug"><span className="sr-only">{it.severity === "critical" ? "Critical: " : "Warning: "}</span>{it.title}</p>
        <p className="mt-0.5 text-[12px] text-muted-fg">{it.detail}</p>
      </div>
      <Button variant="secondary" size="sm" className="shrink-0" onClick={action.run}>{action.label}</Button>
    </li>
  );
}

function DefinitionsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const rows: Array<[string, string]> = [
    ["Sources", "The live feed (ACD queue statistics and agent states, phone system call events) and the ACD's queue settings. Nothing on this page is estimated."],
    ["Today", "Counts reset at midnight on the system clock. Per-company time zones are not supported yet."],
    ["Waiting now", "Callers in a queue who have not been answered yet."],
    ["Longest wait", "How long the caller who has waited longest has been in the queue."],
    ["Service level", `Calls answered within the queue's answer threshold (set per queue, for example 20 s) ÷ (answered + abandoned). The ACD leaves out callers who hang up within the short-abandon time. The page colours it against a ${SL_TARGET_PCT}% target: green at or above, amber within 10 points, red below.`],
    ["Abandoned", "Callers who hung up in the queue before an agent answered. Rate = abandoned ÷ offered."],
    ["Offered / answered", "Calls that entered a queue / calls an agent answered."],
    ["Avg talk time", "Talk time ÷ answered calls. Wrap-up is not included."],
    ["Agent states", "Available, Ringing (a call is being offered), On a call, Wrap-up, Away (with the reason the agent chose) and Offline, as the ACD reports them. Staffed = signed in and not away."],
    ["Members free", "Available queue members / staffed queue members, from the queue's member list. These are memberships: a person in two queues counts in both rows, so the rows don't add up to the agent total. The Agents tile and table count each person once."],
    ["No data", "A dash means there is nothing to divide by or nothing reported yet (no calls offered, no queue statistics), never zero."],
    ["Needs attention rules", `Callers waiting and no available member (critical). Longest wait over the queue's threshold (warning; critical at ${RULES.waitCriticalFactor}×). Service level under ${SL_TARGET_PCT}% (critical under ${SL_TARGET_PCT - 20}%) or abandon rate over ${RULES.abandonPct}%, once a queue has ${RULES.minSample} calls today. Wrap-up over ${RULES.wrapUpSeconds / 60} min, ringing over ${RULES.ringingSeconds} s. AI warnings and critical alerts on calls still running, for ${RULES.alertMinutes} min.`],
    ["Freshness", "Live means the console is connected to the feed; \"last change\" is how long ago the latest update arrived. If the connection drops the page says so and the figures stop."],
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Definitions" description="What each figure on the supervisor dashboard means and where it comes from." wide>
      <dl className="space-y-3 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt className="font-semibold">{k}</dt>
            <dd className="mt-0.5 text-muted-fg">{v}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
