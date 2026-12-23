import { Fragment, useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ArrowDownLeft, ArrowUpRight, Disc3, Download, FileText, PhoneCall, PhoneMissed, Play, Repeat, Search, Timer, Users, X, Clock, Phone, PhoneIncoming,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { api } from "@/lib/api";
import { rolesIn, useMe } from "@/lib/session";
import { useServiceAvailable } from "@/lib/svc";
import { dateTime, phone } from "@/lib/format";
import { answerRate } from "@server/lib/call-outcome";
import { periodRange, rangeText, useBatch, type PeriodSel } from "@/lib/analytics";
import { formatValue } from "@/components/charts/SeriesChart";
import { KpiTile } from "@/components/charts/analytics";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Tip } from "@/components/ui/tooltip";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { CallDetail } from "@/components/CallDetail";
import { Segmented } from "./common";

type Direction = "inbound" | "outbound" | "internal";
type Status = "answered" | "menu_only" | "missed" | "no_answer" | "busy" | "failed";
interface Party { number: string | null; name: string | null; extension: string | null }
export interface CallItem {
  id: string; call_id: string; started_at: string; answered_at: string | null; ended_at: string; direction: Direction; status: Status;
  duration_seconds: number; talk_seconds: number; ring_seconds: number | null; from: Party; to: Party; via: string | null;
  queue: { id: string; name: string | null } | null; answered_by: { extension: string; name: string | null } | null;
  hangup_cause: string | null; call_class: string | null; trunk: string | null; recorded: boolean;
  cost: { amount: number; currency: string } | null;
}
interface Summary {
  total: number; answered: number; menu_only: number; missed: number; no_answer: number; busy: number; failed: number; inbound: number; outbound: number;
  internal: number; recorded: number; talk_seconds: number; avg_talk_seconds: number | null; avg_ring_seconds: number | null;
  longest_seconds: number | null; unique_callers: number; cost: number; currency: string | null; by_class: Record<string, number>;
}
const CLASS_TABS: Array<[string, string]> = [
  ["internal", "Internal"], ["local", "Local"], ["national", "National"], ["mobile", "Mobile"], ["tollfree", "Toll-free"],
  ["international", "International"], ["premium", "Premium"], ["emergency", "Emergency"], ["none", "Inbound and other"],
];
const money = (v: number, cur: string | null) => `${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${cur ? ` ${cur}` : ""}`;

const STATUS: Record<Status, { label: string; tone: "success" | "danger" | "warning" | "neutral" }> = {
  answered: { label: "Answered", tone: "success" },
  menu_only: { label: "Menu only", tone: "neutral" },
  missed: { label: "Missed", tone: "danger" },
  no_answer: { label: "No answer", tone: "warning" },
  busy: { label: "Busy", tone: "warning" },
  failed: { label: "Failed", tone: "neutral" },
};
const DIR_ICON: Record<Direction, { icon: typeof Phone; label: string }> = {
  inbound: { icon: ArrowDownLeft, label: "Inbound" },
  outbound: { icon: ArrowUpRight, label: "Outbound" },
  internal: { icon: Repeat, label: "Internal" },
};
const CAUSE: Record<string, string> = {
  USER_BUSY: "Line busy", UNALLOCATED_NUMBER: "Number does not exist", NO_ROUTE_DESTINATION: "No route", CALL_REJECTED: "Rejected",
  NORMAL_TEMPORARY_FAILURE: "Carrier failure", RECOVERY_ON_TIMER_EXPIRE: "Carrier timeout", INCOMPATIBLE_DESTINATION: "Incompatible",
  ORIGINATOR_CANCEL: "Caller hung up", NO_ANSWER: "No answer", NO_USER_RESPONSE: "Not reachable",
};

function PartyCell({ p }: { p: Party }) {
  const name = p.name;
  const num = p.extension ? `Ext. ${p.extension}` : phone(p.number);
  return (
    <div className="min-w-0">
      <div className="truncate font-medium">{name ?? num}</div>
      {name && <div className="truncate text-[11.5px] text-muted-fg">{num}</div>}
    </div>
  );
}

export function AllCallsSection({ tid, sel, params, nav }: { tid: string; sel: PeriodSel; params: URLSearchParams; nav: (p: Record<string, string | null>) => void }) {
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor") || roles.has("quality");
  const insights = useServiceAvailable("conv-intel");
  const reporting = useServiceAvailable("reporting");
  const [open, setOpen] = useState<string | null>(null);

  const direction = params.get("direction") ?? "";
  const status = params.get("status") ?? "";
  const extension = params.get("extension") ?? "";
  const queue = params.get("queue") ?? "";
  const minTalk = params.get("min_talk") ?? "";
  const recorded = params.get("recorded") === "1";
  const callClass = params.get("call_class") ?? "";
  const search = params.get("q") ?? "";
  const [text, setText] = useState(search);
  const [ext, setExt] = useState(extension);
  useEffect(() => setText(search), [search]);
  useEffect(() => setExt(extension), [extension]);

  const { from, to } = periodRange(sel);
  const qs = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
  for (const [k, v] of [["direction", direction], ["status", status], ["extension", extension], ["queue", queue], ["min_talk", minTalk], ["q", search], ["call_class", callClass]] as const) if (v) qs.set(k, v);
  if (recorded) qs.set("recorded", "1");
  const filterKey = qs.toString().replace(/from=[^&]*&to=[^&]*/, `${sel.tp}|${sel.from}|${sel.to}`);

  const summary = useQuery({
    queryKey: ["analytics-calls-summary", tid, filterKey],
    queryFn: () => api<Summary>(`/tenants/${tid}/analytics/calls/summary?${qs}`),
    placeholderData: (p) => p,
  });
  const list = useInfiniteQuery({
    queryKey: ["analytics-calls", tid, filterKey],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<{ items: CallItem[]; next_cursor: string | null }>(`/tenants/${tid}/analytics/calls?${qs}&limit=50${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const queues = useBatch(tid, "calls-queues", sel, { queues: { metrics: ["offered"], dimensions: ["queue"] } }, reporting);
  const queueOptions = (queues.data?.queues?.result?.rows ?? []).filter((r) => r.queue_id).map((r) => ({ value: String(r.queue_id), label: String(r.queue) }));
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const s = summary.data;
  const filtered = !!(direction || status || extension || queue || minTalk || recorded || search || callClass);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <KpiTile label="Calls" icon={<Phone />} value={s?.total ?? null} loading={summary.isLoading} hint={s ? `${formatValue(s.inbound, "count")} in · ${formatValue(s.outbound, "count")} out · ${formatValue(s.internal, "count")} internal` : undefined} />
        <KpiTile label="Answered" icon={<PhoneIncoming />} value={s?.answered ?? null} loading={summary.isLoading} hint={s && s.total ? [answerRate(s.total, s.answered, s.menu_only) !== null && `${answerRate(s.total, s.answered, s.menu_only)}% answered`, s.menu_only > 0 && `${formatValue(s.menu_only, "count")} menu only, not counted`].filter(Boolean).join(" · ") : undefined} />
        <KpiTile label="Missed inbound" icon={<PhoneMissed />} value={s?.missed ?? null} loading={summary.isLoading} hint={s && s.inbound ? `${Math.round((s.missed / s.inbound) * 100)}% of inbound` : undefined} />
        <KpiTile label="Average talk time" icon={<Clock />} unit="seconds" value={s?.avg_talk_seconds ?? null} loading={summary.isLoading} hint={s ? `${formatValue(s.talk_seconds, "seconds")} in total` : undefined} />
        <KpiTile label="Time to answer" icon={<Timer />} unit="seconds" value={s?.avg_ring_seconds ?? null} loading={summary.isLoading} hint={s?.longest_seconds ? `longest call ${formatValue(s.longest_seconds, "seconds")}` : undefined} />
        {s && s.cost > 0 ? (
          <div className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-4 shadow-card">
            <div className="text-[12px] font-medium text-muted-fg">Cost of outside calls</div>
            <div className="mt-1.5 text-[26px] font-semibold leading-none tracking-tight">{money(s.cost, s.currency)}</div>
            <div className="mt-2 text-[11.5px] leading-snug text-muted-fg">{formatValue(s.unique_callers, "count")} unique callers{s.recorded ? ` · ${formatValue(s.recorded, "count")} recorded` : ""}</div>
          </div>
        ) : (
          <KpiTile label="Unique callers" icon={<Users />} value={s?.unique_callers ?? null} loading={summary.isLoading} hint={s ? `${formatValue(s.recorded, "count")} calls recorded` : undefined} />
        )}
      </div>

      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <form className="relative w-full max-w-[15rem]" onSubmit={(e) => { e.preventDefault(); nav({ q: text.trim() || null }); }}>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={text} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== search && nav({ q: text.trim() || null })} placeholder="Number, name or call ID" className="h-8 pl-9 text-[13px]" aria-label="Search calls" />
          </form>
          <Segmented value={(direction || "all") as "all" | Direction} onChange={(v) => nav({ direction: v === "all" ? null : v })}
            options={[{ id: "all", label: "All" }, { id: "inbound", label: "Inbound" }, { id: "outbound", label: "Outbound" }, { id: "internal", label: "Internal" }]} />
          <div className="w-36">
            <Select value={status || "all"} onValueChange={(v) => nav({ status: v === "all" ? null : v })} className="h-8 text-[13px]"
              options={[{ value: "all", label: "Any result" }, ...Object.entries(STATUS).map(([k, v]) => ({ value: k, label: v.label })), { value: "missed,no_answer,busy,failed", label: "Not answered (all)" }]} />
          </div>
          <form onSubmit={(e) => { e.preventDefault(); nav({ extension: ext.trim() || null }); }}>
            <Input value={ext} onChange={(e) => setExt(e.target.value.replace(/\D/g, ""))} onBlur={() => ext !== extension && nav({ extension: ext || null })} placeholder="Extension" inputMode="numeric" className="h-8 w-24 text-[13px]" aria-label="Extension" />
          </form>
          {queueOptions.length > 0 && (
            <div className="w-40">
              <Select value={queue || "all"} onValueChange={(v) => nav({ queue: v === "all" ? null : v })} className="h-8 text-[13px]" options={[{ value: "all", label: "Any queue" }, ...queueOptions]} />
            </div>
          )}
          <div className="w-32">
            <Select value={minTalk || "0"} onValueChange={(v) => nav({ min_talk: v === "0" ? null : v })} className="h-8 text-[13px]"
              options={[{ value: "0", label: "Any length" }, { value: "30", label: "30 s or more" }, { value: "60", label: "1 min or more" }, { value: "300", label: "5 min or more" }, { value: "900", label: "15 min or more" }]} />
          </div>
          <button type="button" onClick={() => nav({ recorded: recorded ? null : "1" })} aria-pressed={recorded}
            className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] font-medium transition-colors", recorded ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
            <Disc3 className="h-3.5 w-3.5" />Recorded
          </button>
          {filtered && <Button variant="ghost" size="sm" onClick={() => nav({ direction: null, status: null, extension: null, queue: null, min_talk: null, recorded: null, q: null, call_class: null })}><X className="h-3.5 w-3.5" />Clear</Button>}
          <a href={`/api/v1/tenants/${tid}/analytics/calls?${qs}&format=csv`} download
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted"
            title="Download every call that matches (up to 50,000) as CSV">
            <Download className="h-3.5 w-3.5" />Export CSV
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-2">
          {[["", "All types"] as [string, string], ...CLASS_TABS.filter(([k]) => (s?.by_class?.[k] ?? 0) > 0 || callClass === k)].map(([k, label]) => {
            const n = k ? s?.by_class?.[k] ?? 0 : Object.values(s?.by_class ?? {}).reduce((a, b) => a + b, 0);
            return (
              <button key={k || "all"} type="button" onClick={() => nav({ call_class: k || null })}
                className={cn("inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors", callClass === k ? "bg-primary/10 text-primary" : "text-muted-fg hover:bg-muted hover:text-fg")}>
                {label}<span className="tabular text-[11.5px] opacity-75">{n.toLocaleString()}</span>
              </button>
            );
          })}
          <span className="ml-auto text-[12px] text-muted-fg">{rangeText(sel)}{s ? ` · ${formatValue(s.total, "count")} calls` : ""}</span>
        </div>

        {list.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : list.error ? (
          <EmptyState icon={<PhoneCall />} title="Calls could not be loaded" description={(list.error as Error).message} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<PhoneCall />} title={filtered ? "No calls match these filters" : "No calls in this period"} description={filtered ? "Try clearing a filter or a longer period." : "Calls appear here as soon as the phone system finishes them."} />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Time</Th><Th>From</Th><Th>To</Th><Th>Queue or number</Th><Th>Answered by</Th><Th>Result</Th>
                <Th className="text-right">Wait</Th><Th className="text-right">Talk</Th>{s && s.cost > 0 && <Th className="text-right">Cost</Th>}<Th className="w-px text-right"><span className="sr-only">Details</span></Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const D = DIR_ICON[c.direction];
                const st = STATUS[c.status];
                const canOpen = c.recorded || (c.status === "answered" && insights);
                return (
                  <Fragment key={c.id}>
                    <tr className={cn(open === c.id ? "bg-subtle/60" : "hover:bg-subtle/60")}>
                      <Td className="whitespace-nowrap">
                        <span className="flex items-center gap-2">
                          <Tip label={D.label}><span className={cn("flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted", c.status === "missed" && "bg-danger/10 text-danger")}><D.icon className="h-3.5 w-3.5" /></span></Tip>
                          <span className="tabular text-muted-fg">{dateTime(c.started_at)}</span>
                        </span>
                      </Td>
                      <Td className="max-w-[13rem]"><PartyCell p={c.from} /></Td>
                      <Td className="max-w-[13rem]"><PartyCell p={c.to} /></Td>
                      <Td className="max-w-[11rem]">
                        {c.queue ? <Badge tone="primary">{c.queue.name ?? "Queue"}</Badge> : c.via ? <span className="text-muted-fg">{phone(c.via)}</span> : c.trunk ? <span className="text-muted-fg">{c.trunk}</span> : <span className="text-muted-fg">–</span>}
                      </Td>
                      <Td className="max-w-[11rem] truncate">{c.answered_by ? (c.answered_by.name ? `${c.answered_by.name} (${c.answered_by.extension})` : `Ext. ${c.answered_by.extension}`) : <span className="text-muted-fg">–</span>}</Td>
                      <Td>
                        <Tip label={c.hangup_cause ? `${CAUSE[c.hangup_cause] ?? c.hangup_cause}` : st.label}>
                          <span><Badge tone={st.tone}>{st.label}</Badge></span>
                        </Tip>
                      </Td>
                      <Td className="text-right tabular text-muted-fg">{c.ring_seconds !== null ? formatValue(c.ring_seconds, "seconds") : formatValue(c.duration_seconds, "seconds")}</Td>
                      <Td className="text-right tabular">{c.status === "answered" ? formatValue(c.talk_seconds, "seconds") : "–"}</Td>
                      {s && s.cost > 0 && <Td className="whitespace-nowrap text-right tabular text-muted-fg">{c.cost ? money(c.cost.amount, null) : "–"}</Td>}
                      <Td className="text-right">
                        {canOpen ? (
                          <Button variant={open === c.id ? "secondary" : "ghost"} size="sm" onClick={() => setOpen((p) => (p === c.id ? null : c.id))}
                            aria-label={open === c.id ? "Close call details" : "Open call details"}>
                            {open === c.id ? <X className="h-4 w-4" /> : c.recorded ? <Play className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                            {open === c.id ? "Close" : c.recorded ? "Play" : "Details"}
                          </Button>
                        ) : null}
                      </Td>
                    </tr>
                    {open === c.id && (
                      <tr className="bg-subtle/60">
                        <td colSpan={10} className="px-5 pb-3 pt-0">
                          <CallDetail tid={tid} callId={c.call_id} audioSrc={c.recorded ? `/api/v1/tenants/${tid}/cdrs/${c.id}/recording` : undefined}
                            fallbackSeconds={c.talk_seconds} privileged={privileged} admin={admin} autoPlay={c.recorded} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </Table>
        )}
        {list.hasNextPage && (
          <div className="flex justify-center border-t border-border p-3">
            <Button variant="ghost" loading={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
