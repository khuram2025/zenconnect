import { displayZone } from "@/lib/zone";
import {Link} from "react-router-dom";
import {tenantPath} from "@/lib/session";
import {sipHint} from "@/components/SignalDetails";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Activity, ArrowLeft, CheckCircle2, Clock, Gauge, Pencil, Radio, RefreshCw, Signal, Timer, XCircle } from "lucide-react";
import { KIND_LABEL } from "@server/lib/trunk-templates";
import { api, errorText, post } from "@/lib/api";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useTrunkMonitor, ConnectionCard } from "./TrunkMonitor";
import { type Trunk } from "@/lib/lines";
import { SeriesChart, formatValue } from "@/components/charts/SeriesChart";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState, Skeleton } from "@/components/ui/misc";

// One trunk's health page (migration 028): live channels, uptime, ASR/ACD/PDD, call quality
// (MOS, jitter, loss), SIP failure codes, worst calls, "Check now" and the event log.

type Range = "24h" | "7d" | "30d";
interface Live { in: number; out: number; total: number; at: string }
interface Health {
  range: Range; live: Live | null; uptime_pct: number | null;
  limits: { total: number | null; inbound: number | null; outbound: number | null };
  totals: {
    attempted: number; answered: number; inbound: number; outbound: number; acd_sec: number | null; talk_sec: number | null; asr: number | null;
    pdd_p50_ms: number | null; pdd_p95_ms: number | null; mos_avg: number | null; mos_p5: number | null; jitter_avg_ms: number | null;
    loss_avg_pct: number | null; poor_calls: number;
  };
  series: Array<{ at: string; inbound: number; outbound: number; answered: number; mos: number | null; jitter_ms: number | null; loss_pct: number | null }>;
  sip_codes: Array<{ sip_code: number; calls: number }>;
  worst_calls: Array<{ call_uuid: string; start_stamp: string; caller_id_number: string | null; destination_number: string | null; direction: string | null; billsec: number; mos: number; jitter_ms: number | null; loss_pct: number | null }>;
}
interface TrunkEvent { id: number; at: string; kind: string; severity: "info" | "warning" | "error"; detail: string | null; data: Record<string, unknown> | null }
interface CheckResult { ok: boolean;options_status?:string; dns?: { ok?: boolean; addresses?: string[]; error?: string }; options_rtt_ms?: number | null; register?: { ok?: boolean; code?: number; reason?: string } | null; message?: string }

const SIP_TEXT: Record<number, string> = {
  401: "Unauthorised", 403: "Forbidden", 404: "Not found", 407: "Proxy auth required", 408: "Timeout", 480: "Unavailable",
  484: "Incomplete number", 486: "Busy", 487: "Cancelled", 488: "Not acceptable (codec)", 500: "Server error",
  502: "Bad gateway", 503: "Service unavailable", 504: "Gateway timeout", 603: "Declined",
};
const EVENT_TEXT: Record<string, string> = {
  up: "Connected", down: "Went down", registering: "Registering", register_failed: "Registration failed", auth_rejected: "Password rejected",
  options_timeout: "Didn't answer keep-alive", limit_hit: "Channel limit reached", cps_hit: "Calls-per-second limit reached",
  call_failed: "Call failed", config_changed: "Settings changed", check_run: "Check run",
};
// ITU-T G.107 bands: 4.0+ good, 3.6-4.0 fair, below 3.6 poor.
const mosTone = (m: number | null) => (m == null ? undefined : m >= 4 ? "success" : m >= 3.6 ? "warning" : "danger");

export function TrunkHealthView({ tid, trunk, isAdmin, onBack, onEdit }: { tid: string; trunk: Trunk; isAdmin: boolean; onBack: () => void; onEdit: () => void }) {
  const [range, setRange] = useState<Range>("24h");
  const qc = useQueryClient();
  const health = useQuery({
    queryKey: ["trunk-health", tid, trunk.id, range], queryFn: () => api<Health>(`/tenants/${tid}/trunks/${trunk.id}/health?range=${range}`),
    refetchInterval: 15_000,
  });
  const events = useQuery({
    queryKey: ["trunk-events", tid, trunk.id], queryFn: () => api<{ items: TrunkEvent[] }>(`/tenants/${tid}/trunks/${trunk.id}/events?limit=100`),
    refetchInterval: 30_000,
  });
  const [result, setResult] = useState<CheckResult | null>(null);
  const check = useMutation({
    mutationFn: () => post<CheckResult>(`/tenants/${tid}/trunks/${trunk.id}/check`, {}),
    onSuccess: (r) => { setResult(r); qc.invalidateQueries({ queryKey: ["trunk-events", tid, trunk.id] }); },
    onError: (e) => toast.error(errorText(e)),
  });

  const feed=useTrunkMonitor(tid);
  const s=feed.read(trunk);
  const h = health.data;
  const t = h?.totals;
  const labels = (h?.series ?? []).map((p) => {
    const d = new Date(p.at);
    return range === "24h" ? d.toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit" }) : range === "7d" ? d.toLocaleString([], { timeZone: displayZone(), weekday: "short", hour: "2-digit" }) : d.toLocaleDateString([], { timeZone: displayZone(), month: "short", day: "numeric" });
  });
  const hasQuality = (h?.series ?? []).some((p) => p.mos != null);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4" />All connections</Button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-[18px] font-semibold">{trunk.name}</h2>
            <strong className={s.text}>{s.label}</strong>
            <Badge>{KIND_LABEL[trunk.kind]}</Badge>
          </div>
          <div className="font-mono text-[12.5px] text-muted-fg">{trunk.host}:{trunk.port} · {trunk.transport.toUpperCase()}{trunk.status?.last_error && trunk.status.state !== "up" && !s.working ? ` · ${trunk.status.last_error}` : ""}</div>
        </div>
        <div className="inline-flex rounded-lg bg-muted p-1" role="radiogroup" aria-label="Period">
          {(["24h", "7d", "30d"] as const).map((r) => (
            <button key={r} type="button" role="radio" aria-checked={range === r} onClick={() => setRange(r)}
              className={cn("rounded-md px-3 py-1 text-[13px] font-medium", range === r ? "bg-card shadow-sm" : "text-muted-fg hover:text-fg")}>
              {r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days"}
            </button>
          ))}
        </div>
        {isAdmin && <Button variant="secondary" onClick={onEdit}><Pencil className="h-4 w-4" />Settings</Button>}
        {isAdmin && <Button disabled={!trunk.enabled} title={trunk.enabled?"Run carrier diagnostics":"Disabled trunks do not send probes"} onClick={() => {
          setResult(null);
          if(window.confirm(trunk.auth_mode==="register"&&trunk.register?"Send SIP OPTIONS and attempt a fresh registration with this carrier?":"Send one SIP OPTIONS request to this carrier?"))check.mutate();
        }} loading={check.isPending}><RefreshCw className="h-4 w-4" />Run SIP check</Button>}
      </div>

      <ConnectionCard trunk={trunk} feed={feed}/>
      <Card className="space-y-3 p-4" data-testid="registration-status">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">SIP registration &amp; diagnostics</h3>
          {isAdmin&&<Link className="text-sm font-medium text-primary" to={tenantPath(tid,"lines?tab=trace&traceTrunk="+trunk.id)}>Raw SIP logs →</Link>}
          <Link className="text-sm font-medium text-primary" to={tenantPath(tid,"calls?trunk="+trunk.id)}>Trunk call logs →</Link>
        </header>
        <div className="grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
          {[
            ["Authentication",trunk.auth_mode==="ip"?"Trusted IP addresses":"Username and password"],
            ["REGISTER",!trunk.enabled?"Trunk disabled":trunk.auth_mode==="ip"?"Not required":!trunk.register?"Registration off":!s.fresh?"Unknown":s.sample?.registration==="up"?"Registered":s.sample?.registration??"Unknown"],
            ["Requested expiry",trunk.register&&trunk.auth_mode==="register"?trunk.register_expiry_s+" seconds":"Not applicable"],
            ["Last state update",trunk.status?.updated_at?new Date(trunk.status.updated_at).toLocaleString(undefined, { timeZone: displayZone() }):"Not reported"],
            ["Transport",trunk.transport.toUpperCase()+" · "+trunk.port],
            ["Outbound proxy",trunk.outbound_proxy?trunk.outbound_proxy+(trunk.outbound_proxy_port?":"+trunk.outbound_proxy_port:""):"Direct"],
            ["Calling", [trunk.allow_inbound&&"Inbound",trunk.allow_outbound&&"Outbound"].filter(Boolean).join(" / ")||"Off"],
            ["Codecs",trunk.codecs.join(", ")||"Default"]
          ].map(([key,v])=><div key={key} className="min-w-0 break-words rounded-xl bg-subtle p-3"><div className="mb-1 text-xs text-muted-fg">{key}</div>{v}</div>)}
        </div>
        {!trunk.enabled&&<p className="text-[13px] text-muted-fg">This trunk is disabled. No test requests or registrations will be sent.</p>}
        {trunk.auth_mode==="ip"?<p className="text-[13px] text-muted-fg">Check the carrier’s allowed source addresses and inbound routes. IP authentication does not require REGISTER.</p>:
          !trunk.has_password?<p role="alert" className="text-sm text-warning">No password saved. Verify credentials in Settings before registering.</p>:
          <p className="text-[13px] text-muted-fg">Verify the authentication ID, SIP domain, transport, proxy and expiry in Settings. An initial authentication challenge can be normal.</p>}
        {trunk.status?.last_error&&<p className="text-sm">{sipHint(Number(trunk.status.last_error.match(/\b[4-6]\d{2}\b/)?.[0]))}</p>}
        <a href="#trunk-events" className="inline-block text-sm font-medium text-primary">Registration and check history ↓</a>
      </Card>
      {result && <CheckCard r={result} onClose={() => setResult(null)} />}

      {health.isLoading ? <Skeleton className="h-40" /> : health.error ? <Card><EmptyState title="Health could not be loaded" description={errorText(health.error)} /></Card> : h && t && (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <ChannelsTile live={h.live} limit={h.limits.total} />
            <Tile icon={<Activity className="h-4 w-4" />} label="Uptime" value={h.uptime_pct != null ? `${h.uptime_pct}%` : "–"} sub={h.uptime_pct == null ? "No state changes recorded yet" : undefined} tone={h.uptime_pct != null && h.uptime_pct < 99 ? "danger" : undefined} />
            <Tile icon={<Radio className="h-4 w-4" />} label="Answered (ASR)" value={t.asr != null ? `${t.asr}%` : "–"} sub={`${t.answered} of ${t.attempted} · ${t.inbound} in, ${t.outbound} out`} />
            <Tile icon={<Clock className="h-4 w-4" />} label="Average talk (ACD)" value={t.acd_sec != null ? formatValue(t.acd_sec, "seconds") : "–"} sub={t.talk_sec ? `${formatValue(t.talk_sec / 60, "minutes")} in total` : undefined} />
            <Tile icon={<Timer className="h-4 w-4" />} label="Post-dial delay" value={t.pdd_p50_ms != null ? `${(t.pdd_p50_ms / 1000).toFixed(1)} s` : "–"} sub={t.pdd_p95_ms != null ? `95% under ${(t.pdd_p95_ms / 1000).toFixed(1)} s` : "Outgoing calls"} />
            <Tile icon={<Signal className="h-4 w-4" />} label="Call quality (MOS)" value={t.mos_avg != null ? t.mos_avg.toFixed(2) : "–"} tone={mosTone(t.mos_avg)}
              sub={t.mos_avg != null ? `${t.poor_calls} poor call${t.poor_calls === 1 ? "" : "s"} · jitter ${t.jitter_avg_ms ?? "–"} ms · loss ${t.loss_avg_pct ?? "–"}%` : "1 to 5; 4 or more is good"} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="p-5">
              <h3 className="mb-3 text-[14px] font-semibold">Calls</h3>
              <SeriesChart type="bar" labels={labels} series={[
                { key: "in", label: "Incoming", values: h.series.map((p) => p.inbound) },
                { key: "out", label: "Outgoing", values: h.series.map((p) => p.outbound) },
              ]} />
            </Card>
            <Card className="p-5">
              <h3 className="mb-3 text-[14px] font-semibold">Call quality (MOS, 1 to 5)</h3>
              {hasQuality
                ? <SeriesChart type="line" unit="score" labels={labels} series={[{ key: "mos", label: "Average MOS", unit: "score", values: h.series.map((p) => p.mos) }]} />
                : <p className="py-16 text-center text-[13px] text-muted-fg">No quality figures yet. The phone system reports MOS, jitter and loss for each answered call on this trunk.</p>}
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="p-5">
              <h3 className="mb-1 text-[14px] font-semibold">Failed calls by SIP code</h3>
              <p className="mb-3 text-[12px] text-muted-fg">A carrier's 503 is counted as 500.</p>
              {h.sip_codes.length ? (
                <ul className="space-y-2 text-[13px]">
                  {h.sip_codes.map((c) => (
                    <li key={c.sip_code} className="flex items-center gap-2">
                      <span className="w-10 font-mono text-muted-fg">{c.sip_code}</span>
                      <span className="flex-1 truncate">{SIP_TEXT[c.sip_code] ?? "Other"}</span>
                      <span className="tabular-nums">{c.calls}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-[13px] text-muted-fg">No failed calls in this period.</p>}
            </Card>
            <Card className="p-5 lg:col-span-2">
              <h3 className="mb-3 text-[14px] font-semibold">Lowest-quality calls</h3>
              {h.worst_calls.length ? (
                <table className="w-full text-[13px]">
                  <thead className="text-left text-[11.5px] uppercase tracking-wide text-muted-fg">
                    <tr><th className="pb-2 font-medium">When</th><th className="pb-2 font-medium">From → to</th><th className="pb-2 font-medium">MOS</th><th className="pb-2 font-medium">Jitter</th><th className="pb-2 font-medium">Loss</th></tr>
                  </thead>
                  <tbody>
                    {h.worst_calls.map((c) => (
                      <tr key={c.call_uuid} className="border-t border-border">
                        <td className="py-2">{relative(c.start_stamp)}</td>
                        <td className="py-2 font-mono text-[12px]">{c.caller_id_number ?? "–"} → {c.destination_number ?? "–"}</td>
                        <td className="py-2"><Badge tone={mosTone(c.mos)}>{c.mos.toFixed(2)}</Badge></td>
                        <td className="py-2 tabular-nums">{c.jitter_ms != null ? `${c.jitter_ms} ms` : "–"}</td>
                        <td className="py-2 tabular-nums">{c.loss_pct != null ? `${c.loss_pct}%` : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="text-[13px] text-muted-fg">No calls with quality figures in this period.</p>}
            </Card>
          </div>
        </>
      )}

      <Card className="p-5">
        <h3 id="trunk-events" className="mb-3 text-[14px] font-semibold">SIP and trunk events</h3>
        {events.isLoading ? <Skeleton className="h-24" /> : events.isError?<p role="alert">Event history unavailable. <button className="underline" onClick={()=>void events.refetch()}>Retry</button></p>: !events.data?.items.length ? <p className="text-[13px] text-muted-fg">Nothing recorded yet.</p> : (
          <ol className="relative space-y-3 border-l border-border pl-5">
            {events.data.items.map((e) => (
              <li key={e.id} className="text-[13px]">
                <span className={cn("absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full", e.severity === "error" ? "bg-danger" : e.severity === "warning" ? "bg-warning" : e.kind === "up" ? "bg-success" : "bg-muted-fg/60")} aria-hidden />
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{EVENT_TEXT[e.kind] ?? e.kind}</span>
                  <span className="text-[12px] text-muted-fg" title={new Date(e.at).toLocaleString(undefined, { timeZone: displayZone() })}>{relative(e.at)}</span>
                </div>
                {e.data&&<EventFacts data={e.data} at={e.at}/>}
                {e.detail && <div className="text-muted-fg">{e.detail}</div>}
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}

function ChannelsTile({ live, limit }: { live: Live | null; limit: number | null }) {
  const pct = live && limit ? Math.min(100, (live.total / limit) * 100) : 0;
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2 text-[12px] text-muted-fg"><span className="text-primary"><Gauge className="h-4 w-4" /></span>Channels in use</div>
      <div className="mt-1.5 text-[22px] font-semibold tabular-nums">{live ? `${live.total}${limit ? ` / ${limit}` : ""}` : "–"}</div>
      {live && limit ? <div className="mt-1 h-1.5 rounded-full bg-muted"><div className={cn("h-1.5 rounded-full", pct >= 90 ? "bg-danger" : pct >= 70 ? "bg-warning" : "bg-success")} style={{ width: `${pct}%` }} /></div> : null}
      <div className="mt-1 text-[12px] text-muted-fg">{live ? `${live.in} in · ${live.out} out` : "The phone system isn't reporting live use yet"}</div>
    </Card>
  );
}

function Tile({ icon, label, value, sub, tone }: { icon: ReactNode; label: string; value: string; sub?: string; tone?: "success" | "warning" | "danger" }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2 text-[12px] text-muted-fg"><span className="text-primary">{icon}</span>{label}</div>
      <div className={cn("mt-1.5 text-[22px] font-semibold tabular-nums", tone === "danger" && "text-danger", tone === "warning" && "text-warning", tone === "success" && "text-success")}>{value}</div>
      {sub && <div className="text-[12px] text-muted-fg">{sub}</div>}
    </Card>
  );
}

function CheckCard({ r, onClose }: { r: CheckResult; onClose: () => void }) {
  const rows: Array<{ label: string; ok: boolean | null; text: string }> = [
    { label: "Address lookup (DNS)", ok: r.dns ? r.dns.ok !== false : null, text: r.dns?.error ?? (r.dns?.addresses?.join(", ") || "–") },
    { label: "Carrier answers (SIP OPTIONS)", ok: r.options_rtt_ms != null && /^2[0-9]{2}/.test(r.options_status??""), text: r.options_rtt_ms != null ? [r.options_status,r.options_rtt_ms+" ms round trip"].filter(Boolean).join(" · ") : "No answer" },
    ...(r.register ? [{ label: "Sign-in (REGISTER)", ok: r.register.ok !== false, text: r.register.ok !== false ? [r.register.code,r.register.reason||"Accepted"].filter(Boolean).join(" ") : `${r.register.code ?? ""} ${r.register.reason ?? "Refused"}`.trim() }] : []),
  ];
  return (
    <Card className={cn("p-4", r.ok ? "border-success/30" : "border-danger/30")}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className={cn("text-[14px] font-semibold", r.ok ? "text-success" : "text-danger")}>{r.ok ? "Check passed" : "Check found problems"}</span>
        <button type="button" onClick={onClose} className="text-[12px] text-muted-fg hover:text-fg">Dismiss</button>
      </div>
      <ul className="space-y-1.5 text-[13px]">
        {rows.map((x) => (
          <li key={x.label} className="flex items-center gap-2">
            {x.ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" />}
            <span className="w-56 shrink-0">{x.label}</span><span className="text-muted-fg">{x.text}</span>
          </li>
        ))}
      </ul>
      {r.message && <p className="mt-2 text-[12.5px] text-muted-fg">{r.message}</p>}
    </Card>
  );
}

function EventFacts({data,at}:{data:Record<string,unknown>;at:string}){
  const reg=data.register as CheckResult["register"];
  const code=Number(data.sip_code??reg?.code);
  const value=(x:unknown)=>typeof x==="string"?x.slice(0,140):"";
  const facts=[value(data.method),value(data.gateway_state),code>=100&&code<700?"SIP "+code:"",value(data.phrase),value(data.cause),
    data.options_status?"OPTIONS "+value(data.options_status):"",reg?"REGISTER "+value(reg.reason):"",data.options_rtt_ms!=null?Number(data.options_rtt_ms)+" ms":""].filter(Boolean);
  if(!facts.length)return null;
  return <div className="my-1.5 space-y-1"><p className="break-words rounded-lg bg-subtle p-2 font-mono text-xs">{new Date(at).toISOString()} · {facts.join(" · ")}</p>
    {sipHint(code)&&<p className="text-xs text-muted-fg">{sipHint(code)}</p>}</div>;
}
